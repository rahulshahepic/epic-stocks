"""Exercise the HTTP login routes with a local signer and no external provider."""
import json
import time
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from joserfc import jwt
from joserfc.jwk import RSAKey

from scaffold.models import User
from scaffold.providers.auth import oidc

ISSUER = "https://identity.example.test"
CONFIG = {"issuer": ISSUER, "authorization_endpoint": ISSUER + "/authorize",
          "token_endpoint": ISSUER + "/token", "jwks_uri": ISSUER + "/keys"}
LOGIN = dict(provider="fixture", redirect_uri="http://localhost/auth/callback",
             state="opaque", code_challenge="challenge")
CALLBACK = dict(provider="fixture", redirect_uri=LOGIN["redirect_uri"],
                code="first", code_verifier="verifier")


@pytest.fixture(scope="module")
def signer():
    return RSAKey.generate_key(2048, parameters={"kid": "current"})


@pytest.fixture
def provider(monkeypatch, signer):
    monkeypatch.setenv("OIDC_PROVIDERS", json.dumps([dict(
        name="fixture", discovery_url=ISSUER + "/config", client_id="app")]))
    monkeypatch.setattr(oidc, "_oidc_config_cache", {})
    monkeypatch.setattr(oidc, "_jwks_cache", {})
    monkeypatch.setattr("scaffold.routers.auth_router._notify_admin_new_user", lambda *_: None)
    faults = {}
    calls = []

    def request(url, *, timeout, data=None):
        path = urlsplit(url).path
        calls.append(path)
        assert timeout == 10
        req = httpx.Request("POST" if data else "GET", url)
        if data:
            assert data["code_verifier"] == "verifier"
            assert data["redirect_uri"] == LOGIN["redirect_uri"]
            assert data["grant_type"] == "authorization_code"
        if path in faults:
            status, body = faults.pop(path)
            if status is None:
                raise httpx.ReadTimeout("provider timed out")
            if isinstance(body, bytes):
                return httpx.Response(status, content=body, request=req)
            return httpx.Response(status, json=body, request=req)
        if path == "/config":
            body = CONFIG
        elif path == "/keys":
            body = {"keys": [signer.as_dict(private=False)]}
        else:
            assert path == "/token" and data["client_id"] == "app"
            claims = dict(iss=ISSUER, aud="app", sub="fictional", exp=int(time.time()) + 300,
                          email="test@example.com", email_verified=True)
            body = {"id_token": jwt.encode({"alg": "RS256", "kid": "current"}, claims, signer)}
        return httpx.Response(200, json=body, request=req)

    monkeypatch.setattr(httpx, "get", request)
    monkeypatch.setattr(httpx, "post", request)
    return faults, calls


@pytest.mark.parametrize("failure", [
    (404, {"detail": "private-provider-detail"}), (503, {}), (None, None), (200, []), (200, {"issuer": ISSUER}), (200, b"not JSON"),
    (200, {**CONFIG, "token_endpoint": "/relative"}),
    (200, {**CONFIG, "jwks_uri": "https://host:bad/keys"}),
    (200, {**CONFIG, "id_token_signing_alg_values_supported": "RS256"}),
])
def test_discovery_retries_without_caching_failure(client, provider, failure, caplog):
    faults, calls = provider
    faults["/config"] = failure
    result = client.get("/api/auth/login", params=LOGIN)
    assert result.status_code == 503
    assert not result.cookies
    _assert_warning(caplog, result, failure)
    for _ in range(2):
        url = urlsplit(client.get("/api/auth/login", params=LOGIN).json()["authorization_url"])
        assert url.hostname == "identity.example.test"
        assert parse_qs(url.query)["state"] == ["opaque"]
    assert calls == ["/config", "/config"]


@pytest.mark.parametrize("path,failure,status", [
    ("/token", (400, {"detail": "private-provider-detail"}), 401),
    ("/token", (503, {}), 503),
    ("/token", (429, {}), 503),
    ("/token", (200, {"id_token": 5}), 401),
    ("/keys", (200, {"keys": [{}]}), 503),
    ("/token", (None, None), 503),
    ("/token", (200, []), 401),
    ("/token", (200, {}), 401),
    ("/token", (200, {"id_token": "invalid"}), 401),
    ("/keys", (503, {}), 503),
    ("/keys", (200, {"keys": []}), 503),
])
def test_callback_recovers_without_partial_session(client, db_session, provider, caplog, path, failure, status):
    faults, calls = provider
    faults[path] = failure
    result = client.post("/api/auth/callback", json=CALLBACK)
    assert result.status_code == status
    assert not result.cookies and "access_token" not in result.json()
    _assert_warning(caplog, result, failure)
    assert db_session.query(User).count() == 0
    if failure == (200, {"id_token": "invalid"}):
        assert calls.count("/keys") == 2
    retry = client.post("/api/auth/callback", json={**CALLBACK, "code": "fresh"})
    assert retry.json() == {"ok": True, "account_id": db_session.query(User).one().id} and retry.cookies
    assert db_session.query(User).one().email == "test@example.com"
    assert calls.count("/token") == 2


def test_rotated_signer_refreshes_keys_once_and_reuses_new_set(client, provider, db_session):
    faults, calls = provider
    old = RSAKey.generate_key(2048, parameters={"kid": "previous"})
    faults["/keys"] = (200, {"keys": [old.as_dict(private=False)]})
    for code in ("first", "second"):
        response = client.post("/api/auth/callback", json={**CALLBACK, "code": code})
        assert response.json() == {"ok": True, "account_id": db_session.query(User).one().id} and response.cookies
    assert calls == ["/config", "/token", "/keys", "/keys", "/token"]
    assert db_session.query(User).count() == 1


def _assert_warning(caplog, result, failure):
    warnings = [r for r in caplog.records if r.name == "scaffold.routers.auth_router" and r.levelname == "WARNING"]
    assert len(warnings) == 1
    warning = warnings[0].getMessage()
    assert "fixture" in warning
    assert "private-provider-detail" not in result.text + caplog.text
    if failure[0] is None:
        assert "ReadTimeout" in warning
    elif failure[0] != 200:
        assert f"HTTP {failure[0]}" in warning
    elif result.status_code == 503:
        assert "ProviderUnavailable" in warning
    else:
        assert "rejected" in warning


@pytest.mark.parametrize("existing", [False, True], ids=["new", "returning"])
@pytest.mark.parametrize("override,status", [
    ({"email_verified": "false"}, 403),
    ({"email_verified": "true"}, 403),
    ({"email_verified": 1}, 403),
    ({"email_verified": False}, 403),
    ({"email_verified": None}, 403),
    ({"email": None, "preferred_username": "alias@example.test"}, 401),
    ({"email": "   "}, 401),
    ({"email": " test@example.com"}, 401),
    ({"email": ["invalid"]}, 401),
    ({"sub": 123}, 401),
    ({"sub": " "}, 401),
    ({"name": {}}, 401),
    ({"picture": ["invalid"]}, 401),
])
def test_callback_rejects_invalid_identity_before_user_write(
    client, db_session, provider, signer, existing, override, status,
):
    faults, _ = provider
    if existing:
        assert client.post("/api/auth/callback", json=CALLBACK).status_code == 200
        client.cookies.clear()
        original = db_session.query(User).one()
        before = (original.id, original.email, original.name, original.last_login)
    claims = dict(iss=ISSUER, aud="app", sub="fictional", exp=int(time.time()) + 300,
                  email="changed@example.test", email_verified=True, name="Changed")
    claims.update(override)
    token = jwt.encode({"alg": "RS256", "kid": "current"}, claims, signer)
    faults["/token"] = (200, {"id_token": token})
    result = client.post("/api/auth/callback", json={**CALLBACK, "code": "invalid", "return_token": True})
    assert result.status_code == status
    assert not result.cookies and "access_token" not in result.json()
    assert "changed@example.test" not in result.text
    db_session.expire_all()
    if existing:
        user = db_session.query(User).one()
        assert (user.id, user.email, user.name, user.last_login) == before
    else:
        assert db_session.query(User).count() == 0
    retry = client.post("/api/auth/callback", json={**CALLBACK, "code": "retry"})
    assert retry.json() == {"ok": True, "account_id": db_session.query(User).one().id} and retry.cookies
    assert db_session.query(User).one().email == "test@example.com"


@pytest.mark.parametrize("existing", [False, True], ids=["new", "returning"])
def test_verified_callback_allows_matching_invitation(client, make_client, provider, existing):
    with make_client("sender@example.com") as owner:
        if existing:
            assert client.post("/api/auth/callback", json=CALLBACK).status_code == 200
            client.cookies.clear()
        invite = owner.post("/api/sharing/invite", json={"email": "test@example.com"}).json()
        login = client.post("/api/auth/callback", json={**CALLBACK, "code": "fresh"})
        assert login.status_code == 200
        accepted = client.post("/api/sharing/accept", json={"code": invite["short_code"]})
        assert accepted.json()["status"] == "accepted"
        assert client.get("/api/sharing/received").json()[0]["id"] == invite["id"]
