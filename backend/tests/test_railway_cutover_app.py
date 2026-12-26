import base64
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import main
from app.mcp import recovery_ui
from scaffold.errors import PublicValidationError
from scaffold.railway_readiness import pause_http
from services import railway_ledger, recovery_admin


def test_prepared_staging_skips_startup_and_accepts_only_health(monkeypatch):
    for key, value in {
        "APP_ENV": "staging", "RAILWAY_ENVIRONMENT_ID": "63ab966c-ebbd-4d19-b695-c76642c7059b",
        "RAILWAY_SERVICE_ID": "636871ae-f36d-48b4-8475-fcc1f498a227", "STAGING_RAILWAY_PAUSED": "1",
    }.items():
        monkeypatch.setenv(key, value)
    startup = Mock(side_effect=AssertionError("A paused staging app attempted database writes"))
    monkeypatch.setattr(main, "_prepare_database", startup)
    monkeypatch.setattr(main, "_bootstrap_system", startup)
    app = FastAPI(lifespan=main.lifespan)
    app.add_api_route("/api/health", lambda: {"status": "ok"})
    app.add_api_route("/api/mcp", startup, methods=["POST"])
    with TestClient(pause_http(app)) as client:
        assert client.get("/api/health").json() == {"status": "ok"}
        assert client.post("/api/mcp", json={}).status_code == 503
        assert client.get("/api/status").status_code == 503
    startup.assert_not_called()
    monkeypatch.setenv("APP_ENV", "production")
    assert not main._railway_staging("STAGING_RAILWAY_PAUSED")


@pytest.mark.parametrize(("ledger_epoch", "token", "response", "status"), [
    (None, None, None, 200),
    ("a" * 32, "b" * 43, b'{"status":"ok","epoch":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}', 200),
    ("a" * 32, "b" * 43, b'{"status":"ok","epoch":"cccccccccccccccccccccccccccccccc"}', 503),
    ("a" * 32, "b" * 43, OSError("fixture unavailable"), 503),
    ("a" * 32, None, None, 503),
    (None, "b" * 43, None, 503),
])
def test_exact_build_health_requires_the_enrolled_railway_ledger(monkeypatch, ledger_epoch, token, response, status):
    sha = "5" * 40
    for key, value in {
        "APP_ENV": "staging", "RAILWAY_ENVIRONMENT_ID": railway_ledger.ENVIRONMENT_ID,
        "RAILWAY_SERVICE_ID": railway_ledger.WEB_SERVICE_ID, "RAILWAY_GIT_COMMIT_SHA": sha,
        "RECOVERY_LEDGER_EPOCH": ledger_epoch, "RAILWAY_STAGING_LEDGER_TOKEN": token,
    }.items():
        if value is None:
            monkeypatch.delenv(key, raising=False)
        else:
            monkeypatch.setenv(key, value)
    postgres = Mock()
    postgres.execute.return_value.scalar_one.return_value = 1
    engine = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"), connect=lambda: nullcontext(postgres))
    monkeypatch.setattr(main.database, "engine", engine)
    ledger = Mock()
    if isinstance(response, OSError):
        ledger.getresponse.side_effect = response
    else:
        ledger.getresponse.return_value = Mock(status=200, **{"read.return_value": response})
    connect = Mock(return_value=ledger)
    monkeypatch.setattr(railway_ledger.http.client, "HTTPConnection", connect)
    app = FastAPI()
    app.add_api_route("/api/health", main.health)
    with TestClient(app) as client:
        result = client.get("/api/health", params={"railway_commit": sha})
        assert result.status_code == status
        assert result.json() == ({"status": "ok", "commit": sha} if status == 200 else {"status": "unready"})
    if ledger_epoch and token:
        connect.assert_called_once_with(railway_ledger.LEDGER_HOST, railway_ledger.LEDGER_PORT, timeout=8)
        assert ledger.request.call_args.args == ("GET", "/health")
    else:
        connect.assert_not_called()


def test_production_admin_cannot_open_the_railway_card_without_the_private_worker(monkeypatch):
    monkeypatch.setattr(recovery_admin, "status", lambda: {"environment": "production"})
    with pytest.raises(PublicValidationError, match="private Railway restore is unavailable"):
        recovery_ui.read(None, {"railway": True})
    assert recovery_ui.read(None, {}) == {"environment": "production"}


def test_production_card_uses_only_a_matching_private_worker(monkeypatch):
    target = "a" * 64
    state = {"environment": "production", "controls_available": True,
             "inventory": {"destination_id": target, "runs": ["20261226T014207Z"]},
             "railway_worker": {"destination_id": target, "challenge": {"id": "b" * 32}}}
    monkeypatch.setattr(recovery_admin, "status", lambda: dict(state))
    assert recovery_ui.read(None, {"railway": True})["railway_card"] is True
    assert recovery_ui.read(None, {})["railway_card"] is True
    assert "railway_card" not in recovery_ui.read(None, {"railway": False})
    state["railway_worker"]["destination_id"] = "c" * 64
    assert "railway_card" not in recovery_ui.read(None, {})
    state["railway_worker"] = {"destination_id": target, "job": {"id": "b" * 32, "state": "checking"}}
    assert recovery_ui.read(None, {})["railway_card"] is True


@pytest.mark.parametrize("unavailable", [None, "production", "controls", "worker", "challenge", "inventory"])
def test_cached_admin_show_recovery_uses_no_argument_railway_card_only_when_ready(monkeypatch, unavailable):
    prepared = {
        "environment": "production" if unavailable == "production" else "staging",
        "controls_available": unavailable != "controls",
        "worker": {"railway_available": unavailable != "worker",
                   "challenge": None if unavailable == "challenge" else {"id": "a" * 32}},
        "inventory": {"runs": [] if unavailable == "inventory" else ["20261225T110000Z"]},
    }
    monkeypatch.setattr(recovery_admin, "status", lambda: dict(prepared))
    assert recovery_ui.read(None, {}).get("railway_card", False) is (unavailable is None)
    assert "railway_card" not in recovery_ui.read(None, {"railway": False})


def test_unavailable_worker_refuses_the_railway_request_before_touching_queue(monkeypatch, tmp_path):
    run, destination, challenge = "20260101T000000Z", "b" * 64, "a" * 32
    monkeypatch.setattr(recovery_admin.backup_admin, "environment", lambda: "staging")
    monkeypatch.setattr(recovery_admin.backup_admin, "locked", lambda: nullcontext(tmp_path))
    monkeypatch.setattr(recovery_admin, "status", lambda: {
        "inventory": {"destination_id": destination, "runs": [run]},
        "worker": {"railway_available": False, "challenge": {"id": challenge}},
    })
    payload = {"version": 1, "environment": "staging", "run_id": run, "destination_id": destination,
               "challenge_id": challenge, "sealed_identity": base64.b64encode(b"a" * 256).decode(), "mode": "railway"}
    with pytest.raises(ValueError, match="unavailable"):
        recovery_admin.request_test(payload)
    assert not list(tmp_path.iterdir())


def test_private_readiness_requires_schema_at_head(monkeypatch):
    from scaffold.railway_http import HEALTHCHECK_HOST, READINESS_PATH
    from alembic.migration import MigrationContext
    from alembic.script import ScriptDirectory
    from fastapi.responses import JSONResponse

    for key, value in {
        "APP_ENV": "staging", "RAILWAY_ENVIRONMENT_ID": railway_ledger.ENVIRONMENT_ID,
        "RAILWAY_SERVICE_ID": railway_ledger.WEB_SERVICE_ID, "RAILWAY_GIT_COMMIT_SHA": "a" * 40,
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(main, "health", lambda commit: JSONResponse({"status": "ok", "commit": commit}))
    monkeypatch.setattr(main.database, "engine", SimpleNamespace(connect=lambda: nullcontext(Mock())))
    monkeypatch.setattr(ScriptDirectory, "from_config", lambda config: SimpleNamespace(get_heads=lambda: ["expected"]))
    revisions = Mock(return_value=["old"])
    monkeypatch.setattr(MigrationContext, "configure", lambda connection: SimpleNamespace(get_current_heads=revisions))
    app = FastAPI()
    app.add_api_route(READINESS_PATH, main.railway_provider_readiness)
    client = TestClient(app)
    assert client.get(READINESS_PATH).status_code == 404
    headers = {"Host": HEALTHCHECK_HOST.decode()}
    assert client.get(READINESS_PATH, headers=headers).status_code == 503
    revisions.return_value = ["expected"]
    result = client.get(READINESS_PATH, headers=headers)
    assert result.status_code == 200
    assert result.json() == {"status": "ok"}
