"""Synthetic provider responses; never use a real Railway credential in tests."""
import json
from datetime import datetime, timedelta, timezone

import pytest
import httpx
from cryptography.exceptions import InvalidTag

from scaffold.models import SystemSettings
from services import railway_metrics as metrics, railway_metrics_auth as auth

CLIENT = "rlwy_oaci_FictionalApp"
KEY = "12" * 32
ACCESS = "fake-access-token"
REFRESH = "fake-refresh-token"
PROJECT, ENVIRONMENT, WORKER = metrics.ENVIRONMENTS["staging"]


def configure(monkeypatch):
    for name, value in {
        "APP_ENV": "staging", "RAILWAY_PROJECT_ID": PROJECT, "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT,
        "RAILWAY_SERVICE_ID": WORKER, "RAILWAY_METRICS_OAUTH_CLIENT_ID": CLIENT,
        "RAILWAY_METRICS_STATE_KEY": KEY, "RAILWAY_METRICS_PAIRING_ATTEMPT": "first",
    }.items():
        monkeypatch.setenv(name, value)


def response(access=ACCESS, refresh=REFRESH, scope=auth.SCOPE):
    return {"access_token": access, "refresh_token": refresh, "expires_in": 3600, "scope": scope}


def device():
    return {"device_code": "fake-private-device-code", "user_code": "TEST-CODE",
            "verification_uri": auth.VERIFY_URL, "expires_in": 600}


def test_device_flow_is_private_and_read_scope(db_session, monkeypatch):
    configure(monkeypatch)
    calls = []
    def oauth(endpoint, payload):
        calls.append((endpoint, payload))
        if endpoint == auth.DEVICE_ENDPOINT:
            assert payload == {"client_id": CLIENT, "scope": auth.SCOPE, "prompt": "consent"}
            return device()
        assert payload["device_code"] == "fake-private-device-code"
        pairing = auth.pairing_view(db_session)
        assert pairing["state"] == "waiting" and pairing["code"] == "TEST-CODE"
        assert "fake-private-device-code" not in json.dumps(pairing)
        return response()
    monkeypatch.setattr(auth, "_oauth", oauth)
    monkeypatch.setattr(auth.time, "sleep", lambda _: None)
    def verify(token, project):
        assert (token, project) == (ACCESS, PROJECT)
    monkeypatch.setattr(auth, "_verify_project", verify)
    assert auth.access_token(db_session) == (ACCESS, None)
    sealed = db_session.get(SystemSettings, auth.STATE_KEY).value
    assert ACCESS not in sealed and REFRESH not in sealed
    assert auth.pairing_view(db_session) == {"state": "connected"}
    assert auth.access_token(db_session) == (ACCESS, None)
    assert len(calls) == 2
    # A web replica cannot collect or decrypt, even if config was miscopied.
    monkeypatch.setenv("RAILWAY_SERVICE_ID", "web")
    assert auth.access_token(db_session) == (None, "not_configured")


def test_refresh_rotation_and_revocation(db_session, monkeypatch):
    configure(monkeypatch)
    config = auth._config()
    auth._store(db_session, config, {"attempt": "first", "tokens": {"access_token": ACCESS, "refresh_token": REFRESH, "expires_at": 0}})
    def refresh(endpoint, payload):
        assert endpoint == auth.TOKEN_ENDPOINT
        assert payload["refresh_token"] == REFRESH and payload["grant_type"] == "refresh_token"
        return response("new-access", "new-refresh")
    monkeypatch.setattr(auth, "_oauth", refresh)
    monkeypatch.setattr(auth, "_verify_project", lambda *_: None)
    assert auth.access_token(db_session) == ("new-access", None)
    state = auth._load(db_session, config)
    assert state["tokens"]["refresh_token"] == "new-refresh"
    assert "new-refresh" not in db_session.get(SystemSettings, auth.STATE_KEY).value
    state["tokens"]["expires_at"] = 0
    auth._store(db_session, config, state)
    monkeypatch.setattr(auth, "_oauth", lambda *_: {"error": "invalid_grant"})
    assert auth.access_token(db_session) == (None, "authorization_required")
    assert auth.pairing_view(db_session) == {"state": "required"}
    assert auth._load(db_session, config) == {"attempt": "first"}


@pytest.mark.parametrize("scope", ["openid project:member offline_access", "openid workspace:viewer offline_access", "openid project:viewer"])
def test_scope_escalation_rejected(scope):
    with pytest.raises(ValueError):
        auth._tokens(response(scope=scope))


def test_project_check_rejects_any_extra_or_wrong_project(monkeypatch):
    def result(projects):
        return {"data": {"externalWorkspaces": [{"projects": [{"id": id_} for id_ in projects]}]}}
    for projects in ([PROJECT, "other"], ["other"], []):
        monkeypatch.setattr(auth, "_json", lambda *_, **__: result(projects))
        with pytest.raises(PermissionError):
            auth._verify_project(ACCESS, PROJECT)
    monkeypatch.setattr(auth, "_json", lambda *_, **__: result([PROJECT]))
    auth._verify_project(ACCESS, PROJECT)


def test_failed_enrollment_is_not_retried_until_explicit_new_attempt(db_session, monkeypatch):
    configure(monkeypatch)
    calls = []
    def oauth(endpoint, payload):
        calls.append(endpoint)
        return device() if endpoint == auth.DEVICE_ENDPOINT else {"error": "access_denied"}
    monkeypatch.setattr(auth, "_oauth", oauth)
    monkeypatch.setattr(auth.time, "sleep", lambda _: None)
    assert auth.access_token(db_session) == (None, "authorization_required")
    assert auth.pairing_view(db_session) == {"state": "failed"}
    assert auth.access_token(db_session) == (None, "authorization_required")
    assert len(calls) == 2
    monkeypatch.setenv("RAILWAY_METRICS_PAIRING_ATTEMPT", "second")
    assert auth.access_token(db_session) == (None, "authorization_required")
    assert len(calls) == 4


def test_pairing_is_expiring_and_environment_scoped(db_session, monkeypatch):
    configure(monkeypatch)
    now = datetime.now(timezone.utc)
    auth._pair_status(db_session, ENVIRONMENT, "waiting", code="TEST-CODE", expires=(now + timedelta(minutes=5)).timestamp())
    assert auth.pairing_view(db_session, now)["code"] == "TEST-CODE"
    assert auth.pairing_view(db_session, now + timedelta(minutes=6)) == {"state": "required"}
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_ID", metrics.ENVIRONMENTS["production"][1])
    assert auth.pairing_view(db_session, now) is None


def test_auth_state_is_not_readable_with_other_key_or_client(db_session, monkeypatch):
    configure(monkeypatch)
    original = auth._config()
    auth._store(db_session, original, {"attempt": "first", "tokens": {"access_token": ACCESS}})
    monkeypatch.setenv("RAILWAY_METRICS_STATE_KEY", "ab" * 32)
    with pytest.raises(InvalidTag):  # AES-GCM rejects different key or associated data.
        auth._load(db_session, auth._config())
    monkeypatch.setenv("RAILWAY_METRICS_STATE_KEY", KEY)
    monkeypatch.setenv("RAILWAY_METRICS_OAUTH_CLIENT_ID", "rlwy_oaci_OtherApp")
    with pytest.raises(InvalidTag):
        auth._load(db_session, auth._config())


@pytest.mark.parametrize(("status", "body", "error"), [
    (200, b'{"access_token":"synthetic"}', None),
    (400, b'{"error":"authorization_pending"}', None),
    (401, b'{"error":"invalid_grant"}', None),
    (302, b'{"error":"redirect"}', "Monitoring OAuth unavailable"),
    (500, b'{"error":"outage"}', "Monitoring OAuth unavailable"),
    (200, b'x' * (auth.MAX_RESPONSE + 1), "Monitoring OAuth response too large"),
])
def test_oauth_http_response_is_bounded_and_never_redirects(monkeypatch, status, body, error):
    def handler(request):
        assert request.method == "POST" and str(request.url) == auth.TOKEN_ENDPOINT
        return httpx.Response(status, content=body, headers={"Location": "https://example.invalid"})
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        monkeypatch.setattr(auth.httpx, "stream", client.stream)
        if error:
            with pytest.raises(ValueError, match=error):
                auth._oauth(auth.TOKEN_ENDPOINT, {"client_id": CLIENT})
        else:
            assert auth._oauth(auth.TOKEN_ENDPOINT, {"client_id": CLIENT}) == json.loads(body)


def test_oauth_rejects_unrecognized_endpoint():
    with pytest.raises(ValueError, match="Unexpected monitoring OAuth endpoint"):
        auth._oauth("https://example.invalid", {})
