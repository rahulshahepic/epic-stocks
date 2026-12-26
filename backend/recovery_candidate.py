"""Open recovered keys and an encrypted field in an isolated candidate database.

This entry point is invoked by the host recovery worker in a disposable
application container. It does not start the app, initialize a new master
key, run recurring jobs, print user records, or access any live service.
"""
import os
import sys
import re
import json


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    migration = len(args) == 2 and args[0] == "--railway-migration"
    apply_ledger = migration or args == ["--apply-ledger"]
    if args and not apply_ledger:
        return 1
    if migration:
        from scaffold.railway_production import RESTORE_DATABASE_HOST, restore_database
        try:
            database = restore_database(args[1])
        except ValueError:
            return 1
        expected_url = f"postgresql://postgres@{RESTORE_DATABASE_HOST}:5432/{database}"
    else:
        expected_url = "postgresql://postgres@candidate:5432/postgres"
    if os.environ.get("DATABASE_URL") != expected_url:
        return 1
    key = sys.stdin.buffer.readline(66).rstrip(b"\n")
    if not re.fullmatch(rb"[0-9a-fA-F]{64}", key):
        return 1
    os.environ["KEY_ENCRYPTION_KEY"] = key.decode("ascii")
    try:
        from sqlalchemy import text
        if apply_ledger:
            from alembic import command
            from alembic.config import Config
            from services.tombstones import apply_tombstones
            from services.tombstone_protocol import MAX_BYTES, validate_document
            ledger = sys.stdin.buffer.read(MAX_BYTES + 1)
            if len(ledger) > MAX_BYTES:
                return 1
            entries = validate_document(json.loads(ledger))
            command.upgrade(Config("/app/alembic.ini"), "head")
        from database import SessionLocal
        from scaffold.crypto import initialize_master_key, decrypt_user_key, decrypt_value
        with SessionLocal() as db:
            if not db.execute(text("SELECT value FROM system_settings WHERE key = 'master_key'")).scalar():
                return 1
            initialize_master_key(db)
            if apply_ledger:
                apply_tombstones(db, entries=entries)
                db.execute(text("DELETE FROM oauth_auth_codes"))
                # Disaster recovery can revive previously revoked grants. A
                # planned move uses a final write-fenced copy to retain grants.
                if not migration:
                    db.execute(text("DELETE FROM oauth_grants"))
                db.commit()
            # Decrypt actual stored keys, and check any stored encrypted grant
            # fields without returning balances or identity information.
            keys = {}
            for user_id, wrapped in db.execute(text("SELECT id, encrypted_key FROM users WHERE encrypted_key IS NOT NULL")):
                decoded = decrypt_user_key(wrapped)
                if len(decoded) != 32:
                    return 1
                keys[user_id] = decoded
            for user_id, value in db.execute(text("SELECT user_id, shares FROM grants")):
                if isinstance(value, str) and value.startswith("$ENC$"):
                    if user_id not in keys:
                        return 1
                    decrypt_value(value, keys[user_id])
        return 0
    except Exception:
        return 1


if __name__ == "__main__":
    sys.exit(main())
