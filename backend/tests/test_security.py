"""Security tests: session cookie tampering, IDOR, file upload abuse, admin access control."""
import io
import sys
import os
import time
import json
import base64
import hmac
import hashlib

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from tests.conftest import register_user, seed_grant
import subprocess
import pytest


# ============================================================
# SESSION COOKIE TAMPERING
# ============================================================

def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def test_jwt_wrong_signature_rejected(client):
    register_user(client)
    session = client.cookies.get("session")
    parts = session.split(".")
    bad_sig = ("A" if parts[2][0] != "A" else "B") + parts[2][1:]
    bad_cookie = ".".join([parts[0], parts[1], bad_sig])
    resp = client.get("/api/me", cookies={"session": bad_cookie})
    assert resp.status_code == 401


def test_jwt_modified_payload_rejected(client):
    register_user(client)
    session = client.cookies.get("session")
    # Decode payload, change user id, re-encode with same header/sig (invalid sig)
    parts = session.split(".")
    padding = 4 - len(parts[1]) % 4
    payload = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * padding))
    payload["sub"] = "9999"
    new_payload = _b64url_encode(json.dumps(payload).encode())
    bad_cookie = f"{parts[0]}.{new_payload}.{parts[2]}"
    resp = client.get("/api/me", cookies={"session": bad_cookie})
    assert resp.status_code == 401


def test_jwt_expired_token_rejected(client):
    register_user(client)
    session = client.cookies.get("session")
    parts = session.split(".")
    # Replace payload with one that has an expired exp
    expired_payload = _b64url_encode(json.dumps({"sub": "1", "exp": int(time.time()) - 3600}).encode())
    bad_cookie = f"{parts[0]}.{expired_payload}.{parts[2]}"
    resp = client.get("/api/me", cookies={"session": bad_cookie})
    assert resp.status_code == 401


def test_jwt_malformed_token_rejected(client):
    for bad in ["not.a.token", "Bearer xyz", "", "x.y"]:
        resp = client.get("/api/me", cookies={"session": bad})
        assert resp.status_code == 401, f"expected 401 for cookie: {bad!r}"


def test_jwt_wrong_secret_rejected(client):
    register_user(client)
    # Craft a well-formed JWT but signed with the wrong secret
    header = _b64url_encode(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload_enc = _b64url_encode(json.dumps({"sub": "1", "exp": int(time.time()) + 3600}).encode())
    sig_input = f"{header}.{payload_enc}".encode()
    sig = _b64url_encode(hmac.new(b"wrong-secret", sig_input, hashlib.sha256).digest())
    bad_cookie = f"{header}.{payload_enc}.{sig}"
    resp = client.get("/api/me", cookies={"session": bad_cookie})
    assert resp.status_code == 401


# ============================================================
# IDOR — user A cannot access user B's data
# ============================================================

def _create_grant(client):
    resp = client.post("/api/grants", json={
        "year": 2020, "type": "Purchase", "shares": 100, "price": 5.0,
        "vest_start": "2020-01-01", "periods": 5, "exercise_date": "2025-01-01",
    })
    assert resp.status_code == 201
    return resp.json()["id"]


def _create_loan(client):
    seed_grant(client)
    resp = client.post("/api/loans", json={
        "grant_year": 2020, "grant_type": "Purchase", "loan_type": "Interest",
        "loan_year": 2020, "amount": 1000, "interest_rate": 0.05,
        "due_date": "2025-01-01",
    })
    assert resp.status_code == 201
    return resp.json()["id"]


def _create_price(client):
    resp = client.post("/api/prices", json={
        "effective_date": "2020-01-01", "price": 10.0,
    })
    assert resp.status_code == 201
    return resp.json()["id"]


def test_idor_grant_read(client, make_client):
    register_user(client, "a@example.com")
    grant_id = _create_grant(client)
    # User B tries to update user A's grant
    with make_client("b@example.com") as client_b:
        resp = client_b.put(f"/api/grants/{grant_id}", json={"shares": 999})
        assert resp.status_code == 404


def test_idor_grant_delete(client, make_client):
    register_user(client, "a@example.com")
    grant_id = _create_grant(client)
    with make_client("b@example.com") as client_b:
        resp = client_b.delete(f"/api/grants/{grant_id}")
        assert resp.status_code == 404
    # Grant still exists for A
    resp = client.get("/api/grants")
    assert any(g["id"] == grant_id for g in resp.json())


def test_idor_loan_update(client, make_client):
    register_user(client, "a@example.com")
    loan_id = _create_loan(client)
    with make_client("b@example.com") as client_b:
        resp = client_b.put(f"/api/loans/{loan_id}", json={"amount": 1})
        assert resp.status_code == 404


def test_idor_price_delete(client, make_client):
    register_user(client, "a@example.com")
    price_id = _create_price(client)
    with make_client("b@example.com") as client_b:
        resp = client_b.delete(f"/api/prices/{price_id}")
        assert resp.status_code == 404


def test_events_isolated_per_user(client, make_client):
    register_user(client, "a@example.com")
    _create_grant(client)
    _create_price(client)
    # User B sees no events (their data is empty)
    with make_client("b@example.com") as client_b:
        resp = client_b.get("/api/events")
        assert resp.status_code == 200
        assert resp.json() == []


# ============================================================
# FILE UPLOAD ABUSE
# ============================================================

def test_upload_rejects_oversized_file(client):
    """Over the path's whole-request ceiling: refused above the app entirely.

    BodyLimitMiddleware answers before the multipart parser runs, so nothing is
    spooled and no handler is entered — which is the point of the ceiling.
    """
    register_user(client)
    # XLSX magic bytes but 6 MB of content, on a path whose ceiling is 6 MB
    big_content = b"PK\x03\x04" + b"x" * (6 * 1024 * 1024)
    resp = client.post(
        "/api/import/excel",
        files={"file": ("big.xlsx", io.BytesIO(big_content), "application/octet-stream")},
    )
    assert resp.status_code == 413
    assert "large" in resp.json()["detail"].lower()


def test_upload_rejects_a_file_over_the_per_file_limit(client):
    """Under the request ceiling, over the handler's own 5 MB file limit."""
    register_user(client)
    big_content = b"PK\x03\x04" + b"x" * (5 * 1024 * 1024 + 1024)
    resp = client.post(
        "/api/import/excel",
        files={"file": ("big.xlsx", io.BytesIO(big_content), "application/octet-stream")},
    )
    assert resp.status_code == 400
    assert "large" in resp.json()["detail"].lower()


def test_upload_rejects_non_xlsx_magic(client):
    register_user(client)
    # Valid size but wrong magic bytes (e.g. a PNG header)
    fake_content = b"\x89PNG\r\n\x1a\n" + b"x" * 100
    resp = client.post(
        "/api/import/excel",
        files={"file": ("evil.xlsx", io.BytesIO(fake_content), "application/octet-stream")},
    )
    assert resp.status_code == 400
    assert "valid" in resp.json()["detail"].lower()


def test_upload_rejects_wrong_extension(client):
    register_user(client)
    resp = client.post(
        "/api/import/excel",
        files={"file": ("file.csv", io.BytesIO(b"PK\x03\x04"), "text/csv")},
    )
    assert resp.status_code == 400


# ============================================================
# ADMIN ACCESS CONTROL
# ============================================================

def test_admin_stats_requires_admin(client):
    register_user(client)
    resp = client.get("/api/admin/stats")
    assert resp.status_code == 403


def test_admin_users_requires_admin(client):
    register_user(client)
    resp = client.get("/api/admin/users")
    assert resp.status_code == 403


def test_admin_delete_user_requires_admin(client):
    register_user(client)
    resp = client.delete("/api/admin/users/1")
    assert resp.status_code == 403


def test_admin_blocked_requires_admin(client):
    register_user(client)
    resp = client.get("/api/admin/blocked")
    assert resp.status_code == 403


def test_admin_errors_requires_admin(client):
    register_user(client)
    resp = client.get("/api/admin/errors")
    assert resp.status_code == 403


def test_admin_endpoints_unauthenticated(client):
    for path in ["/api/admin/stats", "/api/admin/users", "/api/admin/blocked", "/api/admin/errors"]:
        resp = client.get(path)
        assert resp.status_code == 401, f"expected 401 for {path}"


# ============================================================
# AUTH ENDPOINT HARDENING (Issue #422)
# ============================================================

def test_redirect_uri_validation_allows_localhost():
    import scaffold.routers.auth_router as auth_mod
    # In E2E_TEST mode validation is skipped — test the helper directly
    # by temporarily clearing the flag.
    original = os.environ.pop("E2E_TEST", None)
    try:
        auth_mod._validate_redirect_uri("http://localhost:5173/auth/callback")
        auth_mod._validate_redirect_uri("http://127.0.0.1:3000/auth/callback")
    finally:
        if original is not None:
            os.environ["E2E_TEST"] = original


def test_redirect_uri_validation_rejects_external():
    import scaffold.routers.auth_router as auth_mod
    from fastapi import HTTPException
    original = os.environ.pop("E2E_TEST", None)
    try:
        with pytest.raises(HTTPException) as exc:
            auth_mod._validate_redirect_uri("https://evil.example.com/steal")
        assert exc.value.status_code == 400
    finally:
        if original is not None:
            os.environ["E2E_TEST"] = original


def test_redirect_uri_validation_with_domain(monkeypatch):
    import scaffold.routers.auth_router as auth_mod
    from fastapi import HTTPException
    monkeypatch.delenv("E2E_TEST", raising=False)
    monkeypatch.setenv("DOMAIN", "app.example.com")
    # Matching domain is allowed
    auth_mod._validate_redirect_uri("https://app.example.com/auth/callback")
    # Different domain is rejected
    with pytest.raises(HTTPException) as exc:
        auth_mod._validate_redirect_uri("https://other.example.com/auth/callback")
    assert exc.value.status_code == 400


def test_redirect_uri_suffix_attack_rejected(monkeypatch):
    """Prefix-match bug: https://yourdomain.com.evil.com must not be accepted."""
    import scaffold.routers.auth_router as auth_mod
    from fastapi import HTTPException
    monkeypatch.delenv("E2E_TEST", raising=False)
    monkeypatch.setenv("DOMAIN", "app.example.com")
    for evil in [
        "https://app.example.com.evil.com/callback",
        "https://app.example.com.evil.com",
        "https://app.example.com:evil.com/callback",
    ]:
        with pytest.raises(HTTPException) as exc:
            auth_mod._validate_redirect_uri(evil)
        assert exc.value.status_code == 400, f"wrong status for {evil!r}"


def test_test_login_blocked_when_domain_set(client, monkeypatch):
    """test-login must refuse when DOMAIN is set (accidental production enable guard)."""
    monkeypatch.setenv("DOMAIN", "prod.example.com")
    resp = client.post("/api/auth/test-login", json={"email": "x@example.com"})
    assert resp.status_code == 403


def test_test_login_blocked_when_app_env_production(client, monkeypatch):
    """test-login must refuse when APP_ENV=production."""
    monkeypatch.setenv("APP_ENV", "production")
    resp = client.post("/api/auth/test-login", json={"email": "x@example.com"})
    assert resp.status_code == 403


# ============================================================
# E2E_TEST must not be settable on a real deployment
# ============================================================

def _boot_with(env: dict) -> "subprocess.CompletedProcess":
    """Import scaffold.auth in a fresh interpreter with `env` applied.

    The guard runs at import time, so it cannot be exercised by reloading the
    module in a process that has already imported it under test settings.
    """
    import sys as _sys
    backend = os.path.join(os.path.dirname(__file__), "..")
    child_env = {k: v for k, v in os.environ.items() if k not in {"APP_ENV", "DOMAIN", "E2E_LOCAL_STAGING"}}
    child_env.update(env)
    return subprocess.run(
        [_sys.executable, "-c", "import scaffold.auth"],
        cwd=backend, env=child_env, capture_output=True, text=True,
    )


def test_e2e_test_with_domain_refuses_to_start():
    result = _boot_with({"E2E_TEST": "1", "DOMAIN": "stocks.example.com",
                         "APP_ENV": "staging", "E2E_LOCAL_STAGING": "1"})
    assert result.returncode != 0
    assert "E2E_TEST" in result.stderr


def test_e2e_test_with_app_env_production_refuses_to_start():
    result = _boot_with({"E2E_TEST": "1", "APP_ENV": "production",
                         "DOMAIN": ""})
    assert result.returncode != 0
    assert "E2E_TEST" in result.stderr


@pytest.mark.parametrize("env", [{}, {"APP_ENV": "staging"}, {"APP_ENV": "unexpected"}])
def test_e2e_test_requires_explicit_local_configuration(env):
    result = _boot_with({"E2E_TEST": "1", **env})
    assert result.returncode != 0
    assert "E2E_TEST=1 requires an explicit local test configuration" in result.stderr


@pytest.mark.parametrize("env", [
    {"APP_ENV": "test"},
    {"APP_ENV": "development"},
    {"APP_ENV": "staging", "E2E_LOCAL_STAGING": "1"},
])
def test_e2e_test_starts_with_explicit_local_configuration(env):
    result = _boot_with({"E2E_TEST": "1", **env})
    assert result.returncode == 0, result.stderr


def test_real_deployment_still_starts_with_a_strong_secret():
    result = _boot_with({
        "E2E_TEST": "", "DOMAIN": "stocks.example.com",
        "JWT_SECRET": "a" * 64,
    })
    assert result.returncode == 0, result.stderr


# ============================================================
# /api/config exposure
# ============================================================

def test_config_hides_sending_address_from_anonymous_callers(client, monkeypatch):
    """Only the admin page reads resend_from, and this endpoint takes no auth."""
    monkeypatch.setenv("RESEND_FROM", "noreply@stocks.example.com")
    resp = client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["resend_from"] == ""


def test_config_shows_sending_address_to_an_admin(client, monkeypatch):
    from unittest.mock import patch as upatch
    monkeypatch.setenv("RESEND_FROM", "noreply@stocks.example.com")
    with upatch.dict(os.environ, {"ADMIN_EMAIL": "boss@example.com"}):
        register_user(client, "boss@example.com")
        resp = client.get("/api/config")
    assert resp.json()["resend_from"] == "noreply@stocks.example.com"
