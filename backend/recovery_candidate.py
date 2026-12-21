"""Open recovered keys and an encrypted field in an isolated candidate database.

This entry point is invoked by the host recovery worker in a disposable
application container. It does not start the app, initialize a new master
key, run recurring jobs, print user records, or access any live service.
"""
import os
import sys
import re


def main():
    key = sys.stdin.buffer.read(65)
    if not re.fullmatch(rb"[0-9a-fA-F]{64}", key):
        return 1
    # Fixed isolated hostname, never accept a caller-provided database target.
    if os.environ.get("DATABASE_URL") != "postgresql://postgres@candidate:5432/postgres":
        return 1
    os.environ["KEY_ENCRYPTION_KEY"] = key.decode("ascii")
    try:
        from sqlalchemy import text
        from database import SessionLocal
        from scaffold.crypto import initialize_master_key, decrypt_user_key, decrypt_value
        with SessionLocal() as db:
            if not db.execute(text("SELECT value FROM system_settings WHERE key = 'master_key'")).scalar():
                return 1
            initialize_master_key(db)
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
