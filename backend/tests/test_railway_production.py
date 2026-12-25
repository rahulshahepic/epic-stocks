"""Production-specific identity, held candidate and Caddy parity."""
import hashlib
from unittest.mock import Mock

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from railway_production_migrate import migrate
from scaffold import railway_production as production
from scaffold.client_ip import resolve_client_ip
from scaffold.railway_http import (
    HEALTHCHECK_HOST, ORIGIN_HEADER, READINESS_PATH, NORMAL_CSP, SECURITY_HEADERS,
    RailwayHTTPPolicyMiddleware, RailwayOriginMiddleware,
)
from scaffold.railway_readiness import pause_production_http, ready
from services import railway_ledger

TOKEN = "p" * 43
PROOF = hashlib.sha256(TOKEN.encode()).hexdigest()
COMMIT = "a" * 40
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


@pytest.fixture
def enrolled(monkeypatch):
    for k, v in PROD.items():
        monkeypatch.setenv(k, v)
    for k in ACTIVE:
        monkeypatch.delenv(k, raising=False)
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
