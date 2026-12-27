import importlib.util
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest

from services import diagnostics as diag, diagnostic_sources as sources
from scaffold.models import SystemSettings
from tests.conftest import register_user
from tests.test_mcp_admin import _connect_admin, _rpc


@pytest.fixture(autouse=True)
def source_setup(monkeypatch):
    sources._cache.clear()
    monkeypatch.setenv('APP_ENV', 'staging')
    monkeypatch.setenv('COMMIT_SHA', 'a' * 40)
    monkeypatch.delenv('DIAGNOSTICS_CF_API_TOKEN', raising=False)
    monkeypatch.delenv('DIAGNOSTICS_GITHUB_REPOSITORY', raising=False)


def snapshot(monkeypatch, tmp_path, *, age=0, environment='staging', rows=None):
    now = datetime.now(timezone.utc)
    path = tmp_path / 'host.json'
    path.write_text(json.dumps({'environment': environment,
                               'collected_at_utc': (now - timedelta(seconds=age)).isoformat(),
                               'history_started_at_utc': now.isoformat(), 'events': rows or []}))
    monkeypatch.setenv('DIAGNOSTICS_HOST_FILE', str(path))
    return path


def redis_cleanup_fixture(tmp_path, **overrides):
    data = {"environment": "staging", "api_build": "a" * 40,
            "verified_at_utc": datetime.now(timezone.utc).isoformat(),
            "state": "verified", "active_data_tmpfs": True,
            "runtime_persistence_disabled": True, "active_persistent_volume_bytes": 0,
            "removed_captured_cache_volumes": 1, "cleanup_failures": 0,
            "detached_anonymous_volumes_checked": 4,
            "unattributed_legacy_candidate_volumes": 0,
            "unattributed_legacy_snapshot_bytes": 0, "uninspectable_volumes": 0,
            "elapsed_ms": 150, "secret_path": "not-for-connector"}
    data.update(overrides)
    (tmp_path / "redis-cache.json").write_text(json.dumps(data))
    return data


def test_redis_cleanup_metrics_build_environment_and_redaction(monkeypatch, tmp_path):
    snapshot(monkeypatch, tmp_path)
    assert diag.host_snapshot()["redis_cache_cleanup"] == {"state": "unavailable"}
    redis_cleanup_fixture(tmp_path)
    result = diag.host_snapshot()["redis_cache_cleanup"]
    assert result["state"] == "verified" and result["active_persistent_volume_bytes"] == 0
    assert result["elapsed_ms"] == 150 and "secret" not in json.dumps(result)
    assert result["inventory_failure"] is None
    redis_cleanup_fixture(tmp_path, state="attention_required",
                          unattributed_legacy_snapshot_bytes=120,
                          unattributed_legacy_candidate_volumes=1)
    result = diag.host_snapshot()["redis_cache_cleanup"]
    assert result["state"] == "attention_required" and result["unattributed_legacy_snapshot_bytes"] == 120
    for bad in ({"environment": "production"}, {"api_build": "b" * 40},
                {"elapsed_ms": True}, {"elapsed_ms": -1}, {"active_data_tmpfs": False},
                {"unattributed_legacy_snapshot_bytes": 120}):
        redis_cleanup_fixture(tmp_path, **bad)
        assert diag.host_snapshot()["redis_cache_cleanup"] == {"state": "unavailable"}


@pytest.mark.parametrize("failure", [
    "volume_list_unavailable", "volume_limit_exceeded", "docker_root_unavailable",
    "inventory_time_limit_exceeded",
])
def test_redis_cleanup_inventory_failure_is_bounded(monkeypatch, tmp_path, failure):
    snapshot(monkeypatch, tmp_path)
    fields = dict(state="attention_required", inventory_failure=failure,
                  detached_anonymous_volumes_checked=None,
                  unattributed_legacy_candidate_volumes=None,
                  unattributed_legacy_snapshot_bytes=None, uninspectable_volumes=None)
    redis_cleanup_fixture(tmp_path, **fields)
    result = diag.host_snapshot()["redis_cache_cleanup"]
    assert result["inventory_failure"] == failure
    assert result["detached_anonymous_volumes_checked"] is None
    for invalid in ("private-path", [], 1):
        redis_cleanup_fixture(tmp_path, **{**fields, "inventory_failure": invalid})
        assert diag.host_snapshot()["redis_cache_cleanup"] == {"state": "unavailable"}
    redis_cleanup_fixture(tmp_path, inventory_failure=failure)
    assert diag.host_snapshot()["redis_cache_cleanup"] == {"state": "unavailable"}
    redis_cleanup_fixture(tmp_path, **{**fields, "detached_anonymous_volumes_checked": 1})
    assert diag.host_snapshot()["redis_cache_cleanup"] == {"state": "unavailable"}


def test_host_fresh_stale_unavailable_and_environment(monkeypatch, tmp_path):
    row = diag.event('container_oom', api_build='a' * 40)
    row.update(message='account-secret', headers={'cookie': 'session-secret'})
    snapshot(monkeypatch, tmp_path, rows=[row])
    result = diag.host_snapshot()
    assert result['state'] == 'available' and result['environment'] == 'staging'
    assert result['records'][0]['event_code'] == 'container_oom'
    assert 'secret' not in json.dumps(result)
    snapshot(monkeypatch, tmp_path, age=181, rows=[row])
    assert diag.host_snapshot()['state'] == 'stale'
    path = snapshot(monkeypatch, tmp_path, environment='production', rows=[row])
    assert diag.host_snapshot()['state'] == 'unavailable'
    path.write_bytes(b'x' * (diag.MAX_BYTES + 1))
    assert diag.host_snapshot()['state'] == 'unavailable'
    path.unlink()
    assert diag.host_snapshot()['state'] == 'unavailable'


def test_host_retention_bounds_bad_clock_and_envelopes(monkeypatch, tmp_path):
    now = datetime.now(timezone.utc)
    rows = [diag.event('container_restarted', now=now - timedelta(minutes=i), api_build='private-price') for i in range(70)]
    rows.append(diag.event('container_oom', now=now - timedelta(hours=73)))
    path = snapshot(monkeypatch, tmp_path, rows=rows)
    result = diag.host_snapshot(3)
    assert len(result['records']) == 3 and result['record_limit_reached']
    assert result['records'][0]['api_build'] is None
    snapshot(monkeypatch, tmp_path, age=-600)
    assert diag.host_snapshot()['state'] == 'unavailable'
    path.write_text(json.dumps({'environment': 'staging', 'collected_at_utc': now.isoformat(),
                                'history_started_at_utc': now.isoformat(), 'events': rows * 2}))
    assert diag.host_snapshot()['state'] == 'unavailable'
    path.write_text('null')
    assert diag.host_snapshot()['state'] == 'unavailable'


def test_scheduler_history_failure_recovery_retention(db_session):
    diag.record_scheduler(db_session, {'notifications': 'failed'}, {})
    db_session.commit()
    diag.record_scheduler(db_session, {'notifications': 'completed'}, {'notifications': 'failed'})
    db_session.add(SystemSettings(key='scheduled:runner:last_finished_at', value=datetime.now(timezone.utc).isoformat()))
    db_session.commit()
    result = diag.scheduler_history(db_session)
    assert result['state'] == 'available'
    assert [r['event_code'] for r in result['records']] == ['notifications_recovered', 'notifications_failed']
    for _ in range(100):
        diag.record_scheduler(db_session, {'notifications': 'failed', 'untrusted-secret': 'failed'}, {})
        db_session.commit()
    row = db_session.get(SystemSettings, diag.SCHEDULER_HISTORY_KEY)
    assert len(json.loads(row.value)) == 96 and 'untrusted' not in row.value
    old = diag.event('notifications_failed', now=datetime.now(timezone.utc) - timedelta(hours=73))
    row.value = json.dumps([old])
    db_session.commit()
    assert diag.scheduler_history(db_session)['records'] == []
    db_session.get(SystemSettings, 'scheduled:runner:last_finished_at').value = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    db_session.commit()
    assert diag.scheduler_history(db_session)['state'] == 'stale'


def run_row(branch='staging', conclusion='failure', sha='b' * 40):
    return {'id': 42, 'head_branch': branch, 'event': 'push', 'head_sha': sha,
            'status': 'completed', 'conclusion': conclusion, 'created_at': '2026-11-01T00:00:00Z',
            'run_started_at': '2026-11-01T00:01:00Z', 'updated_at': '2026-11-01T00:02:00Z',
            'display_title': 'private-message', 'actor': {'email': 'private-email'}}


def test_deploy_filter_correlation_and_no_raw_metadata(monkeypatch):
    monkeypatch.setenv('DIAGNOSTICS_GITHUB_REPOSITORY', 'rahulshahepic/epic-stocks')
    def response(method, url, **kwargs):
        assert url.endswith('/epic-stocks/actions/workflows/deploy.yml/runs')
        assert kwargs['params'] == {'branch': 'staging', 'per_page': 20}
        return {'total_count': 100, 'workflow_runs': [run_row(), run_row(sha='a' * 40, conclusion='success'), run_row(branch='main')]}
    monkeypatch.setattr(sources, '_json', response)
    result = sources.deployments()
    assert result['state'] == 'available' and len(result['records']) == 2
    assert result['latest_failed_run']['conclusion'] == 'failure'
    assert result['running_build_successful_run']['commit'] == 'a' * 40
    assert 'private' not in json.dumps(result) and result['record_limit_reached']
    monkeypatch.setenv('APP_ENV', 'invalid')
    assert sources.deployments()['state'] == 'unavailable'


def test_sources_fail_closed_and_cache_failures(monkeypatch):
    assert sources.deployments()['state'] == sources.edge_summary()['state'] == 'unavailable'
    monkeypatch.setenv('DIAGNOSTICS_GITHUB_REPOSITORY', 'rahulshahepic/epic-stocks')
    with patch.object(sources, '_json', side_effect=httpx.ReadTimeout('secret-token')) as fetch:
        result = sources.deployments()
        assert result['state'] == sources.deployments()['state'] == 'unavailable'
        assert fetch.call_count == 1 and 'secret-token' not in json.dumps(result)


def test_edge_hostname_filter_redaction_and_permission_errors(monkeypatch):
    monkeypatch.setenv('DIAGNOSTICS_CF_ZONE_ID', 'c' * 32)
    monkeypatch.setenv('DIAGNOSTICS_CF_API_TOKEN', 'private-token')
    monkeypatch.setenv('DOMAIN', 'staging.epic-stocks.com')
    def response(method, url, **kwargs):
        assert url == 'https://api.cloudflare.com/client/v4/graphql'
        assert kwargs['json']['variables']['filter']['clientRequestHTTPHost'] == 'staging.epic-stocks.com'
        assert 'clientIP' not in kwargs['json']['query']
        return {'data': {'viewer': {'zones': [{'firewallEventsAdaptiveGroups': [
            {'count': 7, 'dimensions': {'action': 'block', 'clientIP': 'private-ip'}, 'cookie': 'private-cookie'}]}]}}}
    monkeypatch.setattr(sources, '_json', response)
    result = sources.edge_summary()
    assert result['state'] == 'available' and result['records'] == [{'action': 'block', 'count': 7}]
    assert 'private' not in json.dumps(result)
    sources._cache.clear()
    monkeypatch.setattr(sources, '_json', lambda *a, **k: {'errors': [{'message': 'private-error'}]})
    result = sources.edge_summary()
    assert result['state'] == 'unavailable' and result['reason'] == 'rejected'
    assert 'private' not in json.dumps(result)



@pytest.mark.parametrize("row_count", [0, 3, 1000, 1001])
def test_edge_free_plan_fallback_is_bounded_and_hostname_scoped(monkeypatch, row_count):
    monkeypatch.setenv("DIAGNOSTICS_CF_ZONE_ID", "c" * 32)
    monkeypatch.setenv("DIAGNOSTICS_CF_API_TOKEN", "private-token")
    monkeypatch.setenv("DOMAIN", "staging.epic-stocks.com")
    rows = ([{"action": "block", "clientIP": "private-ip"}] * min(row_count, 2)
            + [{"action": "skip"}] * max(row_count - 2, 0))
    if rows:
        rows[-1] = {"action": "private-unknown-action"}
    requests = []

    def response(method, url, **kwargs):
        payload = kwargs["json"]
        requests.append(payload)
        assert method == "POST" and url == "https://api.cloudflare.com/client/v4/graphql"
        assert payload["variables"]["filter"]["clientRequestHTTPHost"] == "staging.epic-stocks.com"
        assert "clientIP" not in payload["query"]
        if "firewallEventsAdaptiveGroups" in payload["query"]:
            return {"errors": [{"message": "does not have access to the path",
                                "path": ["viewer", "zones", "0", "firewallEventsAdaptiveGroups"]}]}
        assert "firewallEventsAdaptive(limit: 1000" in payload["query"]
        assert "FirewallEventsAdaptiveFilter_InputObject" in payload["query"]
        assert requests[0]["variables"] == payload["variables"]
        return {"data": {"viewer": {"zones": [{"firewallEventsAdaptive": rows}]}}}

    monkeypatch.setattr(sources, "_json", response)
    result = sources.edge_summary()
    if row_count > 1000:
        assert result["state"] == "unavailable" and result["reason"] == "provider_error"
    else:
        assert result["state"] == "available"
        assert result["record_limit_reached"] == (row_count == 1000)
        counts = {record["action"]: record["count"] for record in result["records"]}
        assert sum(counts.values()) == row_count
        if row_count:
            assert counts.pop("block") == 2
            assert counts.pop("other") == 1
            assert counts.get("skip", 0) == row_count - 3
    assert "private" not in json.dumps(result)
    assert sources.edge_summary()["state"] == result["state"]
    assert len(requests) == 2


def test_edge_unavailable_reasons(monkeypatch):
    assert sources.edge_summary()['reason'] == 'not_configured'
    monkeypatch.setenv('DIAGNOSTICS_CF_ZONE_ID', 'c' * 32)
    monkeypatch.setenv('DIAGNOSTICS_CF_API_TOKEN', 'private-token')
    monkeypatch.setenv('DOMAIN', 'staging.epic-stocks.com')
    request = httpx.Request('POST', 'https://api.cloudflare.com/client/v4/graphql')
    for status, reason in ((403, 'denied'), (401, 'denied'), (500, 'provider_error')):
        sources._cache.clear()
        error = httpx.HTTPStatusError('private-token', request=request, response=httpx.Response(status, request=request))
        with patch.object(sources, '_json', side_effect=error):
            result = sources.edge_summary()
        assert result['reason'] == reason and 'private' not in json.dumps(result)
    sources._cache.clear()
    with patch.object(sources, '_json', side_effect=httpx.ReadTimeout('private-token')):
        assert sources.edge_summary()['reason'] == 'provider_error'


def collector_module():
    spec = importlib.util.spec_from_file_location('collector', Path(__file__).resolve().parents[2] / 'ops/collect_diagnostics.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_collector_failure_recovery_gaps_and_atomic_bounded_output(tmp_path, monkeypatch):
    collector = collector_module()
    path = tmp_path / 'host.json'
    values = {'docker': '\"running\"|false|1|healthy|' + 'a' * 40, 'systemctl': 'Result=success\nExecMainStartTimestampMonotonic=123\nActiveState=inactive'}
    monkeypatch.setattr(collector, 'command', lambda args: values[Path(args[0]).name])
    collector.collect('staging', path)
    assert oct(path.stat().st_mode & 0o777) == '0o644'
    values['docker'] = '\"exited\"|true|2|unhealthy|' + 'a' * 40
    values['systemctl'] = 'Result=exit-code\nExecMainStartTimestampMonotonic=123'
    collector.collect('staging', path)
    data = json.loads(path.read_text())
    assert {e['event_code'] for e in data['events']} >= {'container_oom', 'container_restarted', 'scheduler_failed'}
    data['collected_at_utc'] = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    path.write_text(json.dumps(data))
    values['docker'] = '\"running\"|false|2|healthy|' + 'a' * 40
    values['systemctl'] = 'Result=success\nExecMainStartTimestampMonotonic=456\nActiveState=inactive'
    collector.collect('staging', path)
    data = json.loads(path.read_text())
    assert data['events'][-1]['event_code'] == 'collector_gap'
    assert data['states']['container'] == 'container_running'
    assert data['states']['scheduler'] == 'scheduler_succeeded'
    assert any(row['event_code'] == 'scheduler_recovered' for row in data['events'])
    monkeypatch.setenv('DIAGNOSTICS_HOST_FILE', str(path))
    assert diag.host_snapshot()['state'] == 'available'
    assert len(data['events']) <= 96 and path.stat().st_size <= diag.MAX_BYTES
    collector.collect('production', path)
    assert diag.host_snapshot()['state'] == 'unavailable'


def test_new_tools_audit_revocation_and_bounds(client, db_session, monkeypatch, tmp_path):
    from scaffold.oauth.models import McpAudit
    names = {'admin_host_diagnostics', 'admin_scheduler_history', 'admin_deploy_runs', 'admin_edge_summary'}
    snapshot(monkeypatch, tmp_path)
    redis_cleanup_fixture(tmp_path)
    with patch.dict(os.environ, {'ADMIN_EMAIL': 'admin@example.com'}):
        register_user(client, 'admin@example.com')
        tokens = _connect_admin(client)
        for name in names:
            response = _rpc(client, tokens['access_token'], 'tools/call', {'name': name, 'arguments': {}})
            result = json.loads(response['content'][0]['text'])
            assert result['environment'] == 'staging' and result['source']
            if name == 'admin_host_diagnostics':
                assert result['redis_cache_cleanup']['state'] == 'verified'
                assert result['redis_cache_cleanup']['elapsed_ms'] == 150
                assert result['redis_cache_cleanup']['inventory_failure'] is None
                redis_cleanup_fixture(tmp_path, state='attention_required',
                                      inventory_failure='volume_limit_exceeded',
                                      detached_anonymous_volumes_checked=None,
                                      unattributed_legacy_candidate_volumes=None,
                                      unattributed_legacy_snapshot_bytes=None,
                                      uninspectable_volumes=None)
                failed = _rpc(client, tokens['access_token'], 'tools/call', {'name': name, 'arguments': {}})
                report = json.loads(failed['content'][0]['text'])['redis_cache_cleanup']
                assert report['inventory_failure'] == 'volume_limit_exceeded'
                assert report['detached_anonymous_volumes_checked'] is None
                assert 'secret' not in json.dumps(result)
        audits = db_session.query(McpAudit).all()
        assert names <= {row.tool for row in audits}
        for name in ('admin_host_diagnostics', 'admin_scheduler_history'):
            assert _rpc(client, tokens['access_token'], 'tools/call', {'name': name, 'arguments': {'limit': 100}})['isError']
    for name in names:
        assert _rpc(client, tokens['access_token'], 'tools/call', {'name': name, 'arguments': {}})['isError']


def test_provider_transport_bounds_and_redirect_refusal(monkeypatch):
    with httpx.Client(transport=httpx.MockTransport(
            lambda request: httpx.Response(200, content=b'x' * (diag.MAX_BYTES + 1)))) as provider:
        monkeypatch.setattr(sources.httpx, 'stream', provider.stream)
        with pytest.raises(ValueError, match='too large'):
            sources._json('GET', 'https://api.github.com/example')
    with httpx.Client(transport=httpx.MockTransport(
            lambda request: httpx.Response(302, headers={'Location': 'https://untrusted.example/'}))) as provider:
        monkeypatch.setattr(sources.httpx, 'stream', provider.stream)
        with pytest.raises(httpx.HTTPStatusError):
            sources._json('GET', 'https://api.github.com/example')


def test_deploy_runs_accept_a_full_github_page_and_stay_bounded(monkeypatch):
    monkeypatch.setenv('APP_ENV', 'production')
    monkeypatch.setenv('DIAGNOSTICS_GITHUB_REPOSITORY', 'owner/project')
    monkeypatch.setenv('COMMIT_SHA', 'a' * 40)
    # GitHub repeats full repository metadata on every run: about 15.4 KB each.
    rows = [{'id': n + 1, 'head_branch': 'main', 'event': 'push', 'status': 'completed', 'conclusion': 'success',
             'head_sha': 'a' * 40, 'created_at': '2026-07-20T12:00:00Z', 'updated_at': '2026-07-20T12:01:00Z',
             'repository': {'padding': 'x' * 15_400}} for n in range(20)]
    body = json.dumps({'total_count': 20, 'workflow_runs': rows}).encode()
    assert len(body) > diag.MAX_BYTES
    # Valid apart from its size, so only the cap can refuse it.
    oversized = json.dumps({'total_count': 20, 'workflow_runs': rows, 'padding': 'x' * (1_048_577 - len(body))}).encode()
    assert 1_048_576 < len(oversized) < 1_049_000
    responses = [body, oversized]
    with httpx.Client(transport=httpx.MockTransport(
            lambda request: httpx.Response(200, content=responses.pop(0)))) as provider:
        monkeypatch.setattr(sources.httpx, 'stream', provider.stream)
        sources._cache.clear()
        result = sources.deployments()
        assert result['state'] == 'available' and len(result['records']) == 20
        assert result['running_build_successful_run']['run_id'] == 1
        assert 'padding' not in json.dumps(result)
        sources._cache.clear()
        result = sources.deployments()
        assert result['state'] == 'unavailable' and result['reason'] == 'provider_error'
    sources._cache.clear()


@pytest.mark.parametrize('explicit, owner, name, expected', [
    (None, 'railway', 'project', 'railway/project'),
    ('', 'railway', 'project', 'railway/project'),
    ('owner/explicit', 'railway', 'project', 'owner/explicit'),
    (None, 'railway', None, None),
    (None, None, None, None),
    (None, '../evil', 'project', None),
])
def test_deploy_runs_repository_falls_back_to_railway(monkeypatch, explicit, owner, name, expected):
    for key, value in (('DIAGNOSTICS_GITHUB_REPOSITORY', explicit),
                       ('RAILWAY_GIT_REPO_OWNER', owner), ('RAILWAY_GIT_REPO_NAME', name)):
        monkeypatch.delenv(key, raising=False)
        if value is not None:
            monkeypatch.setenv(key, value)
    urls = []

    def response(method, url, **kwargs):
        urls.append(url)
        return {'total_count': 0, 'workflow_runs': []}
    monkeypatch.setattr(sources, '_json', response)
    sources._cache.clear()
    result = sources.deployments()
    sources._cache.clear()
    assert result['state'] == ('available' if expected else 'unavailable')
    assert urls == ([f'https://api.github.com/repos/{expected}/actions/workflows/deploy.yml/runs'] if expected else [])


def test_collector_has_no_scheduler_success_before_first_run(tmp_path, monkeypatch):
    collector = collector_module()
    values = {'docker': None, 'systemctl': 'Result=success\nExecMainStartTimestampMonotonic=0\nActiveState=inactive'}
    monkeypatch.setattr(collector, 'command', lambda args: values[Path(args[0]).name])
    path = tmp_path / 'host.json'
    collector.collect('staging', path)
    result = json.loads(path.read_text())
    assert result['states']['scheduler'] == 'scheduler_unavailable'
    assert result['states']['container'] == 'container_unavailable'


def test_not_due_job_does_not_falsely_report_recovery(db_session):
    diag.record_scheduler(db_session, {'notifications': 'not_due'}, {'notifications': 'failed'})
    db_session.commit()
    assert json.loads(db_session.get(SystemSettings, diag.SCHEDULER_HISTORY_KEY).value) == []
    diag.record_scheduler(db_session, {'notifications': 'completed'}, {'runner': 'failed'})
    db_session.commit()
    assert json.loads(db_session.get(SystemSettings, diag.SCHEDULER_HISTORY_KEY).value)[0]['event_code'] == 'runner_recovered'


def test_running_service_does_not_report_success(tmp_path, monkeypatch):
    collector = collector_module()
    values = {'docker': None, 'systemctl': 'Result=success\nExecMainStartTimestampMonotonic=123\nActiveState=activating'}
    monkeypatch.setattr(collector, 'command', lambda args: values[Path(args[0]).name])
    path = tmp_path / 'host.json'
    collector.collect('staging', path)
    result = json.loads(path.read_text())
    assert result['states']['scheduler'] == 'scheduler_unavailable'
    assert not any(row['event_code'] in {'scheduler_succeeded', 'scheduler_recovered'} for row in result['events'])


@pytest.mark.asyncio
async def test_slow_provider_does_not_block_connector_ping(client, monkeypatch):
    import asyncio
    import threading
    from main import app

    started, release = threading.Event(), threading.Event()

    def slow_provider():
        started.set()
        if not release.wait(3):
            raise RuntimeError('provider wait timed out')
        return {'source': 'github_actions', 'state': 'unavailable'}

    monkeypatch.setattr(sources, 'deployments', slow_provider)
    with patch.dict(os.environ, {'ADMIN_EMAIL': 'admin@example.com'}):
        register_user(client, 'admin@example.com')
        tokens = _connect_admin(client)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://testserver',
                                     headers={'Authorization': f"Bearer {tokens['access_token']}"}) as connection:
            slow = asyncio.create_task(connection.post('/admin-mcp', json={
                'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                'params': {'name': 'admin_deploy_runs', 'arguments': {}},
            }))
            try:
                assert await asyncio.to_thread(started.wait, 2)
                assert not slow.done(), 'provider call blocked the request loop'
                ping = await asyncio.wait_for(connection.post('/admin-mcp', json={
                    'jsonrpc': '2.0', 'id': 2, 'method': 'ping',
                }), timeout=2)
                assert ping.json()['result'] == {}
                assert not slow.done()
            finally:
                release.set()
                response = await slow
            assert json.loads(response.json()['result']['content'][0]['text'])['state'] == 'unavailable'


@pytest.mark.parametrize('previous_state', ['scheduler_succeeded', 'scheduler_failed'])
def test_sample_during_run_keeps_last_finished_scheduler_state(tmp_path, monkeypatch, previous_state):
    collector = collector_module()
    values = {'docker': None, 'systemctl': 'Result=success\nExecMainStartTimestampMonotonic=0\nActiveState=inactive'}
    monkeypatch.setattr(collector, 'command', lambda args: values[Path(args[0]).name])
    path = tmp_path / 'host.json'
    collector.collect('staging', path)
    snapshot = json.loads(path.read_text())
    snapshot['states']['scheduler'] = previous_state
    snapshot['events'] = []
    path.write_text(json.dumps(snapshot))
    values['systemctl'] = 'Result=success\nExecMainStartTimestampMonotonic=123\nActiveState=activating'
    collector.collect('staging', path)
    result = json.loads(path.read_text())
    assert result['states']['scheduler'] == previous_state
    assert not any(row['component'] == 'scheduler' for row in result['events'])
    values['systemctl'] = 'Result=success\nExecMainStartTimestampMonotonic=456\nActiveState=inactive'
    collector.collect('staging', path)
    codes = [row['event_code'] for row in json.loads(path.read_text())['events']]
    assert codes == ([] if previous_state == 'scheduler_succeeded' else ['scheduler_recovered'])


def test_collector_reports_disk_pressure_then_recovery(tmp_path, monkeypatch):
    import collections
    collector = collector_module()
    path = tmp_path / 'host.json'
    values = {'docker': '\"running\"|false|1|healthy|' + 'a' * 40,
              'systemctl': 'Result=success\nExecMainStartTimestampMonotonic=123\nActiveState=inactive'}
    monkeypatch.setattr(collector, 'command', lambda args: values[Path(args[0]).name])
    usage = collections.namedtuple('usage', ['total', 'used', 'free'])
    # 95% used: the collector flags disk pressure and records the event.
    monkeypatch.setattr(collector.shutil, 'disk_usage',
                        lambda _path: usage(total=100, used=95, free=5))
    collector.collect('staging', path)
    data = json.loads(path.read_text())
    assert data['states']['disk'] == 'disk_pressure'
    assert any(e['event_code'] == 'disk_pressure' for e in data['events'])
    # Back under the threshold on the next sample: recovered, and the
    # transition is itself an event.
    monkeypatch.setattr(collector.shutil, 'disk_usage',
                        lambda _path: usage(total=100, used=50, free=50))
    collector.collect('staging', path)
    data = json.loads(path.read_text())
    assert data['states']['disk'] == 'disk_recovered'
    assert any(e['event_code'] == 'disk_recovered' for e in data['events'])
