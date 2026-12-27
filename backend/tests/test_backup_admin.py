"""Admin settings cross the file handoff; storage credentials never cross into the app."""
import json
from collections import Counter
from datetime import datetime, timedelta, timezone

import pytest

from services import backup_admin
from services.backup_protocol import destination_id, read_json, revision, safe_status, validate_settings

SETTINGS = {"enabled": True, "account_id": "a" * 32, "bucket": "test-staging-backups",
            "recipient": "age1" + "q" * 58, "retention_days": 30}
RUN = "20261114T031700Z"


@pytest.fixture()
def host_settings(tmp_path, monkeypatch):
    directory = tmp_path / "settings"
    directory.mkdir()
    snapshot = tmp_path / "host.json"
    monkeypatch.setenv("BACKUP_SETTINGS_DIR", str(directory))
    monkeypatch.setenv("DIAGNOSTICS_HOST_FILE", str(snapshot))
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")
    return directory, snapshot


def admin_login(client):
    assert client.post("/api/auth/test-login", json={"email": "admin@example.com"}).status_code == 200


def observed(path, settings=None, **changes):
    now = datetime.now(timezone.utc).isoformat()
    document = {"version": 1, "environment": "staging", **(settings or SETTINGS)}
    backup = {"environment": "staging", "configured": True, "credentials_configured": True,
              "enabled": True, "last_result": "success", "last_attempt_utc": now, "last_success_utc": now,
              "last_success_run": RUN, "settings_revision": revision(document), "settings": document,
              "database_plaintext_bytes": 1000, "database_encrypted_bytes": 1200,
              "secrets_encrypted_bytes": 300, "duration_seconds": 2.5, "last_success_duration_seconds": 2.5,
              "backup_destination_id": destination_id(document), **changes}
    path.write_text(json.dumps({"environment": "staging", "collected_at_utc": now, "backup": backup}))
    return backup


@pytest.mark.parametrize("method,path,body", [("GET", "", None), ("PUT", "/settings", SETTINGS),
                                               ("POST", "/run", None), ("POST", "/restore-test", {"run_id": RUN, "confirmed": True}),
                                               ("GET", "/recovery/status", None), ("POST", "/recovery/test", {})])
def test_every_backup_endpoint_requires_admin(client, host_settings, method, path, body):
    assert client.request(method, "/api/admin/backups" + path, json=body).status_code == 401
    client.post("/api/auth/test-login", json={"email": "regular@example.com"})
    assert client.request(method, "/api/admin/backups" + path, json=body).status_code == 403
    assert list(host_settings[0].iterdir()) == []


def test_unconfigured_read_is_safe_and_controls_require_installation(client, host_settings, monkeypatch):
    admin_login(client)
    monkeypatch.delenv("BACKUP_SETTINGS_DIR")
    response = client.get("/api/admin/backups")
    assert response.status_code == 200
    assert response.json()["state"] == "unavailable"
    assert response.json()["settings"]["enabled"] is False
    assert response.json()["controls_available"] is False
    assert client.put("/api/admin/backups/settings", json=SETTINGS).status_code == 503


def test_save_is_atomic_environment_scoped_and_optimistic(client, host_settings):
    directory, snapshot = host_settings
    admin_login(client)
    first = client.put("/api/admin/backups/settings", json=SETTINGS)
    assert first.status_code == 200
    document = read_json(directory / "settings.json")
    assert validate_settings(document, "staging") == document
    assert oct((directory / "settings.json").stat().st_mode & 0o777) == "0o600"
    rev = first.json()["revision"]
    assert client.put("/api/admin/backups/settings", json={**SETTINGS, "retention_days": 7}).status_code == 409
    assert read_json(directory / "settings.json") == document
    observed(snapshot, settings_revision=None)
    assert client.get("/api/admin/backups").json()["state"] == "pending"
    observed(snapshot)
    assert client.get("/api/admin/backups").json()["state"] == "succeeded"
    changed = client.put("/api/admin/backups/settings", json={**SETTINGS, "enabled": False, "expected_revision": rev})
    assert changed.status_code == 200
    assert read_json(directory / "settings.json")["enabled"] is False
    assert client.post("/api/admin/backups/run").status_code == 400


@pytest.mark.parametrize("changes", [{"account_id": "http://127.0.0.1"}, {"bucket": "../../escape"},
                                      {"recipient": "AGE-SECRET-KEY-1private"}, {"retention_days": 0},
                                      {"enabled": "true"}, {"secret_access_key": "DO-NOT-STORE"},
                                      {"endpoint": "https://attacker.example"}])
def test_invalid_or_secret_settings_never_reach_handoff(client, host_settings, changes):
    admin_login(client)
    response = client.put("/api/admin/backups/settings", json={**SETTINGS, **changes})
    assert response.status_code in (400, 422)
    assert not (host_settings[0] / "settings.json").exists()


def test_request_is_fixed_file_and_restore_needs_explicit_confirmation(client, host_settings):
    directory, snapshot = host_settings
    admin_login(client)
    client.put("/api/admin/backups/settings", json=SETTINGS)
    observed(snapshot)
    assert client.post("/api/admin/backups/run").json() == {"queued": True}
    assert set(read_json(directory / "request.json")) == {"requested_at_utc"}
    assert client.post("/api/admin/backups/restore-test", json={"run_id": RUN, "confirmed": False}).status_code == 400
    assert not (directory / "restore-test.json").exists()
    assert client.post("/api/admin/backups/restore-test", json={"run_id": "20260101T000000Z", "confirmed": True}).status_code == 400
    result = client.post("/api/admin/backups/restore-test", json={"run_id": RUN, "confirmed": True})
    assert result.status_code == 200
    assert result.json()["restore_test"]["source"] == "admin_recorded"
    rev = client.get("/api/admin/backups").json()["revision"]
    client.put("/api/admin/backups/settings", json={**SETTINGS, "bucket": "different-bucket", "expected_revision": rev})
    assert client.get("/api/admin/backups").json()["restore_test"] is None


def test_stale_or_wrong_environment_never_looks_healthy(client, host_settings):
    _, path = host_settings
    admin_login(client)
    observed(path)
    content = read_json(path)
    content["collected_at_utc"] = (datetime.now(timezone.utc) - timedelta(minutes=4)).isoformat()
    path.write_text(json.dumps(content))
    assert client.get("/api/admin/backups").json()["backup"] is None
    observed(path)
    content = read_json(path)
    content["environment"] = "production"
    path.write_text(json.dumps(content))
    assert client.get("/api/admin/backups").json()["state"] == "unavailable"


def test_status_only_contains_bounded_allowlisted_fields(client, host_settings):
    admin_login(client)
    observed(host_settings[1], error="PUT failed: HTTP 403 AccessDenied", prune_error="secret-token",
             secret_access_key="secret-token", exception="secret-token", duration_seconds=float("inf"))
    response = client.get("/api/admin/backups")
    assert response.status_code == 200
    data = response.json()["backup"]
    assert data["error"] == "Backup storage returned HTTP 403."
    assert data["duration_seconds"] is None
    assert "secret-token" not in response.text
    assert safe_status(data, "staging") == data


def test_handoff_rejects_symlinks_and_oversized_files(host_settings, tmp_path):
    directory, _ = host_settings
    target = tmp_path / "secret"
    target.write_text("secret-token")
    (directory / "settings.json").symlink_to(target)
    assert backup_admin.status()["state"] == "invalid_settings"
    with pytest.raises(OSError):
        read_json(directory / "settings.json")
    (directory / "settings.json").unlink()
    (directory / "settings.json").write_text("x" * 8193)
    assert backup_admin.status()["state"] == "invalid_settings"


@pytest.mark.parametrize("fault", [
    "legacy", "future", "invalid", "overflow", "pending", "destination", "corrupt", "prune_error", "missing_count",
])
def test_unverified_inventory_keeps_markers(host_settings, fault):
    from services.tombstones import _pruning_window

    directory, snapshot = host_settings
    now = datetime.now(timezone.utc)
    settings = {"version": 1, "environment": "staging", **SETTINGS}
    path = directory / "settings.json"
    backup_admin.write_json(path, settings)
    inventory = {"oldest_retained_utc": (now - timedelta(days=50)).isoformat(), "pruned_runs": 0}
    observed(snapshot, **inventory)
    assert _pruning_window(now) == 51
    if fault == "pending":
        backup_admin.write_json(path, {**settings, "retention_days": 1})
    elif fault == "corrupt":
        path.write_text("{")
    elif fault == "destination":
        inventory["backup_destination_id"] = "f" * 64
    elif fault == "prune_error":
        inventory["prune_error"] = "DELETE failed: HTTP 500"
    elif fault == "missing_count":
        del inventory["pruned_runs"]
    elif fault == "legacy":
        del inventory["oldest_retained_utc"]
    else:
        inventory["oldest_retained_utc"] = {
            "future": (now + timedelta(days=1)).isoformat(),
            "invalid": "invalid", "overflow": "0001-01-01T00:00:00+10:00",
        }[fault]
    observed(snapshot, **inventory)
    assert _pruning_window(now) is None


@pytest.mark.parametrize("value, expected", [(True, True), (False, False), ("true", None), (None, None)])
def test_admin_backup_anchor_status_is_bounded_and_current_destination(client, host_settings, value, expected):
    admin_login(client)
    directory, snapshot = host_settings
    settings = {"version": 1, "environment": "staging", **SETTINGS}
    backup_admin.write_json(directory / "settings.json", settings)
    observed(snapshot, last_success_ledger_anchored=value)
    result = client.get("/api/admin/backups").json()
    assert result["backup"]["last_success_run"] == RUN
    assert result["backup"]["last_success_ledger_anchored"] is expected
    observed(snapshot, last_success_ledger_anchored=True, last_success_run=None)
    assert client.get("/api/admin/backups").json()["backup"]["last_success_ledger_anchored"] is None
    observed(snapshot, last_success_ledger_anchored=True, backup_destination_id="f" * 64)
    assert client.get("/api/admin/backups").json()["backup"]["last_success_ledger_anchored"] is None


def test_admin_mcp_and_http_report_same_retained_archive(client, host_settings):
    from tests.test_mcp_admin import _admin_session
    from scaffold.oauth.scopes import ADMIN_READ, ADMIN_OPERATE

    _, limited = _admin_session(client, [ADMIN_READ])
    assert "admin:operate" in limited("admin_get_backups", {}, ok=False)
    _, call = _admin_session(client, [ADMIN_READ, ADMIN_OPERATE])
    oldest = (datetime.now(timezone.utc) - timedelta(days=45)).isoformat()
    observed(host_settings[1], oldest_retained_utc=oldest, pruned_runs=1)
    status = call("admin_get_backups")["result"]
    assert status["backup"]["oldest_retained_utc"] == oldest
    assert status == client.get("/api/admin/backups").json()


@pytest.mark.parametrize("failure", ["fsync", "replace"])
@pytest.mark.parametrize("control", ["settings", "run", "restore-test"])
def test_interrupted_handoff_preserves_previous_record_and_retries(
        client, host_settings, monkeypatch, control, failure):
    directory, snapshot = host_settings
    admin_login(client)
    url = "/api/admin/backups"
    rev = client.put(f"{url}/settings", json=SETTINGS).json()["revision"]
    observed(snapshot)
    confirmation = {"run_id": RUN, "confirmed": True}
    assert client.post(f"{url}/restore-test", json=confirmation).status_code == 200
    previous = (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()
    backup_admin.write_json(directory / "request.json", {"requested_at_utc": previous})
    next_run = "20261115T031700Z"
    observed(snapshot, last_success_run=next_run)

    def submit():
        if control == "settings":
            return client.put(f"{url}/settings", json={**SETTINGS, "retention_days": 10, "expected_revision": rev})
        if control == "run":
            return client.post(f"{url}/run")
        return client.post(f"{url}/restore-test", json={**confirmation, "run_id": next_run})

    def interrupt(*args):
        raise OSError("private-host-diagnostic")

    def records():
        return {p.name: p.read_bytes() for p in directory.iterdir()}

    before = records()
    with monkeypatch.context() as patch:
        patch.setattr(backup_admin.os, failure, interrupt)
        response = submit()
    assert response.status_code == 503
    assert "private-host-diagnostic" not in response.text
    assert records() == before
    assert submit().status_code == 200
    after = records()
    assert before.keys() == after.keys()
    filename = "request.json" if control == "run" else f"{control}.json"
    assert [name for name in after if before[name] != after[name]] == [filename]
    data = client.get(url).json()
    if control == "settings":
        assert data["settings"]["retention_days"] == 10
        assert data["revision"] != rev
        assert data["state"] == "pending"
    elif control == "run":
        assert read_json(directory / filename)["requested_at_utc"] > previous
        assert submit().status_code == 409
        assert records() == after
    else:
        assert data["restore_test"]["run_id"] == next_run


def test_competing_admin_saves_and_requests_have_one_winner(host_settings):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    directory, _ = host_settings
    original = backup_admin.save_settings(SETTINGS, None)["revision"]
    gate = Barrier(2, timeout=10)

    def compete(days):
        gate.wait()
        try:
            backup_admin.save_settings({**SETTINGS, "retention_days": days}, original)
            return days
        except FileExistsError:
            return None

    def queue(_):
        gate.wait()
        try:
            return backup_admin.request_run()["queued"]
        except FileExistsError:
            return False

    with ThreadPoolExecutor(max_workers=2) as workers:
        results = list(workers.map(compete, [7, 14]))
        assert results.count(None) == 1
        winner = next(days for days in results if days is not None)
        assert backup_admin.status()["settings"] == {**SETTINGS, "retention_days": winner}
        assert sorted(workers.map(queue, range(2))) == [False, True]
    assert set(read_json(directory / "request.json")) == {"requested_at_utc"}


@pytest.mark.parametrize("invalid", ["{", "[]", '{"environment":"production"}'])
def test_invalid_host_settings_require_repair(client, host_settings, invalid):
    directory, snapshot = host_settings
    admin_login(client)
    observed(snapshot)
    path = directory / "settings.json"
    path.write_text(invalid)
    url = "/api/admin/backups"
    assert client.get(url).json()["state"] == "invalid_settings"
    assert client.put(f"{url}/settings", json=SETTINGS).status_code == 400
    assert client.post(f"{url}/run").status_code == 400
    assert not (directory / "request.json").exists()
    assert path.read_text() == invalid
    path.unlink()
    assert client.put(f"{url}/settings", json=SETTINGS).json()["state"] == "succeeded"


def test_backup_operator_handoff_and_host_recovery(client, db_session, host_settings, monkeypatch):
    from scaffold.oauth.models import AdminActionJournal
    from scaffold.oauth.scopes import ADMIN_READ, ADMIN_OPERATE
    from tests.test_mcp_admin import WRITE, _admin_session

    directory, snapshot = host_settings
    record = {"body": {"run_id": RUN, "confirmed": True}}
    _, limited = _admin_session(client, WRITE)
    for name, args in (("set_backup_settings", {"body": SETTINGS}), ("run_backup", {}),
                       ("record_backup_restore_test", record)):
        assert "admin:operate" in limited(f"admin_{name}", args, ok=False)
    assert not list(directory.iterdir())
    _, call = _admin_session(client, [ADMIN_READ, ADMIN_OPERATE])
    saved = call("admin_set_backup_settings", {"body": SETTINGS})["result"]
    assert saved["state"] == "unavailable"
    assert saved["revision"] == revision(read_json(directory / "settings.json"))
    assert "changed" in call("admin_set_backup_settings", {"body": SETTINGS}, ok=False)
    assert "Refresh" in call("admin_record_backup_restore_test", record, ok=False)

    def interrupt(*args):
        raise OSError("private-host-diagnostic")

    with monkeypatch.context() as patch:
        patch.setattr(backup_admin.os, "replace", interrupt)
        error = call("admin_run_backup", ok=False)
    assert "temporarily unavailable" in error and "private-host-diagnostic" not in error
    assert not (directory / "request.json").exists()
    assert call("admin_run_backup")["result"] == {"queued": True}
    assert "already requested" in call("admin_run_backup", ok=False)
    for state in ("running", "failed"):
        observed(snapshot, last_result=state, last_success_run=None, last_success_utc=None)
        assert call("admin_get_backups")["result"]["state"] == state
        assert "Refresh" in call("admin_record_backup_restore_test", record, ok=False)
    observed(snapshot, backup_destination_id="b" * 64)
    assert "different destination" in call("admin_record_backup_restore_test", record, ok=False)
    assert not (directory / "restore-test.json").exists()
    observed(snapshot)
    result = call("admin_record_backup_restore_test", record)["result"]
    assert result["state"] == "succeeded"
    assert result["restore_test"]["run_id"] == RUN
    assert result == client.get("/api/admin/backups").json()
    rows = db_session.query(AdminActionJournal).filter_by(via="mcp").all()
    assert sorted(row.action for row in rows if row.outcome == "ok") == [
        "record_backup_restore_test", "run_backup", "set_backup_settings",
    ]
    assert Counter(row.action for row in rows if row.outcome == "failed") == {
        "record_backup_restore_test": 4, "run_backup": 2, "set_backup_settings": 1,
    }
    assert len(rows) == 10
    for row in rows:
        evidence = (row.after or "") + (row.detail or "")
        assert SETTINGS["recipient"] not in evidence
        assert "private-host-diagnostic" not in evidence


def test_inventory_selects_older_run_and_is_shared_with_mcp(client, host_settings):
    from tests.test_mcp_admin import _admin_session
    from scaffold.oauth.scopes import ADMIN_READ, ADMIN_OPERATE

    admin_login(client)
    older = "20261113T031700Z"
    document = {"version": 1, "environment": "staging", **SETTINGS}
    inventory = {"observed_at_utc": datetime.now(timezone.utc).isoformat(),
                 "destination_id": destination_id(document), "runs": [RUN, older],
                 "truncated": False}
    observed(host_settings[1], inventory=inventory)
    url = "/api/admin/backups"
    assert client.get(url).json()["restore_inventory"] == inventory
    _, call = _admin_session(client, [ADMIN_READ, ADMIN_OPERATE])
    assert call("admin_get_backups")["result"]["restore_inventory"] == inventory
    result = call("admin_record_backup_restore_test",
                  {"body": {"run_id": older, "confirmed": True}})["result"]
    assert result["restore_test"]["run_id"] == older
    assert result["restore_test"]["source"] == "admin_recorded"
    assert client.post(url + "/restore-test", json={"run_id": "20261112T031700Z", "confirmed": True}).status_code == 400


@pytest.mark.parametrize("fault", ["stale", "wrong_destination", "pending", "duplicate", "invalid_date", "unsorted", "secret"])
def test_bad_inventory_not_selectable(client, host_settings, fault):
    admin_login(client)
    folder, snapshot = host_settings
    document = {"version": 1, "environment": "staging", **SETTINGS}
    now = datetime.now(timezone.utc)
    older = "20261113T031700Z"
    inventory = {"observed_at_utc": now.isoformat(), "destination_id": destination_id(document),
                 "runs": [RUN, older], "truncated": False}
    if fault == "stale":
        inventory["observed_at_utc"] = (now - timedelta(hours=27)).isoformat()
    elif fault == "wrong_destination":
        inventory["destination_id"] = "f" * 64
    elif fault == "pending":
        backup_admin.write_json(folder / "settings.json", {**document, "retention_days": 7})
    elif fault == "duplicate":
        inventory["runs"] = [RUN, RUN]
    elif fault == "invalid_date":
        inventory["runs"] = ["20261131T031700Z", older]
    elif fault == "unsorted":
        inventory["runs"] = [older, RUN]
    elif fault == "secret":
        inventory["runs"] = [RUN, "private-test-value"]
    observed(snapshot, inventory=inventory)
    response = client.get("/api/admin/backups")
    assert response.json()["restore_inventory"] is None
    assert response.json()["backup"]["inventory"] is None
    assert "private-test-value" not in response.text
    assert client.post("/api/admin/backups/restore-test",
                       json={"run_id": older, "confirmed": True}).status_code == 400

def test_recovery_refuses_plaintext_without_echoing_it(client, host_settings):
    admin_login(client)
    fictional = "AGE-SECRET-KEY-1" + "A" * 58
    response = client.post("/api/admin/backups/recovery/test", json={"identity": fictional})
    assert response.status_code == 400
    assert fictional not in response.text
    assert not (host_settings[0] / "recovery-request.json").exists()


def test_recovery_card_requires_operator_scope(client, host_settings):
    from tests.test_mcp_admin import _admin_session, _rpc
    from tests.test_admin_operations import OPERATOR
    from app.mcp.recovery_ui import URI

    tokens, call = _admin_session(client)
    assert _rpc(client, tokens["access_token"], "resources/list")["resources"] == []
    assert "not granted" in call("admin_show_recovery", ok=False)
    tokens, call = _admin_session(client, OPERATOR)
    resources = _rpc(client, tokens["access_token"], "resources/list")["resources"]
    assert [resource["uri"] for resource in resources] == [URI]
    assert "text/html" in _rpc(client, tokens["access_token"], "resources/read", {"uri": URI})["contents"][0]["mimeType"]
    assert call("admin_show_recovery")["environment"] == "staging"
    assert call("admin_submit_sealed_recovery_test", {"identity": "fictional"}, ok=False)
    assert not (host_settings[0] / "recovery-request.json").exists()


def test_railway_worker_receipt_is_shared_with_admin_mcp_and_http(client, db_session, host_settings, monkeypatch):
    from scaffold.models import SystemSettings
    from services.backup_protocol import RAILWAY_STATUS_KEY
    from tests.test_mcp_admin import _admin_session
    from scaffold.oauth.scopes import ADMIN_READ, ADMIN_OPERATE

    # Even an apparently healthy legacy snapshot cannot stand in for a Railway receipt.
    value = observed(host_settings[1], last_success_ledger_anchored=True)
    monkeypatch.setattr(backup_admin, "is_railway_web", lambda: True)
    admin_login(client)
    assert client.get("/api/admin/backups").json()["state"] == "unavailable"

    now = datetime.now(timezone.utc).isoformat()
    value.update(source="railway", collected_at_utc=now,
                 inventory={"observed_at_utc": now, "destination_id": value["backup_destination_id"],
                            "runs": [RUN], "truncated": False})
    row = SystemSettings(key=RAILWAY_STATUS_KEY, value=json.dumps(value))
    db_session.add(row)
    db_session.commit()
    _, call = _admin_session(client, [ADMIN_READ, ADMIN_OPERATE])
    result = call("admin_get_backups")["result"]
    assert result == client.get("/api/admin/backups").json()
    assert result["state"] == "succeeded"
    assert result["backup"]["last_success_ledger_anchored"] is True
    assert result["restore_inventory"]["runs"] == [RUN]
    assert result["controls_available"] is False

    for changed in ({"environment": "production"}, {"source": "vps"}, {"backup_destination_id": "0" * 64}):
        row.value = json.dumps({**value, **changed})
        db_session.commit()
        assert client.get("/api/admin/backups").json()["state"] == "unavailable"
