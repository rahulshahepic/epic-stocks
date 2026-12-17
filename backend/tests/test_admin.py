import sys
import os
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from tests.conftest import register_user
from scaffold.models import SystemSettings

ADMIN_EMAIL = "admin@example.com"


def _admin_env():
    return patch.dict(os.environ, {"ADMIN_EMAIL": ADMIN_EMAIL})


def _register_admin(client):
    """Register a user whose email matches ADMIN_EMAIL via the test-login endpoint."""
    client.post("/api/auth/test-login", json={"email": ADMIN_EMAIL})


# ============================================================
# ADMIN AUTH SECURITY
# ============================================================

def test_admin_requires_admin_email(client):
    """Non-admin user gets 403 on admin endpoints."""
    with _admin_env():
        register_user(client, "regular@test.com")
        resp = client.get("/api/admin/stats")
        assert resp.status_code == 403
        assert "Admin access required" in resp.json()["detail"]


def test_admin_no_admin_configured(client):
    """When ADMIN_EMAIL is not set, no user gets admin flag."""
    with patch.dict(os.environ, {"ADMIN_EMAIL": ""}):
        register_user(client)
        resp = client.get("/api/admin/stats")
        assert resp.status_code == 403
        assert "Admin access required" in resp.json()["detail"]


def test_admin_requires_auth(client):
    """Admin endpoints require authentication."""
    resp = client.get("/api/admin/stats")
    assert resp.status_code == 401


def test_admin_access_case_insensitive(client):
    """Admin email check is case-insensitive."""
    with patch.dict(os.environ, {"ADMIN_EMAIL": "ADMIN@EXAMPLE.COM"}):
        _register_admin(client)
        resp = client.get("/api/admin/stats")
        assert resp.status_code == 200


def test_admin_multiple_emails(client, make_client):
    """ADMIN_EMAIL supports semicolon-delimited list."""
    with patch.dict(os.environ, {"ADMIN_EMAIL": "admin@example.com; other@admin.com"}):
        _register_admin(client)
        resp = client.get("/api/admin/stats")
        assert resp.status_code == 200

        # Second admin email also works
        with make_client("other@admin.com") as client2:
            resp = client2.get("/api/admin/stats")
            assert resp.status_code == 200


def test_admin_revoked_on_env_change(client, make_client):
    """Removing email from ADMIN_EMAIL revokes admin on next login."""
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/stats")
        assert resp.status_code == 200

    # Re-login with admin removed from env — should lose admin on next login
    with patch.dict(os.environ, {"ADMIN_EMAIL": ""}):
        with make_client(ADMIN_EMAIL) as client2:
            resp = client2.get("/api/admin/stats")
            assert resp.status_code == 403


# ============================================================
# ADMIN STATS
# ============================================================

def test_admin_stats(client, make_client):
    with _admin_env():
        _register_admin(client)
        # Create a regular user with some data
        with make_client("user@test.com") as client_user:
            client_user.post("/api/grants", json={
                "year": 2020, "type": "Purchase", "shares": 1000, "price": 2.0,
                "vest_start": "2021-01-01", "periods": 3, "exercise_date": "2020-12-31", "dp_shares": 0,
            })

        resp = client.get("/api/admin/stats")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total_users"] == 2
        assert data["total_grants"] == 1


def test_deployment_status_requires_admin(client):
    assert client.get("/api/admin/deployment-status").status_code == 401
    with _admin_env():
        register_user(client, "regular@test.com")
        assert client.get("/api/admin/deployment-status").status_code == 403


def test_deployment_status_shows_runner_and_job_health(client, db_session):
    with _admin_env():
        _register_admin(client)
        assert client.get("/api/admin/deployment-status").json()["state"] == "stale"

        now = datetime.now(timezone.utc)
        db_session.add_all([
            SystemSettings(key="scheduled:runner:last_started_at", value=now.isoformat()),
            SystemSettings(key="scheduled:runner:last_finished_at", value=now.isoformat()),
            SystemSettings(key="scheduled:runner:last_results", value=json.dumps({
                "maintenance": "completed", "notifications": "completed", "admin_digest": "completed",
            })),
            *[SystemSettings(key=f"scheduled:{name}:last_completed", value=now.date().isoformat())
              for name in ("maintenance", "notifications", "admin_digest")],
            SystemSettings(key="scheduled:maintenance:last_completed_at", value=now.isoformat()),
        ])
        db_session.commit()
        response = client.get("/api/admin/deployment-status")
        assert response.status_code == 200
        assert response.json()["state"] == "healthy"
        assert {job["name"] for job in response.json()["jobs"]} == {
            "maintenance", "notifications", "admin_digest",
        }
        jobs = {job["name"]: job for job in response.json()["jobs"]}
        assert jobs["maintenance"]["last_completed_at"] == now.isoformat()
        assert jobs["notifications"]["last_completed_at"] is None

        db_session.get(SystemSettings, "scheduled:runner:last_results").value = json.dumps({
            "notifications": "failed",
        })
        db_session.commit()
        assert client.get("/api/admin/deployment-status").json()["state"] == "failed"

        db_session.get(SystemSettings, "scheduled:runner:last_finished_at").value = (
            now - timedelta(hours=1)).isoformat()
        db_session.get(SystemSettings, "scheduled:runner:last_started_at").value = (
            now - timedelta(hours=1)).isoformat()
        db_session.commit()
        assert client.get("/api/admin/deployment-status").json()["state"] == "stale"


# ============================================================
# ADMIN USER LIST
# ============================================================

def test_admin_user_list(client, make_client):
    with _admin_env():
        _register_admin(client)
        with make_client("alice@test.com"):
            pass
        with make_client("bob@test.com"):
            pass

        resp = client.get("/api/admin/users")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 3  # admin + alice + bob
        emails = {u["email"] for u in data["users"]}
        assert "alice@test.com" in emails
        assert "bob@test.com" in emails


def test_admin_user_list_shows_counts(client, make_client):
    with _admin_env():
        _register_admin(client)
        with make_client("user@test.com") as client_user:
            client_user.post("/api/grants", json={
                "year": 2020, "type": "Purchase", "shares": 1000, "price": 2.0,
                "vest_start": "2021-01-01", "periods": 3, "exercise_date": "2020-12-31", "dp_shares": 0,
            })
            client_user.post("/api/prices", json={
                "effective_date": "2021-01-01", "price": 3.0,
            })

        resp = client.get("/api/admin/users")
        users = resp.json()["users"]
        user_entry = next(u for u in users if u["email"] == "user@test.com")
        assert user_entry["grant_count"] == 1
        assert user_entry["price_count"] == 1


def test_admin_user_list_no_financial_data(client):
    """User list should NOT expose financial data — only counts."""
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/users")
        users = resp.json()["users"]
        for u in users:
            assert "shares" not in u
            assert "price" not in u
            assert "amount" not in u


# ============================================================
# DELETE USER
# ============================================================

def test_admin_delete_user(client, make_client):
    with _admin_env():
        _register_admin(client)
        with make_client("delete-me@test.com"):
            pass
        # Get user id
        resp = client.get("/api/admin/users")
        user_entry = next(u for u in resp.json()["users"] if u["email"] == "delete-me@test.com")

        resp = client.delete(f"/api/admin/users/{user_entry['id']}")
        assert resp.status_code == 204

        # Verify user is gone
        resp = client.get("/api/admin/users")
        emails = {u["email"] for u in resp.json()["users"]}
        assert "delete-me@test.com" not in emails


def test_admin_cannot_delete_self(client):
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/me")
        admin_id = resp.json()["id"]

        resp = client.delete(f"/api/admin/users/{admin_id}")
        assert resp.status_code == 400
        assert "Cannot delete yourself" in resp.json()["detail"]


def test_admin_delete_cascades(client, make_client):
    """Deleting a user removes their grants, loans, prices too."""
    with _admin_env():
        _register_admin(client)
        with make_client("cascade@test.com") as client_user:
            client_user.post("/api/grants", json={
                "year": 2020, "type": "Purchase", "shares": 1000, "price": 2.0,
                "vest_start": "2021-01-01", "periods": 3, "exercise_date": "2020-12-31", "dp_shares": 0,
            })

        resp = client.get("/api/admin/users")
        user_entry = next(u for u in resp.json()["users"] if u["email"] == "cascade@test.com")
        client.delete(f"/api/admin/users/{user_entry['id']}")

        # Stats should show 0 grants now (only admin user left, with no data)
        resp = client.get("/api/admin/stats")
        assert resp.json()["total_grants"] == 0


def test_admin_cannot_delete_admin_user(client, make_client):
    """Admins cannot delete other admin users."""
    with patch.dict(os.environ, {"ADMIN_EMAIL": "admin@example.com;admin2@example.com"}):
        _register_admin(client)
        # Register second admin
        with make_client("admin2@example.com"):
            pass
        resp = client.get("/api/admin/users")
        admin2 = next(u for u in resp.json()["users"] if u["email"] == "admin2@example.com")

        resp = client.delete(f"/api/admin/users/{admin2['id']}")
        assert resp.status_code == 400
        assert "Cannot delete an admin" in resp.json()["detail"]


def test_admin_user_list_includes_is_admin(client, make_client):
    """User list includes is_admin flag."""
    with _admin_env():
        _register_admin(client)
        with make_client("regular@test.com"):
            pass

        resp = client.get("/api/admin/users")
        users = resp.json()["users"]
        admin_entry = next(u for u in users if u["email"] == ADMIN_EMAIL)
        assert admin_entry["is_admin"] is True
        regular = next(u for u in users if u["email"] == "regular@test.com")
        assert regular["is_admin"] is False
        # is_content_admin surfaced too
        assert admin_entry["is_content_admin"] is False
        assert regular["is_content_admin"] is False


def test_admin_promote_and_demote_content_admin(client, make_client):
    with _admin_env():
        _register_admin(client)
        with make_client("editor@test.com"):
            pass

        resp = client.get("/api/admin/users")
        editor = next(u for u in resp.json()["users"] if u["email"] == "editor@test.com")
        assert editor["is_content_admin"] is False

        r = client.post(f"/api/admin/users/{editor['id']}/content-admin")
        assert r.status_code == 204

        resp = client.get("/api/admin/users")
        editor = next(u for u in resp.json()["users"] if u["email"] == "editor@test.com")
        assert editor["is_content_admin"] is True

        r = client.delete(f"/api/admin/users/{editor['id']}/content-admin")
        assert r.status_code == 204

        resp = client.get("/api/admin/users")
        editor = next(u for u in resp.json()["users"] if u["email"] == "editor@test.com")
        assert editor["is_content_admin"] is False


def test_non_admin_cannot_promote_content_admin(client, make_client):
    with _admin_env():
        register_user(client, "regular@test.com")
        r = client.post("/api/admin/users/999/content-admin")
        assert r.status_code == 403


def test_admin_user_search(client, make_client):
    """User list supports search by email."""
    with _admin_env():
        _register_admin(client)
        with make_client("alice@test.com"):
            pass
        with make_client("bob@test.com"):
            pass

        resp = client.get("/api/admin/users?q=alice")
        data = resp.json()
        assert data["total"] == 1
        assert data["users"][0]["email"] == "alice@test.com"


def test_admin_user_pagination(client, make_client):
    """User list supports limit and offset."""
    with _admin_env():
        _register_admin(client)
        for i in range(5):
            with make_client(f"user{i}@test.com"):
                pass

        resp = client.get("/api/admin/users?limit=2&offset=0")
        data = resp.json()
        assert data["total"] == 6  # admin + 5 users
        assert len(data["users"]) == 2

        resp = client.get("/api/admin/users?limit=2&offset=4")
        data = resp.json()
        assert len(data["users"]) == 2  # last 2


def test_admin_user_sorted_by_last_login(client, make_client):
    """User list is sorted by last_login descending."""
    with _admin_env():
        _register_admin(client)
        with make_client("old@test.com"):
            pass
        with make_client("new@test.com"):
            pass

        # All users logged in during registration; admin was first, so new@test.com is most recent
        resp = client.get("/api/admin/users?limit=100")
        users = resp.json()["users"]
        # First user should have the most recent last_login
        logins = [u["last_login"] for u in users if u["last_login"]]
        assert logins == sorted(logins, reverse=True)


# ============================================================
# BLOCK / UNBLOCK EMAIL
# ============================================================

def test_block_email(client):
    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/blocked", json={
            "email": "bad@evil.com", "reason": "Spam account",
        })
        assert resp.status_code == 201
        assert resp.json()["email"] == "bad@evil.com"


def test_blocked_email_prevents_login(client):
    with _admin_env():
        _register_admin(client)
        client.post("/api/admin/blocked", json={
            "email": "blocked@test.com", "reason": "Testing",
        })

        # Attempt login with blocked email
        resp = client.post("/api/auth/test-login", json={"email": "blocked@test.com"})
        assert resp.status_code == 403
        assert "blocked" in resp.json()["detail"].lower()


def test_list_blocked(client):
    with _admin_env():
        _register_admin(client)
        client.post("/api/admin/blocked", json={"email": "a@test.com"})
        client.post("/api/admin/blocked", json={"email": "b@test.com"})

        resp = client.get("/api/admin/blocked")
        assert resp.status_code == 200
        assert len(resp.json()) == 2


def test_unblock_email(client):
    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/blocked", json={"email": "unblock@test.com"})
        block_id = resp.json()["id"]

        resp = client.delete(f"/api/admin/blocked/{block_id}")
        assert resp.status_code == 204

        # Should be able to login now
        resp = client.post("/api/auth/test-login", json={"email": "unblock@test.com"})
        assert resp.status_code == 200


def test_block_duplicate_email(client):
    with _admin_env():
        _register_admin(client)
        client.post("/api/admin/blocked", json={"email": "dup@test.com"})
        resp = client.post("/api/admin/blocked", json={"email": "dup@test.com"})
        assert resp.status_code == 409


def test_block_normalizes_email(client):
    with _admin_env():
        _register_admin(client)
        client.post("/api/admin/blocked", json={"email": "UPPER@TEST.COM"})

        resp = client.post("/api/auth/test-login", json={"email": "upper@test.com"})
        assert resp.status_code == 403


# ============================================================
# /api/me ENDPOINT
# ============================================================

def test_me_non_admin(client):
    with _admin_env():
        register_user(client, "regular@test.com")
        resp = client.get("/api/me")
        assert resp.status_code == 200
        data = resp.json()
        assert data["email"] == "regular@test.com"
        assert data["is_admin"] is False


def test_me_admin(client):
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/me")
        assert resp.status_code == 200
        assert resp.json()["is_admin"] is True


# ============================================================
# LAST LOGIN
# ============================================================

def test_last_login_set_on_login(client, make_client):
    with _admin_env():
        _register_admin(client)
        with make_client("user@test.com"):
            pass

        resp = client.get("/api/admin/users")
        for u in resp.json()["users"]:
            assert u["last_login"] is not None


# ============================================================
# TEST-LOGIN ADMIN FLAG (unit-level, route registered at import time)
# ============================================================

def test_test_login_sets_admin_flag(client, db_session):
    """test-login should set is_admin and last_login just like google login."""
    from scaffold.auth import get_admin_emails
    from scaffold.models import User
    from scaffold.crypto import encryption_enabled, generate_user_key, encrypt_user_key
    from datetime import datetime, timezone

    with _admin_env():
        # Simulate what the test-login endpoint does
        email = ADMIN_EMAIL
        enc_key = encrypt_user_key(generate_user_key()) if encryption_enabled() else None
        user = User(email=email, provider_name="test", google_id=f"test-{email}", name="Admin", encrypted_key=enc_key)
        db_session.add(user)
        db_session.commit()
        db_session.refresh(user)

        user.is_admin = user.email.lower() in get_admin_emails()
        user.last_login = datetime.now(timezone.utc)
        db_session.commit()

        assert user.is_admin
        assert user.last_login is not None

        client.post("/api/auth/test-login", json={"email": email})
        resp = client.get("/api/me")
        assert resp.status_code == 200
        assert resp.json()["is_admin"] is True


def test_test_login_non_admin_flag(client, db_session):
    """test-login should NOT set is_admin for non-admin emails."""
    from scaffold.auth import get_admin_emails
    from scaffold.models import User
    from scaffold.crypto import encryption_enabled, generate_user_key, encrypt_user_key
    from datetime import datetime, timezone

    with _admin_env():
        email = "nobody@test.com"
        enc_key = encrypt_user_key(generate_user_key()) if encryption_enabled() else None
        user = User(email=email, provider_name="test", google_id=f"test-{email}", name="Nobody", encrypted_key=enc_key)
        db_session.add(user)
        db_session.commit()
        db_session.refresh(user)

        user.is_admin = user.email.lower() in get_admin_emails()
        user.last_login = datetime.now(timezone.utc)
        db_session.commit()

        assert not user.is_admin

        client.post("/api/auth/test-login", json={"email": email})
        resp = client.get("/api/me")
        assert resp.status_code == 200
        assert resp.json()["is_admin"] is False


# ============================================================
# TEST NOTIFY
# ============================================================

def test_admin_test_notify_push(client, db_session, make_client):
    """Admin can send a test push notification to a user."""
    from unittest.mock import patch as upatch
    from scaffold.models import PushSubscription

    with _admin_env():
        _register_admin(client)
        with make_client("target@test.com") as client_target:
            target_id = client_target.get("/api/me").json()["id"]

        sub = PushSubscription(
            user_id=target_id,
            endpoint="https://example.com/push/1",
            p256dh="key",
            auth="auth",
        )
        db_session.add(sub)
        db_session.commit()

        from scaffold.notifications import PushResult

        with upatch("scaffold.notifications.send_push", return_value=PushResult.SENT) as mock_push:
            resp = client.post(
                "/api/admin/test-notify",
                json={"user_id": target_id, "title": "Hello", "body": "World"},
            )
        assert resp.status_code == 200
        data = resp.json()
        assert data["push_sent"] == 1
        assert data["push_failed"] == 0
        assert data["email_sent"] is False
        mock_push.assert_called_once()


def test_admin_test_notify_expired_sub_deleted(client, db_session, make_client):
    """A subscription the push service reports GONE is deleted."""
    from unittest.mock import patch as upatch
    from scaffold.models import PushSubscription
    from scaffold.notifications import PushResult

    with _admin_env():
        _register_admin(client)
        with make_client("expired@test.com") as client_target:
            target_id = client_target.get("/api/me").json()["id"]

        sub = PushSubscription(
            user_id=target_id,
            endpoint="https://example.com/push/expired",
            p256dh="key",
            auth="auth",
        )
        db_session.add(sub)
        db_session.commit()

        with upatch("scaffold.notifications.send_push", return_value=PushResult.GONE):
            resp = client.post(
                "/api/admin/test-notify",
                json={"user_id": target_id, "title": "Hi", "body": "Test"},
            )
        assert resp.status_code == 200
        data = resp.json()
        assert data["push_sent"] == 0
        assert data["push_failed"] == 1

        # Subscription should be deleted
        remaining = db_session.query(PushSubscription).filter(
            PushSubscription.user_id == target_id
        ).count()
        assert remaining == 0


def test_admin_test_notify_transient_failure_keeps_sub(client, db_session, make_client):
    """A push that merely failed is counted, never unsubscribed.

    PushResult is a str Enum, so every member is truthy and the old `if ok:`
    could not tell SENT from FAILED. Deleting on anything but GONE means one
    timeout, or a missing VAPID key, silently unregisters a live device.
    """
    from unittest.mock import patch as upatch
    from scaffold.models import PushSubscription
    from scaffold.notifications import PushResult

    with _admin_env():
        _register_admin(client)
        with make_client("flaky@test.com") as client_target:
            target_id = client_target.get("/api/me").json()["id"]

        db_session.add(PushSubscription(
            user_id=target_id,
            endpoint="https://example.com/push/flaky",
            p256dh="key",
            auth="auth",
        ))
        db_session.commit()

        with upatch("scaffold.notifications.send_push", return_value=PushResult.FAILED):
            resp = client.post(
                "/api/admin/test-notify",
                json={"user_id": target_id, "title": "Hi", "body": "Test"},
            )
        assert resp.status_code == 200
        data = resp.json()
        assert data["push_sent"] == 0
        assert data["push_failed"] == 1

        remaining = db_session.query(PushSubscription).filter(
            PushSubscription.user_id == target_id
        ).count()
        assert remaining == 1, "a transient failure must not unsubscribe the device"


def test_admin_test_notify_user_not_found(client):
    """Returns 404 for unknown user_id."""
    with _admin_env():
        _register_admin(client)
        resp = client.post(
            "/api/admin/test-notify",
            json={"user_id": 999999, "title": "Hi", "body": "Test"},
        )
        assert resp.status_code == 404


def test_admin_test_notify_non_admin_forbidden(client):
    """Non-admin cannot use test-notify endpoint."""
    with _admin_env():
        register_user(client, "notadmin@test.com")
        resp = client.post(
            "/api/admin/test-notify",
            json={"user_id": 1, "title": "Hi", "body": "Test"},
        )
        assert resp.status_code == 403


def test_admin_test_notify_no_subscriptions(client, make_client):
    """User with no push subscriptions returns push_sent=0, no error."""
    with _admin_env():
        _register_admin(client)
        with make_client("nosub@test.com") as client_target:
            target_id = client_target.get("/api/me").json()["id"]

        resp = client.post(
            "/api/admin/test-notify",
            json={"user_id": target_id, "title": "Hi", "body": "Test"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["push_sent"] == 0
        assert data["push_failed"] == 0
        assert data["email_sent"] is False


def test_admin_test_notify_rate_limited(client, make_client, db_session):
    """test-notify enforces two independent rate limits:
    - Per-target: max 2 sends to the same user per hour.
    - Per-admin:  max 5 sends total per hour.
    Both are DB-backed so the limits are shared across replicas.
    """
    from sqlalchemy import text
    # Clear any existing rate limit state from previous test runs
    for k in ("test_notify_counts", "test_notify_target_counts"):
        db_session.execute(text(f"DELETE FROM system_settings WHERE key = '{k}'"))
    db_session.commit()

    with _admin_env():
        _register_admin(client)
        with make_client("ratelimit@test.com") as client_target:
            target_id = client_target.get("/api/me").json()["id"]
        with make_client("ratelimit2@test.com") as client_target2:
            target2_id = client_target2.get("/api/me").json()["id"]

        # Per-target limit: first 2 calls to the same user succeed
        for i in range(2):
            resp = client.post(
                "/api/admin/test-notify",
                json={"user_id": target_id, "title": "Hi", "body": "Test"},
            )
            assert resp.status_code == 200, f"Per-target call {i+1} failed unexpectedly"

        # 3rd call to the same user is blocked by per-target limit
        resp = client.post(
            "/api/admin/test-notify",
            json={"user_id": target_id, "title": "Hi", "body": "Test"},
        )
        assert resp.status_code == 429
        assert "Rate limit" in resp.json()["detail"]

        # Calls to a different target still work (per-admin budget not yet exhausted)
        resp = client.post(
            "/api/admin/test-notify",
            json={"user_id": target2_id, "title": "Hi", "body": "Test"},
        )
        assert resp.status_code == 200

    # Clean up
    for k in ("test_notify_counts", "test_notify_target_counts"):
        db_session.execute(text(f"DELETE FROM system_settings WHERE key = '{k}'"))
    db_session.commit()


# ============================================================
# Client IP diagnostics
# ============================================================

def test_admin_client_ip_reports_a_misconfigured_proxy_chain(client, monkeypatch):
    """Behind Cloudflare at one hop, the app resolves the edge, not the caller.

    That failure is silent everywhere else, so the endpoint has to name it.
    """
    monkeypatch.delenv("CLIENT_IP_HEADER", raising=False)
    monkeypatch.setenv("TRUSTED_PROXY_HOPS", "1")
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/client-ip", headers={
            "X-Forwarded-For": "203.0.113.50, 172.71.10.5",
            "CF-Connecting-IP": "203.0.113.50",
        })
    assert resp.status_code == 200
    data = resp.json()
    assert data["resolved_ip"] == "172.71.10.5"
    assert data["looks_correct"] is False
    assert "CF-Connecting-IP" in data["note"]


def test_admin_client_ip_reports_a_correct_chain(client, monkeypatch):
    monkeypatch.setenv("CLIENT_IP_HEADER", "CF-Connecting-IP")
    monkeypatch.setenv("TRUSTED_PROXY_HOPS", "2")
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/client-ip", headers={
            "X-Forwarded-For": "203.0.113.50, 172.71.10.5",
            "CF-Connecting-IP": "203.0.113.50",
        })
    data = resp.json()
    assert data["resolved_ip"] == "203.0.113.50"
    assert data["source"] == "header:CF-Connecting-IP"
    assert data["looks_correct"] is True


def test_admin_client_ip_echoes_only_address_headers(client, monkeypatch):
    """It reflects request headers back, so it must not reflect the session."""
    monkeypatch.setenv("TRUSTED_PROXY_HOPS", "1")
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/client-ip", headers={
            "X-Forwarded-For": "203.0.113.50, 172.71.10.5",
            "X-Secret-Header": "should-not-appear",
        })
    body = resp.text
    assert "should-not-appear" not in body
    assert "cookie" not in {k.lower() for k in resp.json()["observed_headers"]}


def test_admin_client_ip_requires_admin(client):
    register_user(client, "notadmin@example.com")
    assert client.get("/api/admin/client-ip").status_code == 403


def test_edge_summary_is_admin_only_and_matches_connector_source(client, monkeypatch):
    from services import diagnostic_sources as sources
    sources._cache.clear()
    with _admin_env():
        register_user(client, "regular@test.com")
        assert client.get("/api/admin/edge-summary").status_code == 403
        _register_admin(client)
        for key in ("DIAGNOSTICS_CF_ZONE_ID", "DIAGNOSTICS_CF_API_TOKEN"):
            monkeypatch.delenv(key, raising=False)
        body = client.get("/api/admin/edge-summary").json()
        assert body["state"] == "unavailable" and body["reason"] == "not_configured" and body["records"] == []

        monkeypatch.setenv("DIAGNOSTICS_CF_ZONE_ID", "c" * 32)
        monkeypatch.setenv("DIAGNOSTICS_CF_API_TOKEN", "private-token")
        monkeypatch.setenv("DOMAIN", "staging.epic-stocks.com")
        rows = [{"count": 12, "dimensions": {"action": "block"}}, {"count": 3, "dimensions": {"action": "managed_challenge"}}]
        monkeypatch.setattr(sources, "_json", lambda *a, **k: {"data": {"viewer": {"zones": [{"firewallEventsAdaptiveGroups": rows}]}}})
        resp = client.get("/api/admin/edge-summary")
        assert resp.status_code == 200
        body = resp.json()
        assert body["state"] == "available" and body["reason"] is None
        assert body["records"] == [{"action": "block", "count": 12}, {"action": "managed_challenge", "count": 3}]
        assert body["window_start_utc"] and body["window_end_utc"]
        assert "private" not in resp.text
    sources._cache.clear()


# ============================================================
# PACKAGE 11: DEPLOYMENT RUNNING/PENDING, MAINTENANCE DELETE,
# ERROR RESOLVE, TIPS REPORT, ONBOARDING ACTION
# ============================================================

class _FrozenDateTime(datetime):
    FROZEN = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)

    @classmethod
    def now(cls, tz=None):
        return cls.FROZEN if tz is None else cls.FROZEN.astimezone(tz)


def test_deployment_status_running_and_pending(client, db_session, monkeypatch):
    """The two deployment states the health tests never produced:
    a check in flight reads running; a fresh check with a job past
    due and not completed today reads pending."""
    import scaffold.routers.admin as admin_module
    monkeypatch.setattr(admin_module, "datetime", _FrozenDateTime)
    now = _FrozenDateTime.FROZEN
    with _admin_env():
        _register_admin(client)

        def seed(started, finished, results, completed_day):
            db_session.query(SystemSettings).delete()
            db_session.add_all([
                SystemSettings(key="scheduled:runner:last_started_at", value=started.isoformat()),
                SystemSettings(key="scheduled:runner:last_finished_at", value=finished.isoformat()),
                SystemSettings(key="scheduled:runner:last_results", value=json.dumps(results)),
                *[SystemSettings(key=f"scheduled:{name}:last_completed", value=completed_day)
                  for name in ("maintenance", "notifications", "admin_digest")],
            ])
            db_session.commit()

        done = {"maintenance": "completed", "notifications": "completed", "admin_digest": "completed"}
        # Started five minutes ago, last finish ten minutes ago: a
        # check is in flight.
        seed(now - timedelta(minutes=5), now - timedelta(minutes=10), done, now.date().isoformat())
        assert client.get("/api/admin/deployment-status").json()["state"] == "running"

        # Fresh check, every job completed yesterday, and the frozen
        # clock (12:00 UTC) is past every due time (03:00/07:00).
        seed(now - timedelta(minutes=30), now - timedelta(minutes=1), done,
             (now - timedelta(days=1)).date().isoformat())
        body = client.get("/api/admin/deployment-status").json()
        assert body["state"] == "pending"
        assert all(job["last_completed_day"] != now.date().isoformat() for job in body["jobs"])


def test_delete_user_blocked_during_maintenance(client, db_session):
    """User deletion refuses with 503 while maintenance is active,
    and the same delete succeeds once maintenance lifts."""
    from scaffold.maintenance import set_maintenance
    from scaffold.models import User
    with _admin_env():
        register_user(client, "victim-maint@test.com")
        victim_id = db_session.query(User).filter_by(email="victim-maint@test.com").one().id
        _register_admin(client)

        set_maintenance(db_session, True)
        try:
            response = client.delete(f"/api/admin/users/{victim_id}")
            assert response.status_code == 503
            assert db_session.query(User).filter_by(id=victim_id).count() == 1
        finally:
            set_maintenance(db_session, False)

        assert client.delete(f"/api/admin/users/{victim_id}").status_code == 204
        assert db_session.query(User).filter_by(id=victim_id).count() == 0


def test_error_resolve_and_reopen_roundtrip(client, db_session):
    """PATCH one error resolved with a note, read the triage fields
    back on the list, then reopen it and read those cleared."""
    from scaffold.models import ErrorLog
    with _admin_env():
        _register_admin(client)
        row = ErrorLog(method="GET", path="/api/boom", error_type="RuntimeError",
                       error_message="kaboom", traceback="tb", user_id=None)
        db_session.add(row)
        db_session.commit()

        assert client.patch(f"/api/admin/errors/{row.id}",
                            json={"resolved": True, "note": "fixed in staging"}).status_code == 204
        listed = client.get("/api/admin/errors").json()
        entry = next(e for e in listed if e["id"] == row.id)
        assert entry["resolved_at"] is not None
        assert entry["resolved_by"] == ADMIN_EMAIL
        assert entry["resolved_note"] == "fixed in staging"
        # The row and its traceback survive triage.
        assert entry["traceback"] == "tb"

        assert client.patch(f"/api/admin/errors/{row.id}",
                            json={"resolved": False, "note": None}).status_code == 204
        entry = next(e for e in client.get("/api/admin/errors").json() if e["id"] == row.id)
        assert entry["resolved_at"] is None
        assert entry["resolved_note"] is None


def test_tips_report_empty_is_zeros(client):
    with _admin_env():
        _register_admin(client)
        body = client.get("/api/admin/tips-report").json()
        assert body == {"unique_users_accepted": 0, "total_estimated_savings": 0.0, "by_type": []}


def test_tips_report_aggregates_unique_users_and_savings(client, db_session):
    """Per-type counts dedupe users, savings are summed and rounded,
    and the headline totals span types."""
    from scaffold.models import TipAcceptance, User
    with _admin_env():
        register_user(client, "tips-a@test.com")
        register_user(client, "tips-b@test.com")
        _register_admin(client)
        ids = {u.email: u.id for u in db_session.query(User).filter(
            User.email.in_(["tips-a@test.com", "tips-b@test.com"]))}
        db_session.add_all([
            TipAcceptance(user_id=ids["tips-a@test.com"], tip_type="refinance", savings_estimate=100.10),
            TipAcceptance(user_id=ids["tips-b@test.com"], tip_type="refinance", savings_estimate=25.20),
            TipAcceptance(user_id=ids["tips-a@test.com"], tip_type="extra_payment", savings_estimate=50.0),
        ])
        db_session.commit()

        body = client.get("/api/admin/tips-report").json()
        assert body["unique_users_accepted"] == 2
        assert body["total_estimated_savings"] == 175.30
        by_type = {row["type"]: row for row in body["by_type"]}
        assert by_type["refinance"] == {"type": "refinance", "unique_users": 2, "total_savings": 125.30}
        assert by_type["extra_payment"] == {"type": "extra_payment", "unique_users": 1, "total_savings": 50.0}


def test_onboarding_action_http_requires_known_action_and_confirm(client):
    """The browser onboarding-action endpoint rejects unknown actions
    and unconfirmed calls with 422, and applies a confirmed pause."""
    with _admin_env():
        _register_admin(client)
        assert client.post("/api/admin/onboarding-action",
                           json={"action": "explode", "confirm": True}).status_code == 422
        assert client.post("/api/admin/onboarding-action",
                           json={"action": "pause", "confirm": False}).status_code == 422
        assert client.post("/api/admin/onboarding-action",
                           json={"action": "pause"}).status_code == 422
        response = client.post("/api/admin/onboarding-action",
                               json={"action": "pause", "confirm": True})
        assert response.status_code == 200
        assert "result" in response.json()
        assert client.post("/api/admin/onboarding-action",
                           json={"action": "resume", "confirm": True}).status_code == 200
