"""Exercise the deploy migration against both generations of wrapped key."""
import base64
import hashlib
import os
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import create_engine, text

from scaffold import crypto


def _legacy():
    return AESGCM(hashlib.sha256(crypto._KEK.encode()).digest())


def _old_blob(raw, binding=None):
    nonce = os.urandom(12)
    return base64.b64encode(nonce + _legacy().encrypt(nonce, raw, binding)).decode()


def _old_read(blob, binding=None):
    data = base64.b64decode(blob, validate=True)
    return _legacy().decrypt(data[:12], data[12:], binding)


def test_salted_wrapping_preserves_binding_and_rejects_unknown_versions():
    key = os.urandom(32)
    a, b = [crypto.wrap_support_key(key, b"report") for _ in range(2)]
    assert a.startswith("v2:") and b.startswith("v2:")
    assert base64.b64decode(a[3:])[:16] != base64.b64decode(b[3:])[:16]
    for blob in (a, _old_blob(key, b"report")):
        assert crypto.unwrap_support_key(blob, b"report") == key
        with pytest.raises(InvalidTag):
            crypto.unwrap_support_key(blob, b"other")
    with pytest.raises(ValueError):
        crypto.unwrap_support_key("v3:" + a[3:], b"report")


def test_mixed_migration_rollback_retry_and_downgrade(monkeypatch):
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    migration = ScriptDirectory.from_config(config).get_revision("b896c71ae204").module
    engine = create_engine("sqlite://")
    master = os.urandom(32).hex()
    original = _old_blob(master.encode())
    binding = b"epic-stocks:report:v1:7:key:0"
    key = os.urandom(32)
    current = crypto.wrap_support_key(key, binding)
    fetch = text("SELECT value FROM system_settings WHERE key='master_key'")
    report = text("SELECT wrapped_key FROM sensitive_reports")
    with engine.begin() as db:
        db.execute(text("CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT)"))
        db.execute(text("CREATE TABLE sensitive_reports (report_id INTEGER PRIMARY KEY, wrapped_key TEXT)"))
        db.execute(text("INSERT INTO system_settings VALUES ('master_key', :v)"), {"v": original})
        db.execute(text("INSERT INTO sensitive_reports VALUES (7, :v)"), {"v": _old_blob(key, b"wrong")})
    with pytest.raises(InvalidTag), engine.begin() as db:
        monkeypatch.setattr(migration.op, "get_bind", lambda: db)
        migration.upgrade()
    with engine.begin() as db:
        assert db.scalar(fetch) == original
        assert crypto._decrypt_with_kek(original) == master
        db.execute(text("UPDATE sensitive_reports SET wrapped_key=:v"), {"v": current})
        migration.upgrade()
        updated = db.scalar(fetch)
        assert updated.startswith("v2:") and crypto._decrypt_with_kek(updated) == master
        migration.upgrade()
        assert db.scalar(fetch) == updated and db.scalar(report) == current
        migration.downgrade()
        assert _old_read(db.scalar(fetch)) == master.encode()
        assert _old_read(db.scalar(report), binding) == key
        migration.upgrade()
        assert crypto.unwrap_support_key(db.scalar(report), binding) == key
        with monkeypatch.context() as patch:
            patch.setattr(crypto, "_KEK", "")
            with pytest.raises(RuntimeError, match="KEY_ENCRYPTION_KEY"):
                migration.upgrade()
