"""Local sign-out invalidates the session lineage server-side.

Clearing the cookie is not authoritative on its own: a refresh in
flight in another tab of the same browser can rewrite the shared
cookie after the clear, and a tab opened mid-sign-out can start a
new refresh against the still-present cookie. POST /api/auth/logout
therefore records the presented session's lineage (user + sid);
any later presentation of that lineage is refused until its
absolute expiry. Other sessions of the same user keep working.
"""
import sys
import os
import json
import base64
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from tests.conftest import register_user
from scaffold.models import InvalidatedSession, User


def _decode_payload(token: str) -> dict:
    parts = token.split(".")
    pad = 4 - len(parts[1]) % 4
    return json.loads(base64.urlsafe_b64decode(parts[1] + "=" * pad))


def test_local_logout_kills_the_presented_session_lineage(client):
    register_user(client, email="local@test.com")
    token = client.cookies["session"]
    assert _decode_payload(token)["sid"]

    resp = client.post("/api/auth/logout")
    assert resp.status_code == 200

    # The same token, re-presented (as a rewritten cookie would be),
    # is now refused — and so is a refresh against it.
    assert client.get("/api/me", cookies={"session": token}).status_code == 401
    assert client.post("/api/auth/refresh", cookies={"session": token}).status_code == 401

    # The refusal is the session-rejected path: the response clears
    # both cookies so the browser cannot bounce back in.
    rejected = client.get("/api/me", cookies={"session": token})
    set_cookie = "; ".join(rejected.headers.get_list("set-cookie"))
    assert "session=" in set_cookie and "auth_hint=" in set_cookie


def test_local_logout_leaves_other_sessions_of_the_same_user_alone(client, make_client):
    register_user(client, email="two@test.com")
    # The second session is a genuinely different lineage (its own
    # sid), like a session on another device.
    with make_client("two@test.com") as other:
        assert client.get("/api/me").status_code == 200
        assert other.get("/api/me").status_code == 200
        assert client.post("/api/auth/logout").status_code == 200
        assert client.get("/api/me").status_code == 401
        # The other session (another device, another sid) is intact.
        assert other.get("/api/me").status_code == 200
        assert other.post("/api/auth/refresh").status_code == 200


def test_logout_without_a_session_clears_and_records_nothing(client, db_session):
    resp = client.post("/api/auth/logout")
    assert resp.status_code == 200
    assert db_session.query(InvalidatedSession).count() == 0


def test_logout_with_a_garbage_cookie_records_nothing(client, db_session):
    resp = client.post("/api/auth/logout", cookies={"session": "not-a-token"})
    assert resp.status_code == 200
    assert db_session.query(InvalidatedSession).count() == 0


def test_an_expired_invalidation_row_no_longer_refuses(client, db_session):
    register_user(client, email="stale@test.com")
    user = db_session.query(User).filter_by(email="stale@test.com").first()
    token = client.cookies["session"]
    sid = _decode_payload(token)["sid"]
    db_session.add(InvalidatedSession(
        user_id=user.id, sid=sid,
        expires_at=datetime.now(timezone.utc) - timedelta(seconds=1),
    ))
    db_session.commit()
    assert client.get("/api/me").status_code == 200


def test_invalidation_lives_until_the_sessions_absolute_expiry(client, db_session):
    register_user(client, email="expiry@test.com")
    user = db_session.query(User).filter_by(email="expiry@test.com").first()
    payload = _decode_payload(client.cookies["session"])
    siat, sid = payload["siat"], payload["sid"]
    assert client.post("/api/auth/logout").status_code == 200
    row = db_session.get(InvalidatedSession, (user.id, sid))
    assert row is not None
    expected = datetime.fromtimestamp(siat + 90 * 24 * 3600, tz=timezone.utc)
    actual = row.expires_at if row.expires_at.tzinfo else row.expires_at.replace(tzinfo=timezone.utc)
    assert actual == expected
