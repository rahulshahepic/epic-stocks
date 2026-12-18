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

import pytest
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


# ── independent-transaction concurrency (isolated engine) ────────────


@pytest.fixture(params=["sqlite", "postgresql"])
def isolated_auth_db(request, tmp_path):
    """An engine of our own, following test_mcp_test_account_concurrency:
    file-backed SQLite locally, the CI PostgreSQL service when
    TEST_POSTGRES_URL is set. Each thread gets its own session and
    transaction — nothing like the shared client fixture."""
    import os
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from database import Base
    if request.param == "postgresql":
        url = os.getenv("TEST_POSTGRES_URL")
        if not url:
            pytest.skip("TEST_POSTGRES_URL is supplied by the PostgreSQL CI service")
        engine = create_engine(url)
    else:
        engine = create_engine(
            f"sqlite:///{tmp_path}/auth.db", connect_args={"check_same_thread": False},
        )

        @event.listens_for(engine, "connect")
        def _fk_on(dbapi_conn, _record):
            dbapi_conn.execute("PRAGMA foreign_keys=ON")

    # The full schema: provisioning a user initializes the master
    # key in system_settings, so a two-table schema cannot seed one
    # (the PostgreSQL CI run proved it). Same shape as
    # test_mcp_test_account_concurrency's fixture.
    from scaffold.crypto import initialize_master_key
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    with factory() as db:
        initialize_master_key(db)
        owner = User(email="isolated@test.com", name="Isolated", provider_name="test", google_id="isolated-owner")
        db.add(owner)
        db.commit()
        owner_id = owner.id
    yield factory, owner_id
    Base.metadata.drop_all(engine)
    engine.dispose()


def test_concurrent_duplicate_invalidation_commits_once_per_lineage(isolated_auth_db):
    import threading
    from scaffold.auth import invalidate_session_lineage
    factory, owner_id = isolated_auth_db
    barrier = threading.Barrier(2)
    errors: list[Exception] = []
    sooner = datetime.now(timezone.utc) + timedelta(days=30)
    later = datetime.now(timezone.utc) + timedelta(days=60)

    def record(expiry):
        try:
            with factory() as db:
                barrier.wait(timeout=10)
                invalidate_session_lineage(db, owner_id, "race-sid", expiry)
        except Exception as exc:  # collected, asserted below
            errors.append(exc)

    threads = [threading.Thread(target=record, args=(e,)) for e in (sooner, later)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert all(not t.is_alive() for t in threads), "both writers completed"
    assert errors == []
    with factory() as db:
        rows = db.query(InvalidatedSession).filter_by(user_id=owner_id).all()
    assert len(rows) == 1
    # The row keeps the later expiry: a replayed older sign-out
    # cannot shorten an invalidation.
    from scaffold.auth import _aware
    assert abs((_aware(rows[0].expires_at) - later).total_seconds()) < 2


def test_erasing_the_account_erases_its_invalidations(isolated_auth_db):
    from scaffold.auth import invalidate_session_lineage
    factory, owner_id = isolated_auth_db
    with factory() as db:
        invalidate_session_lineage(
            db, owner_id, "doomed-sid", datetime.now(timezone.utc) + timedelta(days=30),
        )
    with factory() as db:
        # A Core delete, so the database's own FK cascade does the
        # work rather than the ORM's relationship cascade.
        from sqlalchemy import delete
        db.execute(delete(User).where(User.id == owner_id))
        db.commit()
    with factory() as db:
        assert db.query(InvalidatedSession).count() == 0


def test_a_token_predating_both_claims_joins_at_its_first_refresh(client, db_session):
    """The documented compatibility boundary (see the getting-started
    guide): a token with neither sid nor siat predates the lineage
    mechanism entirely. Its sign-out is the historical cookie clear
    and records nothing; its first refresh mints a lineage, and from
    then on the family is protected like any other."""
    from scaffold.auth import sign_jwt
    register_user(client, email="ancient@test.com")
    user = db_session.query(User).filter_by(email="ancient@test.com").first()
    ancient = sign_jwt({
        "sub": str(user.id), "exp": int(time.time()) + 3600,
        "sv": 0, "typ": "session",
    })
    resp = client.post("/api/auth/logout", cookies={"session": ancient})
    assert resp.status_code == 200
    assert db_session.query(InvalidatedSession).count() == 0
    # First refresh: the descendant carries a lineage.
    resp = client.post("/api/auth/refresh", cookies={"session": ancient})
    assert resp.status_code == 200
    descendant = resp.cookies["session"]
    # No siat means nothing to derive from, so the descendant mints
    # a fresh modern lineage of its own.
    assert _decode_payload(descendant)["sid"]
    # And the family is protected from there.
    assert client.post("/api/auth/logout", cookies={"session": descendant}).status_code == 200
    assert db_session.query(InvalidatedSession).count() == 1
    assert client.get("/api/me", cookies={"session": descendant}).status_code == 401


# ── concurrent HTTP against a live server (real transactions) ───────

_LIVE_SECRET = "live-server-test-secret-value-0123456789abcdef"


def _live_token(user_id: int) -> str:
    header = base64.urlsafe_b64encode(json.dumps(
        {"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode()).rstrip(b"=").decode()
    now = int(time.time())
    payload = base64.urlsafe_b64encode(json.dumps({
        "sub": str(user_id), "exp": now + 3600, "sv": 0, "siat": now - 60,
        "typ": "session", "sid": "live-race-sid",
    }, separators=(",", ":")).encode()).rstrip(b"=").decode()
    import hashlib
    import hmac as hmac_mod
    sig = base64.urlsafe_b64encode(hmac_mod.new(
        _LIVE_SECRET.encode(), f"{header}.{payload}".encode(), hashlib.sha256,
    ).digest()).rstrip(b"=").decode()
    return f"{header}.{payload}.{sig}"


@pytest.fixture(params=["sqlite", "postgresql"])
def live_server(request, tmp_path):
    """The real app under uvicorn against an isolated database, so
    concurrent HTTP requests run in genuinely independent
    transactions (the shared client fixture cannot). PostgreSQL
    comes from TEST_POSTGRES_URL in CI and skips locally.

    Provisioning mirrors production: PostgreSQL is migrated with
    Alembic (which is also what the app's own startup runs there),
    SQLite uses create_all, and the owner is seeded by a subprocess
    running with the server's exact environment, so the master-key
    record is wrapped with the same key-encryption key the server
    will unwrap it with."""
    import os
    import socket
    import subprocess
    import sys
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker
    from database import Base
    if request.param == "postgresql":
        url = os.getenv("TEST_POSTGRES_URL")
        if not url:
            pytest.skip("TEST_POSTGRES_URL is supplied by the PostgreSQL CI service")
    else:
        url = f"sqlite:///{tmp_path}/live.db"
    import secrets as secrets_mod
    backend_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    env = {
        **os.environ,
        "DATABASE_URL": url,
        "E2E_TEST": "1",
        "APP_ENV": "test",
        "JWT_SECRET": _LIVE_SECRET,
        "KEY_ENCRYPTION_KEY": secrets_mod.token_hex(32),
        "ADMIN_EMAIL": "admin@e2e.test",
        "OIDC_PROVIDERS": "[]",
        "PYTHONPATH": backend_dir,
    }
    env.pop("DOMAIN", None)
    engine = create_engine(url)
    try:
        if request.param == "postgresql":
            subprocess.run(
                [sys.executable, "-m", "alembic", "upgrade", "head"],
                cwd=backend_dir, env=env, check=True,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        else:
            Base.metadata.drop_all(engine)
            Base.metadata.create_all(engine)
        seed = subprocess.run(
            [sys.executable, "-c", (
                "from database import SessionLocal\n"
                "from scaffold.crypto import initialize_master_key\n"
                "from scaffold.models import User\n"
                "db = SessionLocal()\n"
                "initialize_master_key(db)\n"
                "owner = User(email='live@test.com', name='Live',"
                " provider_name='test', google_id='live-owner')\n"
                "db.add(owner)\n"
                "db.commit()\n"
                "print(owner.id)\n"
            )],
            cwd=backend_dir, env=env, check=True, capture_output=True, text=True,
        )
    except Exception:
        Base.metadata.drop_all(engine)
        if request.param == "postgresql":
            with engine.begin() as conn:
                conn.execute(text("DROP TABLE IF EXISTS alembic_version"))
        engine.dispose()
        raise
    owner_id = int(seed.stdout.strip().splitlines()[-1])
    factory = sessionmaker(bind=engine)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "main:app", "--app-dir", backend_dir,
         "--host", "127.0.0.1", "--port", str(port)],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    base = f"http://127.0.0.1:{port}"
    try:
        import httpx
        deadline = time.time() + 60
        while True:
            try:
                if httpx.get(f"{base}/api/me", timeout=2, trust_env=False).status_code in (401, 403):
                    break
            except Exception:
                pass
            if time.time() > deadline:
                raise RuntimeError("live test server did not come up")
            time.sleep(0.25)
        yield base, factory, owner_id
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
        Base.metadata.drop_all(engine)
        if request.param == "postgresql":
            with engine.begin() as conn:
                conn.execute(text("DROP TABLE IF EXISTS alembic_version"))
        engine.dispose()


def test_concurrent_duplicate_sign_outs_over_http_commit_once(live_server):
    import threading
    import httpx
    base, factory, owner_id = live_server
    token = _live_token(owner_id)
    barrier = threading.Barrier(2)
    results: list[int] = []
    errors: list[Exception] = []

    def sign_out():
        try:
            with httpx.Client(base_url=base, timeout=15, trust_env=False) as http:
                barrier.wait(timeout=15)
                results.append(http.post(
                    "/api/auth/logout", cookies={"session": token}).status_code)
        except Exception as exc:  # collected, asserted below
            errors.append(exc)

    threads = [threading.Thread(target=sign_out) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    assert all(not t.is_alive() for t in threads), "both sign-outs completed"
    assert errors == []
    assert sorted(results) == [200, 200]
    with factory() as db:
        rows = db.query(InvalidatedSession).filter_by(user_id=owner_id).all()
    assert len(rows) == 1
    assert rows[0].sid == "live-race-sid"
    with httpx.Client(base_url=base, timeout=15, trust_env=False) as http:
        assert http.get("/api/me", cookies={"session": token}).status_code == 401


def test_nightly_cleanup_reports_the_invalidated_count(client, db_session):
    """The monitoring half of the approved retention policy: the
    nightly cleanup's result (which the maintenance job logs) counts
    the invalidation records it removed, and live records stay."""
    from scaffold.oauth.cleanup import prune
    register_user(client, email="monitored@test.com")
    user = db_session.query(User).filter_by(email="monitored@test.com").first()
    past = datetime.now(timezone.utc) - timedelta(days=1)
    future = datetime.now(timezone.utc) + timedelta(days=30)
    db_session.add_all([
        InvalidatedSession(user_id=user.id, sid="gone", expires_at=past),
        InvalidatedSession(user_id=user.id, sid="stays", expires_at=future),
    ])
    db_session.commit()
    result = prune(db_session)
    assert result["invalidated_sessions"] == 1
    rows = db_session.query(InvalidatedSession).filter_by(user_id=user.id).all()
    assert [r.sid for r in rows] == ["stays"]
