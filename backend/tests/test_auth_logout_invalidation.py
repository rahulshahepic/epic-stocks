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
import time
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


# ── descendants and legacy tokens ────────────────────────────────────


def test_a_refreshed_descendant_dies_with_its_lineage(client):
    register_user(client, email="descendant@test.com")
    original = client.cookies["session"]
    # Second-resolution claims: sleep so the descendant is a
    # genuinely different token, not a byte-identical re-issue.
    time.sleep(1.1)
    resp = client.post("/api/auth/refresh")
    assert resp.status_code == 200
    descendant = resp.cookies["session"]
    assert descendant != original
    assert _decode_payload(descendant)["sid"] == _decode_payload(original)["sid"]

    assert client.post("/api/auth/logout", cookies={"session": original}).status_code == 200
    # The descendant, minted before the sign-out, is refused too.
    assert client.get("/api/me", cookies={"session": descendant}).status_code == 401
    assert client.post("/api/auth/refresh", cookies={"session": descendant}).status_code == 401


def _legacy_token(user_id: int, siat: int) -> str:
    """A session token as minted before the sid claim existed."""
    from scaffold.auth import sign_jwt
    return sign_jwt({
        "sub": str(user_id),
        "exp": int(time.time()) + 3600,
        "sv": 0,
        "siat": siat,
        "typ": "session",
    })


def test_legacy_tokens_share_one_derived_lineage(client, db_session):
    register_user(client, email="legacy@test.com")
    user = db_session.query(User).filter_by(email="legacy@test.com").first()
    legacy = _legacy_token(user.id, int(time.time()) - 600)
    assert "sid" not in _decode_payload(legacy)
    assert client.get("/api/me", cookies={"session": legacy}).status_code == 200

    # Two independent refreshes of the same legacy cookie derive the
    # SAME lineage, and the descendants carry it as their sid.
    first = client.post("/api/auth/refresh", cookies={"session": legacy})
    second = client.post("/api/auth/refresh", cookies={"session": legacy})
    assert first.status_code == second.status_code == 200
    sid_first = _decode_payload(first.cookies["session"])["sid"]
    sid_second = _decode_payload(second.cookies["session"])["sid"]
    assert sid_first == sid_second and sid_first.startswith("lg-")

    # Signing out with the legacy cookie kills the whole lineage,
    # descendants included.
    assert client.post("/api/auth/logout", cookies={"session": legacy}).status_code == 200
    assert client.get("/api/me", cookies={"session": legacy}).status_code == 401
    assert client.get("/api/me", cookies={"session": first.cookies["session"]}).status_code == 401
    assert client.get("/api/me", cookies={"session": second.cookies["session"]}).status_code == 401


# ── failure is not masked ────────────────────────────────────────────


def test_a_failed_invalidation_fails_the_sign_out(client, db_session, monkeypatch):
    register_user(client, email="fault@test.com")
    token = client.cookies["session"]

    import scaffold.auth as auth_module

    def boom(*args, **kwargs):
        raise RuntimeError("database is having a day")

    monkeypatch.setattr(auth_module, "invalidate_session_lineage", boom)
    resp = client.post("/api/auth/logout", cookies={"session": token})
    assert resp.status_code == 500
    # Nothing was cleared and nothing was recorded: the session the
    # user still holds is still valid, and a retry can complete.
    set_cookie = "; ".join(resp.headers.get_list("set-cookie"))
    assert "session=" not in set_cookie
    assert db_session.query(InvalidatedSession).count() == 0
    monkeypatch.undo()
    assert client.get("/api/me", cookies={"session": token}).status_code == 200
    assert client.post("/api/auth/logout", cookies={"session": token}).status_code == 200
    assert client.get("/api/me", cookies={"session": token}).status_code == 401


def test_duplicate_sign_outs_both_succeed(client):
    register_user(client, email="twice@test.com")
    token = client.cookies["session"]
    assert client.post("/api/auth/logout", cookies={"session": token}).status_code == 200
    assert client.post("/api/auth/logout", cookies={"session": token}).status_code == 200


# ── the table is bounded by expiry ───────────────────────────────────


def test_prune_removes_only_expired_rows(client, db_session):
    from scaffold.auth import prune_invalidated_sessions
    register_user(client, email="prune@test.com")
    user = db_session.query(User).filter_by(email="prune@test.com").first()
    now = datetime.now(timezone.utc)
    db_session.add_all([
        InvalidatedSession(user_id=user.id, sid="expired-one", expires_at=now - timedelta(seconds=1)),
        InvalidatedSession(user_id=user.id, sid="live-one", expires_at=now + timedelta(days=30)),
    ])
    db_session.commit()
    assert prune_invalidated_sessions(db_session) == 1
    remaining = db_session.query(InvalidatedSession).all()
    assert [row.sid for row in remaining] == ["live-one"]
    # And the live one's session is still refused (a token carrying
    # that sid is what the row exists for).


# ── concurrency, dead accounts, boundaries ───────────────────────────


def test_concurrent_duplicate_sign_outs_are_idempotent(client, db_session):
    import threading
    from starlette.testclient import TestClient
    import main as main_module
    register_user(client, email="race@test.com")
    user = db_session.query(User).filter_by(email="race@test.com").first()
    session_cookie = client.cookies["session"]

    barrier = threading.Barrier(2)
    results: list[int] = []

    def sign_out():
        with TestClient(main_module.app) as other:
            barrier.wait(timeout=10)
            results.append(other.post(
                "/api/auth/logout", cookies={"session": session_cookie},
            ).status_code)

    threads = [threading.Thread(target=sign_out) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert sorted(results) == [200, 200]
    rows = db_session.query(InvalidatedSession).filter_by(user_id=user.id).all()
    assert len(rows) == 1
    assert client.get("/api/me", cookies={"session": session_cookie}).status_code == 401


def test_sign_out_for_a_deleted_account_is_complete_not_a_failure(client, db_session):
    from scaffold.user_deletion import delete_user
    register_user(client, email="gone@test.com")
    user = db_session.query(User).filter_by(email="gone@test.com").first()
    session_cookie = client.cookies["session"]
    delete_user(db_session, user.id)
    db_session.commit()
    # Drop this session's cached copy so the logout handler's
    # existence check reads the database, as a fresh production
    # request (with its own session) would.
    db_session.expunge_all()
    # The signed token's account no longer exists: there is nothing
    # to invalidate, and the sign-out completes (and clears) instead
    # of reporting an outage.
    resp = client.post("/api/auth/logout", cookies={"session": session_cookie})
    assert resp.status_code == 200
    assert db_session.query(InvalidatedSession).count() == 0


def test_refresh_never_moves_the_absolute_deadline(client, db_session):
    register_user(client, email="deadline@test.com")
    user = db_session.query(User).filter_by(email="deadline@test.com").first()
    # A session issued just inside the 90-day ceiling: refresh may
    # extend the cookie, but the descendant must carry the same
    # siat (and lineage), so the ceiling still ends it on time.
    siat = int(time.time()) - (90 * 24 * 3600 - 600)
    near = _legacy_token(user.id, siat)
    resp = client.post("/api/auth/refresh", cookies={"session": near})
    assert resp.status_code == 200
    descendant = _decode_payload(resp.cookies["session"])
    assert descendant["siat"] == siat
    assert descendant["sid"].startswith("lg-")
    # And a token already past the ceiling is refused outright.
    past = _legacy_token(user.id, int(time.time()) - (90 * 24 * 3600 + 60))
    assert client.post("/api/auth/refresh", cookies={"session": past}).status_code == 401


def test_prune_keeps_live_rows_refusing_across_users(client, db_session):
    from scaffold.auth import prune_invalidated_sessions, sign_jwt
    register_user(client, email="keep-a@test.com")
    user_a = db_session.query(User).filter_by(email="keep-a@test.com").first()
    # Second account through a fresh client on the same app.
    from tests.conftest import register_user as _register
    from starlette.testclient import TestClient
    import main as main_module
    with TestClient(main_module.app) as other:
        _register(other, email="keep-b@test.com")
    user_b = db_session.query(User).filter_by(email="keep-b@test.com").first()
    now = datetime.now(timezone.utc)
    db_session.add_all([
        InvalidatedSession(user_id=user_a.id, sid="a-expired", expires_at=now - timedelta(seconds=1)),
        InvalidatedSession(user_id=user_a.id, sid="a-live", expires_at=now + timedelta(days=30)),
        InvalidatedSession(user_id=user_b.id, sid="b-expired", expires_at=now - timedelta(seconds=1)),
        InvalidatedSession(user_id=user_b.id, sid="b-live", expires_at=now + timedelta(days=30)),
    ])
    db_session.commit()
    assert prune_invalidated_sessions(db_session) == 2
    remaining = {(r.user_id, r.sid) for r in db_session.query(InvalidatedSession).all()}
    assert remaining == {(user_a.id, "a-live"), (user_b.id, "b-live")}
    # The live rows still refuse their sessions.
    for user, sid in ((user_a, "a-live"), (user_b, "b-live")):
        forged = sign_jwt({
            "sub": str(user.id), "exp": int(time.time()) + 3600, "sv": 0,
            "siat": int(time.time()) - 60, "typ": "session", "sid": sid,
        })
        assert client.get("/api/me", cookies={"session": forged}).status_code == 401
