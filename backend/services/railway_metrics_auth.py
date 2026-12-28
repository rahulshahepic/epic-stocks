"""Project-viewer OAuth for the Railway scheduler. The web process sees only a pairing code."""
import base64
import json
import os
import re
import time
from datetime import datetime, timezone

import httpx
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from scaffold.models import SystemSettings
from services.diagnostic_sources import _json

DEVICE_ENDPOINT = "https://backboard.railway.com/oauth/device/auth"
TOKEN_ENDPOINT = "https://backboard.railway.com/oauth/token"
VERIFY_URL = "https://railway.com/activate"
SCOPE = "openid project:viewer offline_access"
STATE_KEY = "diagnostics:railway:oauth:sealed"
PAIR_KEY = "diagnostics:railway:oauth:pairing"
MAX_RESPONSE = 32768
PROJECT_QUERY = "query { externalWorkspaces { projects { id } } }"


def _save(db, key, value):
    row = db.get(SystemSettings, key)
    if row is None:
        db.add(SystemSettings(key=key, value=value))
    else:
        row.value = value
    db.commit()


def _config():
    from services.railway_metrics import ENVIRONMENTS, is_worker
    if not is_worker():
        return None
    client = os.getenv("RAILWAY_METRICS_OAUTH_CLIENT_ID", "")
    key = os.getenv("RAILWAY_METRICS_STATE_KEY", "")
    attempt = os.getenv("RAILWAY_METRICS_PAIRING_ATTEMPT", "")
    if not re.fullmatch(r"rlwy_oaci_[A-Za-z0-9]{1,100}", client):
        return None
    if not re.fullmatch(r"[0-9a-fA-F]{64}", key):
        return None
    project, environment, _ = ENVIRONMENTS[os.environ["APP_ENV"]]
    # The associated data binds the encrypted record to exactly one client and environment.
    return client, AESGCM(bytes.fromhex(key)), f"{project}:{environment}:{client}".encode(), project, environment, attempt


def _load(db, config):
    row = db.get(SystemSettings, STATE_KEY)
    if row is None:
        return {}
    if len(row.value) > MAX_RESPONSE * 2:
        raise ValueError("Invalid monitoring credential state")
    encrypted = base64.b64decode(row.value, validate=True)
    state = json.loads(config[1].decrypt(encrypted[:12], encrypted[12:], config[2]))
    if not isinstance(state, dict):
        raise ValueError("Invalid monitoring credential state")
    return state


def _store(db, config, state):
    raw = json.dumps(state, allow_nan=False).encode()
    if len(raw) > MAX_RESPONSE:
        raise ValueError("Invalid monitoring credential state")
    nonce = os.urandom(12)
    _save(db, STATE_KEY, base64.b64encode(nonce + config[1].encrypt(nonce, raw, config[2])).decode())


def _pair_status(db, environment, state, *, code=None, expires=None):
    # Only the human-readable device code (not the OAuth device code) reaches the web.
    data = {"environment_id": environment, "state": state}
    if state == "waiting":
        data.update(code=code, expires_at_utc=datetime.fromtimestamp(expires, timezone.utc).isoformat())
    _save(db, PAIR_KEY, json.dumps(data))


def pairing_view(db, now=None):
    from services.railway_metrics import ENVIRONMENTS
    now = now or datetime.now(timezone.utc)
    expected = ENVIRONMENTS.get(os.getenv("APP_ENV", ""))
    row = db.get(SystemSettings, PAIR_KEY)
    if not expected or os.getenv("RAILWAY_ENVIRONMENT_ID") != expected[1] or not row or len(row.value) > 512:
        return None
    try:
        data = json.loads(row.value)
        if data["environment_id"] != expected[1] or data["state"] not in {"waiting", "connected", "required", "failed"}:
            return None
        if data["state"] == "waiting":
            expiry = datetime.fromisoformat(data["expires_at_utc"])
            if expiry.tzinfo is None or not 0 < (expiry - now).total_seconds() <= 600:
                return {"state": "required"}
            if not re.fullmatch(r"[A-Z0-9]{4}-[A-Z0-9]{4}", data["code"]):
                return None
            return {"state": "waiting", "code": data["code"], "expires_at_utc": expiry.isoformat()}
        return {"state": data["state"]}
    except (ValueError, KeyError, TypeError, AttributeError):
        return None


def _oauth(endpoint, payload):
    if endpoint not in {DEVICE_ENDPOINT, TOKEN_ENDPOINT}:
        raise ValueError("Unexpected monitoring OAuth endpoint")
    with httpx.stream("POST", endpoint, data=payload, timeout=8, follow_redirects=False) as response:
        if response.status_code not in {200, 400, 401}:
            raise ValueError("Monitoring OAuth unavailable")
        raw = bytearray()
        for chunk in response.iter_bytes():
            raw.extend(chunk)
            if len(raw) > MAX_RESPONSE:
                raise ValueError("Monitoring OAuth response too large")
        return json.loads(raw)


def _token_text(value):
    if not isinstance(value, str) or not re.fullmatch(r"[!-~]{1,12000}", value):
        raise ValueError("Invalid monitoring OAuth token")
    return value


def _tokens(response, previous_refresh=None):
    scope = response.get("scope", SCOPE if previous_refresh else "")
    if not isinstance(scope, str) or set(scope.split()) != set(SCOPE.split()):
        raise ValueError("Monitoring OAuth grant does not have the exact viewer scopes")
    expiry = response.get("expires_in")
    if type(expiry) is not int or not 1 <= expiry <= 7200:
        raise ValueError("Invalid monitoring OAuth expiration")
    return {"access_token": _token_text(response["access_token"]),
            "refresh_token": _token_text(response.get("refresh_token", previous_refresh)),
            "expires_at": int(time.time()) + expiry}


def _verify_project(token, project):
    from services.railway_metrics import API
    response = _json("POST", API, max_bytes=MAX_RESPONSE, headers={"Authorization": f"Bearer {token}"},
                     json={"query": PROJECT_QUERY})
    if response.get("errors"):
        raise ValueError("Monitoring OAuth project check unavailable")
    projects = [p["id"] for w in response["data"]["externalWorkspaces"] for p in w["projects"]]
    if projects != [project]:
        raise PermissionError("Monitoring OAuth must be restricted to exactly this project")


def _enroll(db, config):
    client, _, _, project, environment, attempt = config
    response = _oauth(DEVICE_ENDPOINT, {"client_id": client, "scope": SCOPE, "prompt": "consent"})
    if response.get("verification_uri") != VERIFY_URL:
        raise ValueError("Unexpected monitoring OAuth verification page")
    code = response["user_code"]
    ttl = response["expires_in"]
    interval = response.get("interval", 5)
    if (not re.fullmatch(r"[A-Z0-9]{4}-[A-Z0-9]{4}", code) or type(ttl) is not int or not 1 <= ttl <= 600
            or type(interval) is not int or not 5 <= interval <= 60):
        raise ValueError("Invalid monitoring device authorization response")
    device_code = _token_text(response["device_code"])
    # Bound the one-time operator-requested wait within the 15-minute scheduler interval.
    duration = min(ttl, 480)
    deadline = time.monotonic() + duration
    _pair_status(db, environment, "waiting", code=code, expires=time.time() + duration)
    while time.monotonic() + interval < deadline:
        time.sleep(interval)
        response = _oauth(TOKEN_ENDPOINT, {"client_id": client, "device_code": device_code,
                                           "grant_type": "urn:ietf:params:oauth:grant-type:device_code"})
        error = response.get("error")
        if error == "authorization_pending":
            continue
        if error == "slow_down":
            interval += 5
            continue
        if error:
            return None
        tokens = _tokens(response)
        _verify_project(tokens["access_token"], project)
        _store(db, config, {"attempt": attempt, "tokens": tokens})
        _pair_status(db, environment, "connected")
        return tokens["access_token"]
    return None


def access_token(db):
    """Runs only inside the enrolled worker. Returns (token, fixed reason)."""
    config = _config()
    if config is None:
        return None, "not_configured"
    client, _, _, project, environment, attempt = config
    try:
        state = _load(db, config)
    except InvalidTag:
        # A copied database or rotated worker key must not recover an old grant.
        state = {}
    tokens = state.get("tokens")
    if tokens:
        if tokens["expires_at"] <= time.time() + 120:
            response = _oauth(TOKEN_ENDPOINT, {"grant_type": "refresh_token", "client_id": client,
                                               "refresh_token": _token_text(tokens["refresh_token"])})
            if response.get("error") == "invalid_grant":
                _store(db, config, {"attempt": state.get("attempt")})
                _pair_status(db, environment, "required")
                return None, "authorization_required"
            if response.get("error"):
                raise ValueError("Monitoring OAuth refresh unavailable")
            tokens = _tokens(response, tokens["refresh_token"])
            # Persist a rotated refresh token before subsequent provider requests.
            _store(db, config, {**state, "tokens": tokens})
        token = _token_text(tokens["access_token"])
        try:
            _verify_project(token, project)
        except PermissionError:
            _store(db, config, {"attempt": state.get("attempt")})
            _pair_status(db, environment, "required")
            return None, "authorization_required"
        _pair_status(db, environment, "connected")
        return token, None
    # A new attempt must be explicitly configured on the private worker. It cannot
    # be requested by a user, by editing a snapshot, or by opening the admin UI.
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", attempt) or attempt == state.get("attempt"):
        _pair_status(db, environment, "required")
        return None, "authorization_required"
    _store(db, config, {"attempt": attempt})
    try:
        token = _enroll(db, config)
        if token:
            return token, None
    except Exception:
        # No raw provider responses, credential material, or pairing codes in logs.
        _pair_status(db, environment, "failed")
        return None, "authorization_required"
    _pair_status(db, environment, "failed")
    return None, "authorization_required"
