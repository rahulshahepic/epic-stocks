"""Origin, Caddy policy, private readiness and migration behavior on Railway."""
import base64
import hashlib
from unittest.mock import Mock

import pytest
from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse, Response
from fastapi.testclient import TestClient

from scaffold.client_ip import resolve_client_ip
from scaffold.railway_http import (
    RailwayOriginMiddleware, RailwayHTTPPolicyMiddleware, ORIGIN_DIGEST,
    ORIGIN_HEADER, CANONICAL_HOST, HEALTHCHECK_HOST, READINESS_PATH,
    MAINTENANCE_HTML, MAINTENANCE_CSP, OAUTH_CSP, NORMAL_CSP,
    SECURITY_HEADERS, provider_probe,
)
from scaffold.railway_readiness import pause_http
from scaffold.rate_limit import _ip_bucket
from railway_staging_migrate import migrate
from services.railway_ledger import ENVIRONMENT_ID, WEB_SERVICE_ID

# Deliberately fictional, never a live origin credential.
TOKEN = "a" * 43
DIGEST = hashlib.sha256(TOKEN.encode()).hexdigest()
VALID = {"Host": CANONICAL_HOST.decode(), ORIGIN_HEADER.decode(): TOKEN, "CF-Connecting-IP": "203.0.113.7"}
RAILWAY = {"APP_ENV": "staging", "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT_ID, "RAILWAY_SERVICE_ID": WEB_SERVICE_ID,
           ORIGIN_DIGEST: DIGEST}


@pytest.fixture
def secured(monkeypatch):
    monkeypatch.setenv(ORIGIN_DIGEST, DIGEST)
    inner = FastAPI()

    @inner.get("/api/check")
    def check(request: Request):
        ip, source = resolve_client_ip(request)
        return {"ip": ip, "source": source, "bucket": _ip_bucket(ip),
                "credential_visible": ORIGIN_HEADER.decode() in request.headers}

    @inner.get(READINESS_PATH)
    def readiness(request: Request):
        return JSONResponse({"probe": provider_probe(request.scope)}, status_code=200 if provider_probe(request.scope) else 404)

    @inner.get("/stream")
    def stream():
        return StreamingResponse(iter([b"one", b"two"]), media_type="text/event-stream")

    @inner.get("/{path:path}")
    def response(path: str):
        if path == "fail":
            raise RuntimeError("fictional error")
        if path == "missing":
            return HTMLResponse("not found", status_code=404)
        if path == "assets/session-abcdefgh.js":
            return HTMLResponse("not a public response", headers={"Set-Cookie": "session=fixture"})
        response_type = Response if path.startswith("assets/") else HTMLResponse
        return response_type("fixture", headers={
            "content-security-policy": "default-src *",
            "cache-control": "public, max-age=3600",
        })

    return RailwayHTTPPolicyMiddleware(RailwayOriginMiddleware(inner, lambda: True), lambda: True)


@pytest.mark.parametrize("changes", [
    {ORIGIN_HEADER.decode(): None}, {ORIGIN_HEADER.decode(): "not-the-proof"},
    {ORIGIN_HEADER.decode(): "b" * 43}, {"Host": "web-staging-74ab2b68.up.railway.app"},
    {"CF-Connecting-IP": "203.0.113.7, 198.51.100.2"}, {"CF-Connecting-IP": "fe80::1%eth0"},
    {"CF-Connecting-IP": None}, {"CF-Connecting-IP": "garbage"},
])
def test_rejects_direct_or_malformed_requests_before_application(secured, changes):
    headers = {key: value for key, value in {**VALID, **changes}.items() if value is not None}
    headers.update({"X-Forwarded-For": "203.0.113.7", "X-Forwarded-Host": CANONICAL_HOST.decode()})
    response = TestClient(secured).get("/api/check", headers=headers)
    assert response.status_code == 403
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["content-security-policy"] == NORMAL_CSP.decode()


def test_missing_digest_and_duplicate_proofs_fail_closed(secured, monkeypatch):
    client = TestClient(secured)
    headers = list(VALID.items()) + [(ORIGIN_HEADER.decode(), TOKEN)]
    assert client.get("/api/check", headers=headers).status_code == 403
    headers = list(VALID.items()) + [("CF-Connecting-IP", "198.51.100.2")]
    assert client.get("/api/check", headers=headers).status_code == 403
    monkeypatch.delenv(ORIGIN_DIGEST)
    assert client.get("/api/check", headers=VALID).status_code == 403


def test_client_ip_is_only_verified_cloudflare_address_and_credential_is_stripped(secured, monkeypatch):
    monkeypatch.setenv("CLIENT_IP_HEADER", "X-Real-IP")
    monkeypatch.setenv("TRUSTED_PROXY_HOPS", "1")
    client = TestClient(secured)
    response = client.get("/api/check", headers={**VALID, "X-Forwarded-For": "198.51.100.1", "X-Real-IP": "198.51.100.2"})
    assert response.json() == {"ip": "203.0.113.7", "source": "header:CF-Connecting-IP", "bucket": "203.0.113.7",
                               "credential_visible": False}
    for address in ("2001:db8:1::1", "2001:db8:1::2"):
        result = client.get("/api/check", headers={**VALID, "CF-Connecting-IP": address}).json()
        assert result["ip"] == address
        assert result["bucket"] == _ip_bucket("2001:db8:1::1")
    # A shared office IP shares the coarse rate bucket, irrespective of fake XFF.
    assert response.json()["bucket"] == client.get("/api/check", headers={**VALID, "X-Forwarded-For": "192.0.2.1"}).json()["bucket"]


def test_provider_probe_is_one_internal_host_and_route_only(secured):
    client = TestClient(secured)
    host = {"Host": HEALTHCHECK_HOST.decode()}
    assert client.get(READINESS_PATH, headers=host).json() == {"probe": True}
    assert client.get(READINESS_PATH + "?arbitrary=1", headers=host).status_code == 403
    database_check = READINESS_PATH + "?check=database"
    assert client.get(database_check, headers=host).status_code == 403
    assert client.get(database_check, headers={"Host": CANONICAL_HOST.decode()}).status_code == 403
    assert client.get("/api/check", headers=host).status_code == 403
    assert client.post(READINESS_PATH, headers=host).status_code == 403
    assert client.get(READINESS_PATH, headers={"Host": CANONICAL_HOST.decode()}).status_code == 403
    assert client.get(READINESS_PATH, headers=VALID).status_code == 404


@pytest.mark.parametrize("path,cache,csp,status", [
    ("/", "private, no-cache", NORMAL_CSP, 200),
    ("/portfolio", "private, no-cache", NORMAL_CSP, 200),
    ("/sw.js", "private, no-cache", NORMAL_CSP, 200),
    ("/manifest.json", "private, no-cache", NORMAL_CSP, 200),
    ("/icon-192.png", "private, no-cache", NORMAL_CSP, 200),
    ("/assets/index-abcdefgh.js", "public, max-age=31536000, immutable", NORMAL_CSP, 200),
    ("/assets/session-abcdefgh.js", "no-store", NORMAL_CSP, 200),
    ("/oauth/authorize", "no-store", OAUTH_CSP, 200),
    ("/admin-oauth/authorize", "no-store", OAUTH_CSP, 200),
    ("/api/export.csv", "no-store", NORMAL_CSP, 200),
    ("/mcp", "no-store", NORMAL_CSP, 200),
    ("/admin-mcp", "no-store", NORMAL_CSP, 200),
    ("/.well-known/oauth-authorization-server", "no-store", NORMAL_CSP, 200),
    ("/missing", "no-store", NORMAL_CSP, 404),
    ("/fail", "no-store", NORMAL_CSP, 500),
])
def test_response_policies_cover_success_private_and_errors(secured, path, cache, csp, status):
    response = TestClient(secured, raise_server_exceptions=False).get(path, headers=VALID)
    assert response.status_code == status
    assert response.headers.get_list("content-security-policy") == [csp.decode()]
    assert response.headers.get_list("cache-control") == [cache]
    for key, value in SECURITY_HEADERS.items():
        assert response.headers.get_list(key.decode()) == [value.decode()]
    assert response.headers["cdn-cache-control"] == (cache if "immutable" in cache else "no-store")


def test_stream_is_not_buffered_by_response_policy(secured):
    with TestClient(secured).stream("GET", "/stream", headers=VALID) as response:
        assert response.headers["cache-control"] == "no-store"
        assert b"".join(response.iter_bytes()) == b"onetwo"


def test_paused_recovery_page_matches_caddy_hash_and_is_never_cached(monkeypatch, secured):
    monkeypatch.setenv(ORIGIN_DIGEST, DIGEST)
    paused = RailwayHTTPPolicyMiddleware(RailwayOriginMiddleware(pause_http(secured), lambda: True), lambda: True)
    client = TestClient(paused)
    page = client.get("/", headers=VALID)
    assert page.status_code == 503
    assert "Down for Maintenance" in page.text
    style = MAINTENANCE_HTML.split("<style>", 1)[1].split("</style>", 1)[0]
    digest = base64.b64encode(hashlib.sha256(style.encode()).digest()).decode()
    assert MAINTENANCE_CSP.decode() == f"default-src 'none'; style-src 'sha256-{digest}'"
    assert page.headers.get_list("content-security-policy") == [MAINTENANCE_CSP.decode()]
    assert page.headers["cache-control"] == "no-store, no-cache"
    assert client.get("/api/check", headers=VALID).status_code == 503


def test_hetzner_and_production_are_not_reconfigured():
    inner = FastAPI()
    inner.add_api_route("/", lambda: {"ok": True})
    app = RailwayHTTPPolicyMiddleware(RailwayOriginMiddleware(inner, lambda: False), lambda: False)
    result = TestClient(app).get("/")
    assert result.json() == {"ok": True}
    assert "content-security-policy" not in result.headers


def test_predeploy_is_staging_only_requires_origin_enrollment_and_skips_paused_restore():
    upgrade = Mock()
    with pytest.raises(RuntimeError, match="staging web"):
        migrate({**RAILWAY, "APP_ENV": "production"}, upgrade=upgrade)
    with pytest.raises(RuntimeError, match="origin verifier"):
        migrate({**RAILWAY, ORIGIN_DIGEST: ""}, upgrade=upgrade)
    migrate({**RAILWAY, "STAGING_RAILWAY_PAUSED": "1"}, upgrade=upgrade)
    upgrade.assert_not_called()
    migrate(RAILWAY, upgrade=upgrade)
    upgrade.assert_called_once()
    assert upgrade.call_args.args[-1] == "head"


def test_real_app_wraps_early_origin_and_body_rejections(client, monkeypatch):
    for key, value in RAILWAY.items():
        monkeypatch.setenv(key, value)
    denied = client.post("/api/check", headers={"Host": CANONICAL_HOST.decode(), "Content-Length": "99999999"})
    assert denied.status_code == 403
    assert denied.headers["content-security-policy"] == NORMAL_CSP.decode()
    oversized = client.post("/api/check", headers={**VALID, "Content-Length": "99999999"})
    assert oversized.status_code == 413
    assert oversized.headers["cache-control"] == "no-store"


def test_predeploy_failure_propagates_and_never_starts_the_candidate():
    upgrade = Mock(side_effect=RuntimeError("fictional migration failure"))
    with pytest.raises(RuntimeError, match="fictional migration failure"):
        migrate(RAILWAY, upgrade=upgrade)
    upgrade.assert_called_once()


def test_origin_rotation_accepts_only_current_and_explicit_previous_proofs(secured, monkeypatch):
    from scaffold.railway_http import PREVIOUS_DIGEST
    previous = "b" * 43
    monkeypatch.setenv(PREVIOUS_DIGEST, hashlib.sha256(previous.encode()).hexdigest())
    client = TestClient(secured)
    assert client.get("/api/check", headers=VALID).status_code == 200
    assert client.get("/api/check", headers={**VALID, ORIGIN_HEADER.decode(): previous}).status_code == 200
    assert client.get("/api/check", headers={**VALID, ORIGIN_HEADER.decode(): "c" * 43}).status_code == 403
    monkeypatch.delenv(PREVIOUS_DIGEST)
    assert client.get("/api/check", headers={**VALID, ORIGIN_HEADER.decode(): previous}).status_code == 403



def test_outer_wrapper_failure_has_security_policy():
    async def broken(scope, receive, send):
        raise RuntimeError("fictional wrapper failure")

    app = RailwayHTTPPolicyMiddleware(broken, lambda: True)
    response = TestClient(app, raise_server_exceptions=False).get("/")
    assert response.status_code == 500
    assert response.headers["content-security-policy"] == NORMAL_CSP.decode()
    assert response.headers["cache-control"] == "no-store"

def test_redis_persistence_failure_blocks_staging_migration(monkeypatch):
    upgrade = Mock()
    check = Mock(side_effect=RuntimeError("Railway Redis must verify RDB and AOF"))
    monkeypatch.setattr("railway_staging_migrate.require_nonpersistent_redis", check)
    env = {**RAILWAY, "REDIS_URL": "redis://fictional-cache"}
    with pytest.raises(RuntimeError, match="must verify RDB and AOF"):
        migrate(env, upgrade)
    check.assert_called_once_with("redis://fictional-cache")
    upgrade.assert_not_called()
