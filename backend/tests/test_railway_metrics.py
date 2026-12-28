import json
from datetime import datetime, timedelta, timezone

import pytest

from scaffold.models import SystemSettings
from services import railway_metrics as metrics

NOW = datetime(2026, 12, 27, 23, 45, tzinfo=timezone.utc)
SERVICE = '11111111-1111-1111-1111-111111111111'
REPLICA = '22222222-2222-2222-2222-222222222222'


def enroll(monkeypatch, environment='staging', worker=True):
    project, env, service = metrics.ENVIRONMENTS[environment]
    for k, v in {'APP_ENV': environment, 'RAILWAY_PROJECT_ID': project, 'RAILWAY_ENVIRONMENT_ID': env,
                 'RAILWAY_SERVICE_ID': service if worker else 'web'}.items():
        monkeypatch.setenv(k, v)
    from services import railway_metrics_auth
    monkeypatch.setattr(railway_metrics_auth, 'access_token', lambda _: ('synthetic-token', None))


def fake_fetch(token, env, query, start, end, step):
    assert token == 'synthetic-token'
    labels = [{'key': 'service', 'value': SERVICE, 'display': 'Fictional web'}]
    if query == metrics.REPLICAS:
        labels.append({'key': 'replica', 'value': REPLICA})
    value = {metrics.SIGNALS['cpu_cores']: 0, metrics.SIGNALS['memory_bytes']: 104857600,
             metrics.SIGNALS['volume_bytes']: 123456789, metrics.REPLICAS: 104857600}[query]
    return {'stepSeconds': step, 'timestamps': [int(end.timestamp()) - step, int(end.timestamp())],
            'series': [{'labels': labels, 'values': [value, None]}]}


def test_railway_metrics_are_provider_scoped_and_bounded(db_session, monkeypatch):
    enroll(monkeypatch)
    monkeypatch.setattr(metrics, '_fetch', fake_fetch)
    monkeypatch.setattr(metrics, '_inventory', lambda *_: {SERVICE: {'name': 'Fictional web', 'deployment_status': 'SUCCESS'}})
    metrics.collect(db_session, NOW)
    result = metrics.read(db_session, 24, NOW)
    assert result['state'] == 'available'
    assert result['source'] == 'railway_metrics'
    service = result['services'][0]
    assert service['deployment_status'] == 'SUCCESS'
    assert service['current'] == {'cpu_cores': 0, 'memory_bytes': 104857600, 'volume_bytes': 123456789, 'reporting_replicas': 1}
    assert service['points'][0]['cpu_cores'] == 0
    assert len(service['points']) <= 96
    assert 'synthetic-token' not in json.dumps(result)
    assert metrics.read(db_session, 24, NOW + timedelta(minutes=36))['state'] == 'stale'
    enroll(monkeypatch, 'production')
    assert metrics.read(db_session, 24, NOW)['state'] == 'unavailable'


def test_web_cannot_collect_even_if_token_accidentally_present(db_session, monkeypatch):
    enroll(monkeypatch, worker=False)
    monkeypatch.setattr(metrics, '_fetch', lambda *a: pytest.fail('web must not access provider'))
    metrics.collect(db_session, NOW)
    assert metrics.read(db_session, 24, NOW)['state'] == 'unavailable'


def test_invalid_provider_value_never_replaces_snapshot(db_session, monkeypatch):
    enroll(monkeypatch)
    monkeypatch.setattr(metrics, '_fetch', fake_fetch)
    monkeypatch.setattr(metrics, '_inventory', lambda *_: {SERVICE: {'name': 'Fictional web', 'deployment_status': 'SUCCESS'}})
    metrics.collect(db_session, NOW)
    old = db_session.get(SystemSettings, metrics.PREFIX + '24').value
    def bad(*args):
        result = fake_fetch(*args)
        result['series'][0]['values'][0] = 'secret provider error'
        return result
    monkeypatch.setattr(metrics, '_fetch', bad)
    with pytest.raises(ValueError):
        metrics.collect(db_session, NOW + timedelta(minutes=15))
    db_session.rollback()
    assert db_session.get(SystemSettings, metrics.PREFIX + '24').value == old


def test_http_and_mcp_agree_and_do_not_return_old_vps_samples(client, db_session, monkeypatch):
    from types import SimpleNamespace
    from scaffold.models import SystemMetric
    from app.mcp import admin_tools
    from app.mcp.tools import REGISTRY
    from scaffold.routers import admin
    monkeypatch.setenv('ADMIN_EMAIL', 'admin@example.com')
    assert client.post('/api/auth/test-login', json={'email': 'admin@example.com'}).status_code == 200
    enroll(monkeypatch)
    monkeypatch.setattr(metrics, '_fetch', fake_fetch)
    monkeypatch.setattr(metrics, '_inventory', lambda *_: {SERVICE: {'name': 'Fictional web', 'deployment_status': 'SUCCESS'}})
    metrics.collect(db_session, datetime.now(timezone.utc))
    monkeypatch.setattr(admin, 'is_railway_web', lambda: True)
    monkeypatch.setattr(admin_tools, 'is_railway_web', lambda: True)
    db_session.add(SystemMetric(timestamp=NOW, cpu_percent=98, ram_used_mb=99, ram_total_mb=100,
                                 db_size_bytes=100, error_log_count=0))
    db_session.commit()
    response = client.get('/api/admin/railway-metrics?hours=720')
    assert response.status_code == 200
    ui = response.json()
    advertised = REGISTRY['admin_read_infrastructure'].operations['system_metrics']
    assert advertised.input_schema['properties']['hours']['maximum'] == 720
    mcp = admin_tools._metrics(SimpleNamespace(db=db_session), {'hours': 720})
    assert ui['window_hours'] == mcp['window_hours'] == 720
    assert ui['services'] == mcp['services']
    assert 'pairing' in ui and 'pairing' not in mcp
    assert ui['services'][0]['points'][0]['cpu_cores'] == 0
    assert ui['source'] == mcp['source'] == 'railway_metrics'
    assert client.get('/api/admin/metrics').json() == []
    stats = client.get('/api/admin/stats').json()
    assert stats['hosting'] == 'railway'
    assert stats['cpu_percent'] is None and stats['ram_used_mb'] is None
    assert admin_tools._host(None, {'limit': 3})['state'] == 'not_applicable'


def test_railway_metrics_require_admin(client):
    assert client.get('/api/admin/railway-metrics').status_code == 401
    assert client.post('/api/auth/test-login', json={'email': 'not-admin@example.com'}).status_code == 200
    assert client.get('/api/admin/railway-metrics').status_code == 403


def test_provider_inventory_is_environment_scoped(monkeypatch):
    env_id = metrics.ENVIRONMENTS['staging'][1]
    def response(method, url, **kw):
        assert method == 'POST' and url == metrics.API
        assert kw['json']['variables'] == {'id': env_id}
        assert kw['headers'] == {'Authorization': 'Bearer synthetic-token'}
        assert 'mutation' not in kw['json']['query']
        return {'data': {'environment': {'id': env_id, 'serviceInstances': {'edges': [
            {'node': {'service': {'id': SERVICE, 'name': 'Fictional db'}, 'latestDeployment': {'status': 'SUCCESS'}}}
        ]}}}}
    monkeypatch.setattr(metrics, '_json', response)
    assert metrics._inventory('synthetic-token', env_id) == {SERVICE: {'name': 'Fictional db', 'deployment_status': 'SUCCESS'}}


def test_missing_credential_is_explicit(db_session, monkeypatch):
    enroll(monkeypatch)
    from services import railway_metrics_auth
    monkeypatch.setattr(railway_metrics_auth, 'access_token', lambda _: (None, 'not_configured'))
    monkeypatch.setattr(metrics, '_fetch', lambda *a: pytest.fail('no credential'))
    metrics.collect(db_session, NOW)
    result = metrics.read(db_session, 24, NOW)
    assert result['state'] == 'unavailable' and result['reason'] == 'not_configured'


def test_scheduler_collects_and_preserves_snapshot_on_provider_failure(db_session, monkeypatch, caplog):
    import scheduled_jobs as jobs
    from scaffold.models import ErrorLog

    enroll(monkeypatch)
    now = NOW - timedelta(hours=1)
    monkeypatch.setattr(metrics, '_fetch', fake_fetch)
    monkeypatch.setattr(metrics, '_inventory', lambda *_: {SERVICE: {'name': 'Fictional web', 'deployment_status': 'SUCCESS'}})
    calls = []
    monkeypatch.setattr(jobs, '_JOBS', (('notifications', jobs.time(7), 555555555, calls.append),))
    assert jobs.run_due(now) == {'notifications': 'completed'}
    assert calls == [now.date()]
    old = {h: db_session.get(SystemSettings, metrics.PREFIX + str(h)).value for h in metrics.WINDOWS}
    assert all(metrics.read(db_session, h, now)['state'] == 'available' for h in metrics.WINDOWS)
    # Retention must run even on a tick where the provider fails.
    db_session.add_all([ErrorLog(error_ref=f'synthetic-{i}', timestamp=now + timedelta(seconds=i)) for i in range(505)])
    db_session.commit()

    def unavailable(*_):
        raise RuntimeError('synthetic-private-provider-response')

    monkeypatch.setattr(metrics, '_fetch', unavailable)
    next_tick = now + timedelta(minutes=15)
    assert jobs.run_due(next_tick) == {'notifications': 'already_done_or_running'}
    db_session.expire_all()
    assert all(db_session.get(SystemSettings, metrics.PREFIX + str(h)).value == old[h] for h in old)
    result = metrics.read(db_session, 24, next_tick)
    assert result['state'] == 'stale' and result['reason'] == 'provider_error'
    assert db_session.query(ErrorLog).count() == 500
    assert not db_session.query(ErrorLog).filter_by(error_ref='synthetic-0').count()
    assert db_session.query(ErrorLog).filter_by(error_ref='synthetic-504').count() == 1
    assert 'Railway metrics collection unavailable' in caplog.text
    assert 'synthetic-private-provider-response' not in caplog.text
    assert json.loads(db_session.get(SystemSettings, 'scheduled:runner:last_results').value) == {
        'notifications': 'already_done_or_running',
    }


@pytest.mark.parametrize('railway_web', [True, False])
def test_scheduler_non_enrolled_hosts_do_not_collect_or_trim(db_session, monkeypatch, railway_web):
    import scheduled_jobs as jobs
    from scaffold.models import ErrorLog

    enroll(monkeypatch, worker=False)
    if not railway_web:
        for name in ('RAILWAY_PROJECT_ID', 'RAILWAY_ENVIRONMENT_ID', 'RAILWAY_SERVICE_ID'):
            monkeypatch.delenv(name)
    db_session.add_all([ErrorLog(error_ref=f'synthetic-{i}') for i in range(505)])
    db_session.commit()
    monkeypatch.setattr(metrics, '_fetch', lambda *_: pytest.fail('non-enrolled host must not contact Railway'))
    monkeypatch.setattr(jobs, '_JOBS', ())
    assert jobs.run_due(NOW) == {}
    db_session.expire_all()
    assert db_session.query(ErrorLog).count() == 505
    assert db_session.get(SystemSettings, metrics.PREFIX + '24') is None
    assert db_session.get(SystemSettings, metrics.STATUS_KEY) is None


def test_metrics_graphql_error_rejects_partial_payload(monkeypatch):
    import httpx

    def handler(request):
        assert str(request.url) == metrics.API and request.method == 'POST'
        assert request.headers['authorization'] == 'Bearer synthetic-token'
        payload = json.loads(request.content)
        assert payload['variables']['environmentId'] == metrics.ENVIRONMENTS['staging'][1]
        return httpx.Response(200, json={'errors': [{'message': 'synthetic private provider detail'}],
                                         'data': {'railqlQuery': {'series': []}}})
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        monkeypatch.setattr(httpx, 'stream', client.stream)
        with pytest.raises(ValueError, match='^Railway metrics unavailable$'):
            metrics._fetch('synthetic-token', metrics.ENVIRONMENTS['staging'][1],
                           metrics.SIGNALS['cpu_cores'], NOW - timedelta(hours=1), NOW, 900)
