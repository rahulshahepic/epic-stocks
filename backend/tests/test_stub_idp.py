"""The E2E stub identity provider (scaffold/routers/test_idp.py).

Two layers: the stub's own protocol surface (discovery, JWKS, authorize
validation, PKCE-bound single-use codes), and the full sign-in loop
through the app's real /api/auth/login and /api/auth/callback routes
with the stub answering on the other side — the same flow the browser
journeys drive, without an external IdP. The bridge below routes the
OIDC client's httpx calls into the test client, so both sides run
their real code; only the network hop is in-process.
"""
import base64
import hashlib
import json
from urllib.parse import parse_qs, urlsplit

import pytest
from joserfc.jwk import KeySet

from scaffold.providers.auth import oidc

DISCOVERY = "http://testserver/test-idp/.well-known/openid-configuration"
REDIRECT_URI = "http://testserver/auth/callback"
VERIFIER = "stub-verifier-for-tests"
CHALLENGE = base64.urlsafe_b64encode(
    hashlib.sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()


@pytest.fixture
def stub_provider(client, monkeypatch):
    monkeypatch.setenv("OIDC_PROVIDERS", json.dumps([dict(
        name="stub", label="Stub IdP", client_id="stub-client",
        client_secret="stub-secret", discovery_url=DISCOVERY)]))
    monkeypatch.setattr(oidc, "_oidc_config_cache", {})
    monkeypatch.setattr(oidc, "_jwks_cache", {})
    monkeypatch.setattr(
        "scaffold.routers.auth_router._notify_admin_new_user", lambda *_: None)

    def get(url, *, timeout):
        assert timeout == 10
        return client.get(urlsplit(url).path)

    def post(url, *, timeout, data=None):
        assert timeout == 10
        return client.post(urlsplit(url).path, data=data)

    monkeypatch.setattr(oidc.httpx, "get", get)
    monkeypatch.setattr(oidc.httpx, "post", post)
    return client


def _authorize_params(**overrides):
    params = dict(client_id="stub-client", redirect_uri=REDIRECT_URI,
                  state="state-123", code_challenge=CHALLENGE,
                  code_challenge_method="S256", response_type="code")
    params.update(overrides)
    return params


def _decide(client, email="stub-user@example.test", decision="allow", **overrides):
    form = dict(client_id="stub-client", redirect_uri=REDIRECT_URI,
                state="state-123", code_challenge=CHALLENGE,
                email=email, name="Stub User", decision=decision)
    form.update(overrides)
    return client.post("/test-idp/authorize/decide", data=form,
                       follow_redirects=False)


def test_discovery_and_jwks_are_well_formed(client):
    doc = client.get("/test-idp/.well-known/openid-configuration").json()
    assert doc["issuer"].endswith("/test-idp")
    assert doc["authorization_endpoint"].endswith("/test-idp/authorize")
    assert doc["token_endpoint"].endswith("/test-idp/token")
    assert doc["jwks_uri"].endswith("/test-idp/jwks")
    assert doc["id_token_signing_alg_values_supported"] == ["RS256"]
    keys = client.get("/test-idp/jwks").json()["keys"]
    key_set = KeySet.import_key_set({"keys": keys})
    assert len(key_set.keys) == 1
    assert keys[0]["kid"] == "stub-idp-1"
    assert "d" not in keys[0]  # public half only


def test_authorize_requires_a_pkce_code_flow(client):
    r = client.get("/test-idp/authorize", params=_authorize_params(code_challenge=""))
    assert r.status_code == 400
    r = client.get("/test-idp/authorize",
                   params=_authorize_params(code_challenge_method="plain"))
    assert r.status_code == 400
    r = client.get("/test-idp/authorize", params=_authorize_params(response_type="token"))
    assert r.status_code == 400
    r = client.get("/test-idp/authorize", params=_authorize_params())
    assert r.status_code == 200
    assert "Stub identity provider" in r.text


def test_deny_redirects_back_with_an_error_and_the_state(client):
    r = _decide(client, decision="deny")
    assert r.status_code == 302
    q = parse_qs(urlsplit(r.headers["location"]).query)
    assert q["error"] == ["access_denied"]
    assert q["error_description"] == ["Sign-in was cancelled at the provider"]
    assert q["state"] == ["state-123"]


def test_token_exchange_enforces_pkce_single_use_and_binding(client):
    code = parse_qs(urlsplit(_decide(client).headers["location"]).query)["code"][0]

    def exchange(**overrides):
        form = dict(grant_type="authorization_code", code=code,
                    redirect_uri=REDIRECT_URI, code_verifier=VERIFIER,
                    client_id="stub-client")
        form.update(overrides)
        return client.post("/test-idp/token", data=form)

    # Wrong verifier: refused, and the failed attempt consumes the code.
    r = exchange(code_verifier="not-the-verifier")
    assert r.status_code == 400
    assert r.json()["error"] == "invalid_grant"
    r = exchange()
    assert r.status_code == 400  # already used (by the failed attempt)

    # A fresh code with a mismatched redirect is refused the same way.
    code2 = parse_qs(urlsplit(_decide(client).headers["location"]).query)["code"][0]
    r = exchange(code=code2, redirect_uri="http://testserver/other")
    assert r.status_code == 400

    # And a fresh code presented by a different client is refused too.
    code2b = parse_qs(urlsplit(_decide(client).headers["location"]).query)["code"][0]
    r = exchange(code=code2b, client_id="some-other-client")
    assert r.status_code == 400
    assert r.json()["error"] == "invalid_grant"

    # The happy path returns a signed id_token for the chosen identity.
    code3 = parse_qs(urlsplit(
        _decide(client, email="chosen@example.test").headers["location"]).query)["code"][0]
    r = exchange(code=code3)
    assert r.status_code == 200, r.text
    assert r.json()["id_token"]
    r = exchange(code=code3)
    assert r.status_code == 400  # single use


def test_full_sign_in_loop_through_the_real_auth_routes(stub_provider):
    client = stub_provider
    start = client.get("/api/auth/login", params=dict(
        provider="stub", code_challenge=CHALLENGE,
        redirect_uri=REDIRECT_URI, state="state-123"))
    assert start.status_code == 200, start.text
    auth_url = start.json()["authorization_url"]
    parts = urlsplit(auth_url)
    assert parts.path == "/test-idp/authorize"
    q = {k: v[0] for k, v in parse_qs(parts.query).items()}
    assert q["state"] == "state-123" and q["code_challenge"] == CHALLENGE

    page = client.get(parts.path, params=q)
    assert page.status_code == 200
    decided = _decide(client, email="loop@example.test")
    code = parse_qs(urlsplit(decided.headers["location"]).query)["code"][0]

    callback = client.post("/api/auth/callback", json=dict(
        provider="stub", code=code, code_verifier=VERIFIER,
        redirect_uri=REDIRECT_URI))
    assert callback.status_code == 200, callback.text
    assert callback.json()["ok"] is True
    me = client.get("/api/me")
    assert me.status_code == 200
    assert me.json()["email"] == "loop@example.test"


def test_a_wrong_verifier_fails_the_callback_without_a_session(stub_provider):
    client = stub_provider
    decided = _decide(client, email="nope@example.test")
    code = parse_qs(urlsplit(decided.headers["location"]).query)["code"][0]
    callback = client.post("/api/auth/callback", json=dict(
        provider="stub", code=code, code_verifier="wrong-verifier",
        redirect_uri=REDIRECT_URI))
    assert callback.status_code == 401
    assert client.get("/api/me").status_code == 401


@pytest.mark.parametrize("fault", ["expired", "wrong-key", "no-email"])
def test_stub_faults_fail_the_callback_without_a_session(stub_provider, fault):
    client = stub_provider
    decided = _decide(client, email=f"{fault}@example.test", fault=fault)
    code = parse_qs(urlsplit(decided.headers["location"]).query)["code"][0]
    callback = client.post("/api/auth/callback", json=dict(
        provider="stub", code=code, code_verifier=VERIFIER,
        redirect_uri=REDIRECT_URI))
    assert callback.status_code == 401
    assert client.get("/api/me").status_code == 401


def test_an_unknown_stub_fault_is_refused_at_the_authorize_step(client):
    r = _decide(client, fault="make-it-weird")
    assert r.status_code == 400


def test_the_stub_refuses_to_serve_a_production_looking_process(client, monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    assert client.get("/test-idp/.well-known/openid-configuration").status_code == 404
    assert client.get("/test-idp/jwks").status_code == 404
    assert client.get("/test-idp/authorize",
                      params=_authorize_params()).status_code == 404
