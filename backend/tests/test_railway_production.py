"""Production-specific identity, held candidate and Caddy parity."""
import hashlib
import json
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from sqlalchemy.exc import SQLAlchemyError

import main
from railway_production_migrate import migrate
from scaffold import railway_production as production
from scaffold.client_ip import resolve_client_ip
from scaffold.models import User
from scaffold.railway_http import (
    HEALTHCHECK_HOST, ORIGIN_HEADER, READINESS_PATH, NORMAL_CSP, SECURITY_HEADERS,
    RailwayHTTPPolicyMiddleware, RailwayOriginMiddleware,
)
from scaffold.railway_readiness import pause_production_http, ready
from services import railway_ledger, tombstone_protocol, tombstones
from tests.conftest import register_user

TOKEN = "p" * 43
PROOF = hashlib.sha256(TOKEN.encode()).hexdigest()
COMMIT = "a" * 40
EPOCH = "e" * 32
LEDGER_TOKEN = "l" * 43
LEDGER_HOST = "production-deletion-ledger.railway.internal"
PROD = {
    "APP_ENV": "production",
    "RAILWAY_PROJECT_ID": production.PROJECT_ID,
    "RAILWAY_ENVIRONMENT_ID": production.ENVIRONMENT_ID,
    "RAILWAY_SERVICE_ID": production.WEB_SERVICE_ID,
    "RAILWAY_GIT_COMMIT_SHA": COMMIT,
    production.ORIGIN_DIGEST: PROOF,
}
ACTIVE = {"RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "0", "RAILWAY_PRODUCTION_WRITES_ENABLED": "1"}
VALID = {"Host": "epic-stocks.com", ORIGIN_HEADER.decode(): TOKEN, "CF-Connecting-IP": "203.0.113.5"}
PROBE = {"Host": HEALTHCHECK_HOST.decode()}


@pytest.fixture
def production_env(monkeypatch):
    for k, v in PROD.items():
        monkeypatch.setenv(k, v)
    for k in (*ACTIVE, "RECOVERY_LEDGER_EPOCH", "RAILWAY_PRODUCTION_LEDGER_TOKEN"):
        monkeypatch.delenv(k, raising=False)


@pytest.fixture
def postgres_ready(monkeypatch):
    postgres = Mock()
    postgres.execute.return_value.scalar_one.return_value = 1
    monkeypatch.setattr(main.database, "engine", SimpleNamespace(
        dialect=SimpleNamespace(name="postgresql"), connect=lambda: nullcontext(postgres),
    ))
    return postgres


@pytest.fixture
def enrolled(production_env):
    app = FastAPI()

    @app.get(READINESS_PATH)
    def readiness():
        return {"ok": True}

    @app.get("/api/demo")
    def demo(request: Request):
        return {"ip": resolve_client_ip(request)[0], "proof": ORIGIN_HEADER.decode() in request.headers}

    return TestClient(RailwayHTTPPolicyMiddleware(
        RailwayOriginMiddleware(pause_production_http(app), production.is_production_web,
                                canonical_host=production.CANONICAL_HOST,
                                origin_digest=production.ORIGIN_DIGEST,
                                previous_digest=production.PREVIOUS_DIGEST),
        production.is_production_web,
    ))


def test_exact_identity_required_and_held_by_default():
    assert production.is_production_web(PROD)
    assert production.candidate_paused(PROD)
    assert production.candidate_paused({**PROD, "RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "0"})
    assert not production.candidate_paused({**PROD, **ACTIVE})
    for k in ("APP_ENV", "RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID", "RAILWAY_SERVICE_ID"):
        wrong = {**PROD, k: "different"}
        assert not production.is_production_web(wrong)
        assert not ready(COMMIT, wrong, Mock(return_value=True))
    assert not production.is_production_web({"APP_ENV": "production"})


def test_candidate_denies_all_but_exact_provider_probe(enrolled):
    for path in ("/", "/api/demo", "/mcp", "/admin-mcp", READINESS_PATH):
        result = enrolled.get(path, headers=VALID)
        assert result.status_code == 503
        assert result.headers["cache-control"] == "no-store, no-cache"
    assert enrolled.get(READINESS_PATH, headers={"Host": HEALTHCHECK_HOST.decode()}).status_code == 200
    assert enrolled.get(READINESS_PATH + "?a=1", headers={"Host": HEALTHCHECK_HOST.decode()}).status_code == 403
    assert enrolled.get("/api/demo", headers={"Host": "epic-stocks.com"}).status_code == 403


def test_active_production_proof_separate_from_staging_and_policy(enrolled, monkeypatch):
    for k, v in ACTIVE.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setenv("RAILWAY_STAGING_ORIGIN_SHA256", hashlib.sha256(b"s" * 43).hexdigest())
    for headers in (
        {**VALID, "Host": "staging.epic-stocks.com"},
        {**VALID, ORIGIN_HEADER.decode(): "s" * 43},
        {**VALID, "CF-Connecting-IP": "invalid"},
        {**VALID, "Host": "web.railway.internal"},
    ):
        assert enrolled.get("/api/demo", headers=headers).status_code == 403
    result = enrolled.get("/api/demo", headers={**VALID, "X-Forwarded-For": "198.51.100.9"})
    assert result.json() == {"ip": "203.0.113.5", "proof": False}
    assert result.headers["cache-control"] == "no-store"
    assert result.headers["content-security-policy"] == NORMAL_CSP.decode()
    for key, value in SECURITY_HEADERS.items():
        assert result.headers.get_list(key.decode()) == [value.decode()]
    monkeypatch.delenv(production.ORIGIN_DIGEST)
    assert enrolled.get("/api/demo", headers=VALID).status_code == 403


def test_production_readiness_and_migration_gate():
    postgres = Mock(return_value=True)
    assert ready(COMMIT, PROD, postgres)
    assert not ready("b" * 40, PROD, postgres)
    postgres.assert_called_once_with()
    upgrade, ledger_ready = Mock(), Mock(return_value=True)
    migrate(PROD, upgrade, ledger_ready)
    upgrade.assert_not_called()
    ledger_ready.assert_not_called()
    with pytest.raises(RuntimeError, match="origin verifier"):
        migrate({**PROD, production.ORIGIN_DIGEST: ""}, upgrade, ledger_ready)
    with pytest.raises(RuntimeError, match="enrolled production"):
        migrate({**PROD, "RAILWAY_SERVICE_ID": "wrong"}, upgrade, ledger_ready)
    active = {**PROD, **ACTIVE, "RECOVERY_LEDGER_EPOCH": "f" * 32}
    ledger_ready.return_value = False
    with pytest.raises(RuntimeError, match="independent deletion ledger"):
        migrate(active, upgrade, ledger_ready)
    upgrade.assert_not_called()
    ledger_ready.return_value = True
    migrate(active, upgrade, ledger_ready)
    upgrade.assert_called_once()
    assert upgrade.call_args.args[-1] == "head"


def test_production_deletion_ledger_never_uses_staging_credentials(monkeypatch):
    for k, v in PROD.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setenv("RAILWAY_STAGING_LEDGER_TOKEN", "s" * 43)
    monkeypatch.delenv("RAILWAY_PRODUCTION_LEDGER_TOKEN", raising=False)
    connection = Mock()
    monkeypatch.setattr(railway_ledger.http.client, "HTTPConnection", connection)
    with pytest.raises(OSError):
        railway_ledger.retain({})
    connection.assert_not_called()
    monkeypatch.setenv("RAILWAY_PRODUCTION_LEDGER_TOKEN", "p" * 43)
    reply = connection.return_value.getresponse.return_value
    reply.status = 200
    reply.read.return_value = b"ok\n"
    railway_ledger.retain({})
    connection.assert_called_once_with("production-deletion-ledger.railway.internal", 8080, timeout=8)
    assert connection.return_value.request.call_args.kwargs["headers"]["Authorization"] == "Bearer " + "p" * 43


def test_real_app_production_origin_and_large_body(client, monkeypatch):
    for k, v in {**PROD, **ACTIVE}.items():
        monkeypatch.setenv(k, v)
    denied = client.post("/api/demo", headers={"Host": "epic-stocks.com", "Content-Length": "99999999"})
    assert denied.status_code == 403
    oversized = client.post("/api/demo", headers={**VALID, "Content-Length": "99999999"})
    assert oversized.status_code == 413
    assert oversized.headers["cache-control"] == "no-store"


def test_real_app_held_candidate_skips_startup_and_only_allows_private_readiness(
    production_env, postgres_ready, monkeypatch,
):
    prepare, bootstrap = Mock(), Mock()
    monkeypatch.setattr(main, "_prepare_database", prepare)
    monkeypatch.setattr(main, "_bootstrap_system", bootstrap)
    config = Config(str(Path(main.__file__).with_name("alembic.ini")))
    expected_heads = ScriptDirectory.from_config(config).get_heads()
    current_heads = Mock(return_value=[])
    monkeypatch.setattr(MigrationContext, "configure", lambda connection: SimpleNamespace(
        get_current_heads=current_heads,
    ))

    with TestClient(main.app) as client:
        for path in ("/", "/api/health", "/api/me", "/mcp", "/admin-mcp", "/oauth/authorize"):
            held = client.get(path, headers=VALID)
            assert held.status_code == 503, path
            assert held.headers["cache-control"] == "no-store, no-cache"
        assert client.get(READINESS_PATH, headers=PROBE, params={"railway_commit": COMMIT}).status_code == 403
        behind = client.get(READINESS_PATH, headers=PROBE)
        assert behind.status_code == 503
        assert behind.json() == {"status": "unready"}
        current_heads.return_value = expected_heads
        ready = client.get(READINESS_PATH, headers=PROBE)
        assert ready.status_code == 200
        assert ready.json() == {"status": "ok"}
        assert ready.headers["cache-control"] == "no-store"

    prepare.assert_not_called()
    bootstrap.assert_not_called()


@pytest.mark.parametrize(("ledger_epoch", "token", "reported_epoch", "status"), [
    (EPOCH, LEDGER_TOKEN, EPOCH, 200),
    (EPOCH, LEDGER_TOKEN, "f" * 32, 503),
    (EPOCH, LEDGER_TOKEN, None, 503),
    (EPOCH, None, None, 503),
    (None, LEDGER_TOKEN, None, 503),
    (None, None, None, 503),
])
def test_real_app_active_production_requires_ledger_at_startup_and_for_exact_build_health(
    production_env, postgres_ready, monkeypatch, ledger_epoch, token, reported_epoch, status,
):
    for key, value in ACTIVE.items():
        monkeypatch.setenv(key, value)
    if ledger_epoch:
        monkeypatch.setenv("RECOVERY_LEDGER_EPOCH", ledger_epoch)
    if token:
        monkeypatch.setenv("RAILWAY_PRODUCTION_LEDGER_TOKEN", token)
    monkeypatch.setenv("SAMPLE_SYSTEM_METRICS", "0")
    prepare, bootstrap = Mock(), Mock()
    monkeypatch.setattr(main, "_prepare_database", prepare)
    monkeypatch.setattr(main, "_bootstrap_system", bootstrap)
    connect = Mock()
    ledger = connect.return_value
    if reported_epoch is None:
        ledger.getresponse.side_effect = OSError("Fictional ledger unavailable")
    else:
        ledger.getresponse.return_value = Mock(status=200, **{
            "read.return_value": json.dumps({"status": "ok", "epoch": reported_epoch}).encode(),
        })
    monkeypatch.setattr(railway_ledger.http.client, "HTTPConnection", connect)

    if status == 200:
        with TestClient(main.app):
            pass
        prepare.assert_called_once_with()
        bootstrap.assert_called_once_with()
    else:
        with pytest.raises(RuntimeError, match="requires the independent deletion ledger"), TestClient(main.app):
            pass
        prepare.assert_not_called()
        bootstrap.assert_not_called()

    connect.reset_mock()
    # The ledger can change after startup. Exercise the request even if this
    # ledger state would have refused a fresh start.
    result = TestClient(main.app).get("/api/health", headers=VALID, params={"railway_commit": COMMIT})
    assert result.status_code == status
    assert result.json() == ({"status": "ok", "commit": COMMIT} if status == 200 else {"status": "unready"})
    if ledger_epoch and token:
        connect.assert_called_once_with(LEDGER_HOST, railway_ledger.LEDGER_PORT, timeout=8)
        assert ledger.request.call_args.args == ("GET", "/health")
    else:
        connect.assert_not_called()


@pytest.mark.parametrize("active,database,result", [
    (False, "expected", "held"),
    (True, "expected", "live"),
    (False, "another_database", None),
    (False, None, None),
])
def test_real_cutover_health_checks_the_imported_database(
    production_env, postgres_ready, monkeypatch, active, database, result,
):
    move = "b" * 32
    monkeypatch.setenv("RAILWAY_PRODUCTION_MOVE", move)
    if active:
        for key, value in ACTIVE.items():
            monkeypatch.setenv(key, value)
        monkeypatch.setattr(railway_ledger, "ready_for_epoch", lambda _: True)

    def query(statement):
        if str(statement) == "SELECT current_database()":
            if database is None:
                raise SQLAlchemyError("Fictional database connection lost")
            return Mock(**{"scalar_one.return_value": f"epic_move_{move}" if database == "expected" else database})
        assert str(statement) == "SELECT 1"
        return Mock(**{"scalar_one.return_value": 1})

    postgres_ready.execute.side_effect = query
    response = TestClient(main.app).get(
        READINESS_PATH, headers=VALID, params={"railway_commit": COMMIT, "production_move": move},
    )
    if result is None:
        assert response.status_code == 503
        assert response.json() == {"status": "unready"}
    else:
        assert response.status_code == 200
        assert response.json() == {"status": "ok", "commit": COMMIT, "production_move": move, "phase": result}
    assert "no-store" in response.headers["Cache-Control"]


def test_real_app_account_deletion_waits_for_production_ledger_acknowledgement(client, db_session, monkeypatch):
    email = "delete-fixture@example.com"
    register_user(client, email)
    user = db_session.query(User).filter_by(email=email).one()
    user_id = user.id
    subject_hash = tombstone_protocol.subject_hash(user.provider_name, user.google_id)
    for key, value in {**PROD, **ACTIVE}.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("RECOVERY_LEDGER_EPOCH", EPOCH)
    monkeypatch.setenv("RAILWAY_PRODUCTION_LEDGER_TOKEN", LEDGER_TOKEN)
    connect = Mock()
    ledger = connect.return_value
    response = ledger.getresponse.return_value
    response.status = 503
    monkeypatch.setattr(railway_ledger.http.client, "HTTPConnection", connect)
    vps_socket = Mock(side_effect=AssertionError("Production Railway attempted to open the VPS ledger socket"))
    monkeypatch.setattr(tombstones, "socket", Mock(wraps=tombstones.socket, socket=vps_socket))

    assert client.delete("/api/me", headers=VALID).status_code == 503
    db_session.expire_all()
    assert db_session.get(User, user_id) is not None
    connect.assert_called_once_with(LEDGER_HOST, railway_ledger.LEDGER_PORT, timeout=8)

    response.status = 200
    response.read.return_value = b"ok\n"
    assert client.delete("/api/me", headers=VALID).status_code == 204
    db_session.expire_all()
    assert db_session.get(User, user_id) is None
    assert connect.call_count == 2
    assert ledger.request.call_args.args == ("POST", "/append")
    request = ledger.request.call_args.kwargs
    assert request["headers"]["Authorization"] == "Bearer " + LEDGER_TOKEN
    entry = json.loads(request["body"])
    assert entry["subject_hash"] == subject_hash
    assert set(entry) == {"subject_hash", "account_created_at", "deleted_at"}
    vps_socket.assert_not_called()

def test_redis_persistence_failure_blocks_production_migration(monkeypatch):
    upgrade = Mock()
    check = Mock(side_effect=RuntimeError("Railway Redis must verify RDB and AOF"))
    monkeypatch.setattr("railway_production_migrate.require_nonpersistent_redis", check)
    env = {**{**PROD, **ACTIVE, "RECOVERY_LEDGER_EPOCH": "f" * 32}, "REDIS_URL": "redis://fictional-cache"}
    with pytest.raises(RuntimeError, match="must verify RDB and AOF"):
        migrate(env, upgrade, Mock(return_value=True))
    check.assert_called_once_with("redis://fictional-cache")
    upgrade.assert_not_called()
