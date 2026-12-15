"""Tests for maintenance mode and encryption key rotation admin endpoints."""
import json
import os
import sys
from unittest.mock import patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from sqlalchemy import text
from tests.conftest import TEST_ENGINE, register_user

ADMIN_EMAIL = "admin@example.com"


def _admin_env():
    return patch.dict(os.environ, {"ADMIN_EMAIL": ADMIN_EMAIL})


def _register_admin(client):
    client.post("/api/auth/test-login", json={"email": ADMIN_EMAIL})


def _parse_sse(body: str) -> list[dict]:
    events = []
    for line in body.splitlines():
        if line.startswith("data: "):
            try:
                events.append(json.loads(line[6:]))
            except json.JSONDecodeError:
                pass
    return events


# ── DB state helpers ──────────────────────────────────────────────────────────

def _get_maintenance_state(db_session) -> bool:
    row = db_session.execute(
        text("SELECT value FROM system_settings WHERE key = 'maintenance_active'")
    ).scalar()
    return row == "true"


def _set_maintenance_state(db_session, active: bool):
    """Directly set maintenance state in DB and invalidate the module cache."""
    db_session.execute(
        text("UPDATE system_settings SET value = :v WHERE key = 'maintenance_active'"),
        {"v": "true" if active else "false"},
    )
    db_session.commit()
    import scaffold.maintenance as maint_mod
    maint_mod._cache = None


def _get_snapshot(db_session) -> dict | None:
    row = db_session.execute(
        text("SELECT value FROM system_settings WHERE key = 'rotation_snapshot'")
    ).scalar()
    if row is None:
        return None
    return {int(k): v for k, v in json.loads(row).items()}


def _write_snapshot(db_session, data: dict):
    value = json.dumps({str(k): v for k, v in data.items()})
    exists = db_session.execute(
        text("SELECT 1 FROM system_settings WHERE key = 'rotation_snapshot'")
    ).scalar()
    if exists:
        db_session.execute(
            text("UPDATE system_settings SET value = :v WHERE key = 'rotation_snapshot'"),
            {"v": value},
        )
    else:
        db_session.execute(
            text("INSERT INTO system_settings (key, value) VALUES ('rotation_snapshot', :v)"),
            {"v": value},
        )
    db_session.commit()


# ── Fixtures ──────────────────────────────────────────────────────────────────

@pytest.fixture(autouse=True)
def reset_maintenance_cache():
    """Ensure maintenance cache is clean before and after each test."""
    import scaffold.maintenance as maint_mod
    maint_mod._cache = None
    yield
    maint_mod._cache = None


# ============================================================
# Maintenance mode
# ============================================================

def test_maintenance_off_by_default(client, db_session):
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/maintenance")
    assert resp.status_code == 200
    assert resp.json() == {"active": False}
    assert not _get_maintenance_state(db_session)


def test_maintenance_enable_updates_db(client, db_session):
    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/maintenance", json={"active": True})
    assert resp.status_code == 200
    assert resp.json()["active"] is True
    assert _get_maintenance_state(db_session)


def test_maintenance_disable_updates_db(client, db_session):
    _set_maintenance_state(db_session, True)
    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/maintenance", json={"active": False})
    assert resp.status_code == 200
    assert resp.json()["active"] is False
    assert not _get_maintenance_state(db_session)


def test_maintenance_toggle_reflects_in_get(client, db_session):
    with _admin_env():
        _register_admin(client)
        client.post("/api/admin/maintenance", json={"active": True})
        assert client.get("/api/admin/maintenance").json()["active"] is True
        client.post("/api/admin/maintenance", json={"active": False})
        assert client.get("/api/admin/maintenance").json()["active"] is False


def test_maintenance_non_admin_forbidden(client):
    register_user(client, "user@example.com")
    assert client.get("/api/admin/maintenance").status_code == 403
    assert client.post("/api/admin/maintenance", json={"active": True}).status_code == 403


def test_status_not_in_maintenance(client, db_session):
    resp = client.get("/api/status")
    assert resp.status_code == 200
    assert resp.json()["maintenance"] is False


def test_status_in_maintenance(client, db_session):
    _set_maintenance_state(db_session, True)
    resp = client.get("/api/status")
    assert resp.status_code == 200
    assert resp.json()["maintenance"] is True


def test_middleware_blocks_financial_routes_during_maintenance(client, db_session):
    """Financial API routes return 503 with no-store cache headers when maintenance is active."""
    register_user(client, "blocked@example.com")
    _set_maintenance_state(db_session, True)
    for path in ["/api/grants", "/api/loans", "/api/prices", "/api/events", "/api/sales"]:
        resp = client.get(path)
        assert resp.status_code == 503, f"GET {path} should be blocked"
        assert "no-store" in resp.headers.get("cache-control", "")


def test_middleware_blocks_mutating_methods_during_maintenance(client, db_session):
    """POST/PUT/DELETE on financial routes are blocked — not just GET."""
    register_user(client, "mutate@example.com")
    _set_maintenance_state(db_session, True)
    assert client.post("/api/grants", json={}).status_code == 503
    assert client.delete("/api/grants/1").status_code == 503
    assert client.post("/api/sales", json={}).status_code == 503


def test_middleware_blocks_delete_me_during_maintenance(client, db_session):
    """DELETE /api/me (account deletion) is blocked — cascades into encrypted tables."""
    register_user(client, "selfdelete@example.com")
    _set_maintenance_state(db_session, True)
    assert client.delete("/api/me").status_code == 503
    # GET /api/me must still work (needed for nav/auth checks)
    assert client.get("/api/me").status_code == 200


def test_middleware_allows_auth_and_admin_during_maintenance(client, db_session):
    """Auth, admin, health, status, and config pass through during maintenance."""
    _set_maintenance_state(db_session, True)
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/status").status_code == 200
    assert client.get("/api/config").status_code == 200
    # /api/auth/* returns 422 (missing body) not 503 — proves it passes through
    assert client.post("/api/auth/google", json={}).status_code != 503


def test_delete_user_blocked_during_maintenance(client, db_session, make_client):
    _set_maintenance_state(db_session, True)
    with make_client("victim@example.com"):
        pass
    with _admin_env():
        _register_admin(client)
        users_resp = client.get("/api/admin/users")
        victim_id = next(u["id"] for u in users_resp.json()["users"] if u["email"] == "victim@example.com")
        resp = client.delete(f"/api/admin/users/{victim_id}")
    assert resp.status_code == 503
    # Maintenance state unchanged
    assert _get_maintenance_state(db_session)


# ============================================================
# Key rotation — happy path
# ============================================================

def test_rotate_key_non_admin_forbidden(client):
    register_user(client, "user@example.com")
    assert client.post("/api/admin/rotate-key").status_code == 403


def test_rotate_key_no_encryption_emits_error(client):
    """When encryption is disabled, rotation emits an error event immediately."""
    with _admin_env():
        _register_admin(client)
    import scaffold.crypto as crypto_mod
    orig_kek = crypto_mod._KEK
    crypto_mod._KEK = ""
    try:
        with _admin_env():
            resp = client.post("/api/admin/rotate-key")
        events = _parse_sse(resp.text)
        steps = [e["step"] for e in events]
        assert "error" in steps
        assert "done" not in steps
    finally:
        crypto_mod._KEK = orig_kek


def test_rotate_key_emits_done_event(client):
    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/rotate-key")
    assert resp.status_code == 200
    events = _parse_sse(resp.text)
    steps = [e["step"] for e in events]
    assert "done" in steps
    assert "error" not in steps
    assert "rollback" not in steps


def test_rotate_key_rewraps_all_user_keys(client):
    with _admin_env():
        _register_admin(client)

    with TEST_ENGINE.connect() as conn:
        before = {r[0]: r[1] for r in conn.execute(
            text("SELECT id, encrypted_key FROM users WHERE encrypted_key IS NOT NULL")
        ).fetchall()}

    with _admin_env():
        resp = client.post("/api/admin/rotate-key")
    assert any(e["step"] == "done" for e in _parse_sse(resp.text))

    with TEST_ENGINE.connect() as conn:
        after = {r[0]: r[1] for r in conn.execute(
            text("SELECT id, encrypted_key FROM users WHERE encrypted_key IS NOT NULL")
        ).fetchall()}

    assert set(before.keys()) == set(after.keys())
    for uid in before:
        assert before[uid] != after[uid], f"Key for user {uid} was not re-wrapped"


def test_rotate_key_clears_maintenance_mode(client, db_session):
    with _admin_env():
        _register_admin(client)
        client.post("/api/admin/rotate-key")
    assert not _get_maintenance_state(db_session)


def test_rotate_key_snapshot_written_and_cleaned_up(client, db_session):
    """Snapshot row is written before rotation and deleted on success."""
    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/rotate-key")
    assert any(e["step"] == "done" for e in _parse_sse(resp.text))
    assert _get_snapshot(db_session) is None


def test_rotate_key_updates_master_key_in_db(client, db_session):
    """After rotation the new master key is stored in system_settings."""
    import scaffold.crypto as crypto_mod
    old_master = crypto_mod.ENCRYPTION_MASTER_KEY

    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/rotate-key")
    assert any(e["step"] == "done" for e in _parse_sse(resp.text))

    # The in-memory ENCRYPTION_MASTER_KEY should have changed
    assert crypto_mod.ENCRYPTION_MASTER_KEY != old_master
    assert len(crypto_mod.ENCRYPTION_MASTER_KEY) > 0

    # The master_key_version should have incremented
    version = db_session.execute(
        text("SELECT value FROM system_settings WHERE key = 'master_key_version'")
    ).scalar()
    assert int(version) > 1


def test_rotate_key_new_key_decrypts_user_keys(client):
    """After rotation the new master key correctly decrypts all user keys in the DB."""
    import scaffold.crypto as crypto_mod

    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/rotate-key")
    assert any(e["step"] == "done" for e in _parse_sse(resp.text))

    new_master = crypto_mod.ENCRYPTION_MASTER_KEY
    from scaffold.rotate_master_key import decrypt_user_key as _unwrap

    with TEST_ENGINE.connect() as conn:
        rows = conn.execute(
            text("SELECT encrypted_key FROM users WHERE encrypted_key IS NOT NULL")
        ).fetchall()

    for (enc_key,) in rows:
        raw = _unwrap(enc_key, new_master)  # raises InvalidTag on wrong key
        assert len(raw) == 32


# ============================================================
# Key rotation — rollback on failure
# ============================================================

def test_rotate_key_rollback_on_decrypt_failure(client, db_session):
    """If decryption fails during re-wrap, original DB keys are restored."""
    with _admin_env():
        _register_admin(client)

    with TEST_ENGINE.connect() as conn:
        before = {r[0]: r[1] for r in conn.execute(
            text("SELECT id, encrypted_key FROM users WHERE encrypted_key IS NOT NULL")
        ).fetchall()}

    def boom(enc, master):
        raise Exception("Simulated decryption failure")

    with patch("scaffold.rotate_master_key.decrypt_user_key", boom):
        with _admin_env():
            resp = client.post("/api/admin/rotate-key")

    events = _parse_sse(resp.text)
    steps = [e["step"] for e in events]

    assert "error" in steps
    assert "rollback" in steps
    assert "done" not in steps

    # Maintenance and snapshot must be cleared even after failure
    assert not _get_maintenance_state(db_session)
    assert _get_snapshot(db_session) is None

    # DB keys must be unchanged
    with TEST_ENGINE.connect() as conn:
        after = {r[0]: r[1] for r in conn.execute(
            text("SELECT id, encrypted_key FROM users WHERE encrypted_key IS NOT NULL")
        ).fetchall()}
    assert before == after


# ============================================================
# Rotation status + restore
# ============================================================

def test_rotation_status_no_snapshot(client, db_session):
    """Status returns snapshot_exists=False when no snapshot row is present."""
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/rotation-status")
    assert resp.status_code == 200
    assert resp.json()["snapshot_exists"] is False
    assert resp.json()["maintenance_active"] is False


def test_rotation_status_with_snapshot(client, db_session):
    """Status returns snapshot_exists=True when a snapshot row is in system_settings."""
    _write_snapshot(db_session, {1: "dummykey"})
    with _admin_env():
        _register_admin(client)
        resp = client.get("/api/admin/rotation-status")
    assert resp.json()["snapshot_exists"] is True


def test_rotation_restore_no_snapshot_returns_404(client, db_session):
    with _admin_env():
        _register_admin(client)
        resp = client.post("/api/admin/rotation-restore")
    assert resp.status_code == 404


def test_rotation_restore_recovers_keys(client, db_session, make_client):
    """Restore endpoint writes snapshot keys back to DB and clears sentinel + snapshot."""
    with make_client("victim2@example.com"):
        pass

    with _admin_env():
        _register_admin(client)

    with TEST_ENGINE.connect() as conn:
        victim_row = conn.execute(
            text("SELECT id, encrypted_key FROM users WHERE email = 'victim2@example.com'")
        ).fetchone()
    assert victim_row is not None
    victim_id, victim_key = victim_row[0], victim_row[1]

    _write_snapshot(db_session, {victim_id: victim_key})
    _set_maintenance_state(db_session, True)

    # Corrupt only the victim's key to simulate partial rotation
    with TEST_ENGINE.connect() as conn:
        conn.execute(
            text("UPDATE users SET encrypted_key = :bad WHERE id = :id"),
            {"bad": victim_key[::-1], "id": victim_id},
        )
        conn.commit()

    with _admin_env():
        resp = client.post("/api/admin/rotation-restore")
    assert resp.status_code == 200
    assert resp.json()["restored"] == 1

    # Snapshot and maintenance must be gone
    assert _get_snapshot(db_session) is None
    assert not _get_maintenance_state(db_session)

    # Victim's key must be restored
    with TEST_ENGINE.connect() as conn:
        restored_key = conn.execute(
            text("SELECT encrypted_key FROM users WHERE id = :id"), {"id": victim_id}
        ).scalar()
    assert restored_key == victim_key


@pytest.mark.parametrize("fault", ["empty", "private", "commit"])
def test_rotation_failure_is_private_atomic_and_retryable(client, db_session, fault):
    from cryptography.exceptions import InvalidTag
    from sqlalchemy.orm import Session
    from scaffold import crypto, rotate_master_key

    def state():
        with TEST_ENGINE.connect() as conn:
            return (
                conn.execute(text("SELECT id, encrypted_key FROM users ORDER BY id")).all(),
                conn.execute(text("SELECT key, value FROM system_settings "
                                  "WHERE key IN ('master_key', 'master_key_version') ORDER BY key")).all(),
                crypto.ENCRYPTION_MASTER_KEY, crypto._master_key_version,
            )

    with _admin_env():
        _register_admin(client)
        before = state()
        assert before[0] and len(before[1]) == 2
        original = rotate_master_key.decrypt_user_key
        commit = Session.commit

        def verify(blob, master):
            if master != before[2]:
                if fault == "empty":
                    raise InvalidTag()
                raise RuntimeError("private-diagnostic")
            return original(blob, master)

        def fail_commit(session):
            if session.scalar(text("SELECT value FROM system_settings WHERE key='master_key_version'")) != str(before[3]):
                raise RuntimeError("private-diagnostic")
            commit(session)

        failure = (patch.object(Session, "commit", fail_commit) if fault == "commit"
                   else patch.object(rotate_master_key, "decrypt_user_key", verify))
        with failure, patch("scaffold.email_sender.email_configured", return_value=True), \
                patch("scaffold.email_sender.send_email") as mail:
            response = client.post("/api/admin/rotate-key")
        steps = [event["step"] for event in _parse_sse(response.text)]
        assert steps[-2:] == ["rollback", "error"] and "done" not in steps
        assert "private-diagnostic" not in response.text + str(mail.call_args_list)
        mail.assert_called_once()
        assert state() == before
        assert not _get_maintenance_state(db_session)
        assert _get_snapshot(db_session) is None
        retry = client.post("/api/admin/rotate-key")
        assert _parse_sse(retry.text)[-1]["step"] == "done"
        after = state()
        assert after[3] == before[3] + 1
        assert [original(row[1], after[2]) for row in after[0]] == [
            original(row[1], before[2]) for row in before[0]
        ]


def test_rotation_preserves_interrupted_snapshot(client, db_session):
    with _admin_env():
        _register_admin(client)
        _write_snapshot(db_session, {42: "previous"})
        result = client.post("/api/admin/rotate-key")
        assert [e["step"] for e in _parse_sse(result.text)] == ["error"]
        assert _get_snapshot(db_session) == {42: "previous"}


@pytest.mark.skipif(not os.getenv("TEST_POSTGRES_URL"), reason="CI supplies TEST_POSTGRES_URL")
def test_rotation_excludes_second_operator_until_transaction_ends(client):
    from fastapi import HTTPException
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from scaffold.routers import admin

    engine = create_engine(os.environ["TEST_POSTGRES_URL"])
    try:
        with Session(engine) as first, Session(engine) as second:
            assert admin._rotation_lock(first)
            assert [e["step"] for e in admin.key_rotation_events(second)] == ["error"]
            with pytest.raises(HTTPException) as caught:
                admin.rotation_restore(db=second)
            assert caught.value.status_code == 409
            first.rollback()
            assert admin._rotation_lock(second)
    finally:
        engine.dispose()


def test_interrupted_rotation_recovers_after_stream_close(client):
    from tests.conftest import TestSession
    from scaffold.routers.admin import key_rotation_events

    with _admin_env():
        _register_admin(client)
        with TestSession() as db:
            events = key_rotation_events(db)
            assert [next(events)["step"] for _ in range(4)] == [
                "snapshot", "maintenance", "rotating", "smoke",
            ]
            events.close()
        assert client.get("/api/admin/rotation-status").json() == {
            "snapshot_exists": True, "maintenance_active": True,
        }
        assert client.post("/api/admin/rotation-restore").json()["restored"] >= 1
        assert _parse_sse(client.post("/api/admin/rotate-key").text)[-1]["step"] == "done"


@pytest.mark.parametrize("missing", ["master_key", "master_key_version"])
def test_rotation_refuses_missing_key_metadata(client, db_session, missing):
    from scaffold import crypto

    with _admin_env():
        _register_admin(client)
        original = crypto.ENCRYPTION_MASTER_KEY
        keys = text("SELECT id, encrypted_key FROM users ORDER BY id")
        before = db_session.execute(keys).all()
        db_session.execute(text("DELETE FROM system_settings WHERE key=:k"), {"k": missing})
        db_session.commit()
        response = client.post("/api/admin/rotate-key")
        assert _parse_sse(response.text)[-1]["step"] == "error"
        assert db_session.execute(keys).all() == before
        assert crypto.ENCRYPTION_MASTER_KEY == original
        assert not _get_maintenance_state(db_session)
        assert _get_snapshot(db_session) is None


def test_rotation_includes_provisioning_during_snapshot_commit(client, db_session, monkeypatch):
    from scaffold import crypto
    from scaffold.models import User
    from scaffold.routers import admin
    from scaffold.routers.auth_router import _ensure_user_key
    from tests.conftest import TestSession

    original = admin._begin_rotation
    expected = {}

    def provision(db, snapshot):
        assert original(db, snapshot)
        # The recovery commit released the first transaction's locks.
        with TestSession() as other:
            other.add(User(email="new@example.invalid", google_id="new"))
            other.commit()
            legacy = other.query(User).filter_by(google_id="legacy").one()
            _ensure_user_key(legacy, other)
            for user in other.query(User).all():
                expected[user.id] = crypto.decrypt_user_key(user.encrypted_key)
        return True

    with _admin_env():
        _register_admin(client)
        db_session.add(User(email="legacy@example.invalid", google_id="legacy"))
        db_session.flush()
        db_session.execute(text("UPDATE users SET encrypted_key=NULL WHERE google_id='legacy'"))
        db_session.commit()
        monkeypatch.setattr(admin, "_begin_rotation", provision)
        assert _parse_sse(client.post("/api/admin/rotate-key").text)[-1]["step"] == "done"
        assert len(expected) == 3
        assert {u.id: crypto.decrypt_user_key(u.encrypted_key)
                for u in db_session.query(User).all()} == expected


@pytest.mark.skipif(not os.getenv("TEST_POSTGRES_URL"), reason="CI supplies TEST_POSTGRES_URL")
def test_postgres_key_writers_and_rotation_exclude_each_other(monkeypatch):
    from uuid import uuid4
    from sqlalchemy import create_engine
    from sqlalchemy.exc import OperationalError
    from sqlalchemy.orm import Session
    from database import Base
    from scaffold import crypto
    from scaffold.models import User
    from scaffold.routers.admin import key_rotation_events

    url = os.environ["TEST_POSTGRES_URL"]
    schema = "rotation_" + uuid4().hex
    raw = create_engine(url)
    with raw.begin() as conn:
        conn.execute(text(f"CREATE SCHEMA {schema}"))
    engine = create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as admin, Session(engine) as writer:
            crypto.initialize_master_key(admin)
            old = crypto.ENCRYPTION_MASTER_KEY
            writer.add(User(email="before@example.invalid", google_id="before"))
            writer.flush()
            before = crypto.decrypt_user_key(writer.query(User).one().encrypted_key)
            with pytest.raises(OperationalError) as blocked:
                admin.execute(text("SELECT value FROM system_settings "
                                   "WHERE key='master_key' FOR UPDATE NOWAIT"))
            assert blocked.value.orig.pgcode == "55P03"
            admin.rollback()
            writer.commit()

            events = key_rotation_events(admin)
            assert [next(events)["step"] for _ in range(3)] == [
                "snapshot", "maintenance", "rotating",
            ]
            writer.execute(text("SET LOCAL lock_timeout = '250ms'"))
            with pytest.raises(OperationalError) as blocked:
                crypto.provision_user_key(writer.connection())
            assert blocked.value.orig.pgcode == "55P03"
            writer.rollback()
            assert list(events)[-1]["step"] == "done"

            # A second replica still has the previous master cached.
            with monkeypatch.context() as stale:
                stale.setattr(crypto, "ENCRYPTION_MASTER_KEY", old)
                writer.add(User(email="after@example.invalid", google_id="after"))
                writer.commit()
            keys = {u.google_id: crypto.decrypt_user_key(u.encrypted_key)
                    for u in writer.query(User).all()}
            assert keys["before"] == before
            assert len(keys["after"]) == 32
    finally:
        engine.dispose()
        with raw.begin() as conn:
            conn.execute(text(f"DROP SCHEMA {schema} CASCADE"))
        raw.dispose()


def test_stale_legacy_login_cannot_replace_provisioned_key(client, db_session):
    from scaffold.models import User
    from scaffold.routers.auth_router import _ensure_user_key
    from tests.conftest import TestSession

    register_user(client, "legacy@example.invalid")
    db_session.execute(text("UPDATE users SET encrypted_key=NULL"))
    db_session.commit()
    stale = db_session.query(User).one()
    assert stale.encrypted_key is None
    with TestSession() as winner:
        user = winner.query(User).one()
        _ensure_user_key(user, winner)
        original = user.encrypted_key
    _ensure_user_key(stale, db_session)
    assert original and stale.encrypted_key == original
