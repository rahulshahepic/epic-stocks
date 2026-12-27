"""One-use, authenticated final-copy import; never restore over an existing database."""
import hashlib
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import backup_database as backup
from railway_backup_archive import storage
from railway_restore_mailbox import Mailbox
from railway_staging_rehearsal import FINGERPRINT_SQL, MAX_DUMP_BYTES
from recovery_ledger import Ledger
from services.backup_protocol import destination_id, run_timestamp
from services.recovery_protocol import Refusal
from services.tombstone_protocol import validate_document
from scaffold.railway_production import PROJECT_ID, ENVIRONMENT_ID, RESTORE_SERVICE_ID

PREFIX = "railway-final-move/v1/production/"
DB_HOST = "postgres.railway.internal"
FIELDS = ("FINAL_MOVE_ID", "FINAL_MOVE_AGE_IDENTITY", "FINAL_MOVE_DB_PASSWORD",
          "FINAL_MOVE_DB_USER", "FINAL_MOVE_KEK")
HEX32 = re.compile(r"[a-f0-9]{32}")
HEX64 = re.compile(r"[a-f0-9]{64}")


def coordinates(move):
    if not isinstance(move, str) or not HEX32.fullmatch(move):
        raise ValueError("Invalid final move identity")
    return (f"epic_move_{move}", PREFIX + move + "/snapshot.age",
            PREFIX + move + "/request", PREFIX + move + "/receipt")


def db_env(env, *, readonly=False):
    if any(env.get(k) != v for k, v in {
        "APP_ENV": "production", "RAILWAY_PROJECT_ID": PROJECT_ID,
        "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT_ID, "RAILWAY_SERVICE_ID": RESTORE_SERVICE_ID,
        "RAILWAY_PRODUCTION_RESTORE_ENABLED": "0",
    }.items()):
        raise ValueError("Wrong production final import worker")
    user, password = env.get("FINAL_MOVE_DB_USER"), env.get("FINAL_MOVE_DB_PASSWORD")
    if user != "postgres" or not password:
        raise ValueError("Missing private production database credentials")
    return {"PATH": env["PATH"], "PGHOST": DB_HOST, "PGPORT": "5432",
            "PGUSER": user, "PGPASSWORD": password, "PGDATABASE": "postgres",
            "PGCONNECT_TIMEOUT": "10", **({"PGOPTIONS": "-c default_transaction_read_only=on"} if readonly else {})}


def run(args, env, *, capture=False, input=None, timeout=120):
    result = subprocess.run(args, env=env, input=input, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, check=True, timeout=timeout)
    return result.stdout


def fingerprint(database, env):
    value = run(["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", database,
                 "-c", FINGERPRINT_SQL], env, capture=True)
    if not value.strip():
        raise ValueError("Empty database evidence")
    return hashlib.sha256(value).hexdigest()


def check_request(doc, move, sha, clock):
    if not isinstance(doc, dict) or set(doc) != {
        "version", "environment", "move", "commit", "source_run", "destination",
        "manifest_sha256", "database_sha256", "object_sha256", "bytes", "expires",
    }:
        raise ValueError("Invalid final-copy request")
    if (type(doc["version"]) is not int or doc["version"] != 1 or doc["environment"] != "production"
            or doc["move"] != move or doc["commit"] != sha or not re.fullmatch(r"[a-f0-9]{40}", sha)
            or not run_timestamp(doc["source_run"]) or type(doc["bytes"]) is not int
            or not 0 < doc["bytes"] <= MAX_DUMP_BYTES
            or any(not isinstance(doc[k], str) or not HEX64.fullmatch(doc[k])
                   for k in ("destination", "manifest_sha256", "database_sha256", "object_sha256"))):
        raise ValueError("Mismatched final-copy request")
    expires = datetime.fromisoformat(doc["expires"])
    if expires.utcoffset() != timedelta(0) or not timedelta(0) < expires - clock <= timedelta(minutes=20):
        raise ValueError("Expired final-copy request")


def ledger_evidence(env, doc, settings, cfg):
    """Check the anchored source archive and verify no later deletion can be lost."""
    if doc["destination"] != destination_id(settings):
        raise ValueError("Wrong backup destination")
    store = backup.Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    _, stream, conn = store._request("GET", f"production/{doc['source_run']}/manifest.json")
    try:
        manifest = stream.read(16385)
    finally:
        conn.close()
    if len(manifest) > 16384 or hashlib.sha256(manifest).hexdigest() != doc["manifest_sha256"]:
        raise ValueError("Unverified final source archive")
    ledger = Ledger.configured("production", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                               "BACKUP_BUCKET": settings["bucket"]})
    entries = ledger.verified_entries(doc["source_run"], doc["destination"], manifest)
    import json
    created = datetime.strptime(doc["source_run"], backup.STAMP_FORMAT).replace(tzinfo=timezone.utc)
    if any(datetime.fromisoformat(entry["deleted_at"]) >= created
           for entry in validate_document(json.loads(entries))):
        raise ValueError("Deletion ledger advanced beyond the source snapshot")
    return entries


def verify_keys(database, env, credentials):
    """No bootstrap or mutation; open every wrapped user key and encrypted grant field."""
    key = env.get("FINAL_MOVE_KEK", "")
    if not re.fullmatch(r"[a-fA-F0-9]{64}", key):
        raise ValueError("Invalid encryption key")
    code = """
from sqlalchemy import text
from alembic.config import Config
from alembic.script import ScriptDirectory
from database import SessionLocal
from scaffold.crypto import initialize_master_key, decrypt_user_key, decrypt_value
with SessionLocal() as db:
    assert db.execute(text("SELECT value FROM system_settings WHERE key = 'master_key'")).scalar()
    assert set(db.execute(text("SELECT version_num FROM alembic_version")).scalars()) == set(
        ScriptDirectory.from_config(Config('/app/alembic.ini')).get_heads())
    initialize_master_key(db)
    keys = {uid: decrypt_user_key(wrapped) for uid, wrapped in db.execute(
        text("SELECT id, encrypted_key FROM users WHERE encrypted_key IS NOT NULL"))}
    assert all(len(key) == 32 for key in keys.values())
    for uid, value in db.execute(text("SELECT user_id, shares FROM grants")):
        if isinstance(value, str) and value.startswith("$ENC$"):
            decrypt_value(value, keys[uid])
"""
    verify_env = {**credentials, "PGOPTIONS": "-c default_transaction_read_only=on",
                  "APP_ENV": "production", "KEY_ENCRYPTION_KEY": key,
                  "DATABASE_URL": f"postgresql://postgres@{DB_HOST}:5432/{database}"}
    run([sys.executable, "-c", code], verify_env)


def import_final(env, clock=lambda: datetime.now(timezone.utc)):
    move = env.get("FINAL_MOVE_ID")
    database, snapshot_key, request_key, receipt_key = coordinates(move)
    credentials = db_env(env)
    sha = env.get("RAILWAY_GIT_COMMIT_SHA", "")
    settings, cfg = storage(env, "production")
    mailbox = Mailbox.configured(cfg, env)
    doc = mailbox.read(request_key)
    check_request(doc, move, sha, clock())
    entries = ledger_evidence(env, doc, settings, cfg)
    if run(["psql", "-XAt", "-c", "SELECT current_setting('server_version_num')::integer / 10000"],
           credentials, capture=True).strip() != b"18":
        raise ValueError("Wrong production Postgres major version")
    # A new, unpredictable database name and CREATE DATABASE without IF NOT EXISTS
    # keep retries from overwriting a candidate or any serving data.
    with tempfile.TemporaryDirectory(prefix="production-final-copy-") as tmp:
        path = Path(tmp)
        dump = path / "snapshot.age"
        identity = path / "identity"
        identity.write_text(env["FINAL_MOVE_AGE_IDENTITY"])
        identity.chmod(0o600)
        mailbox.store.download(snapshot_key, dump, max_bytes=MAX_DUMP_BYTES)
        if (dump.stat().st_size != doc["bytes"] or backup.sha256_file(dump) != doc["object_sha256"]):
            raise ValueError("Encrypted final copy does not match the signed request")
        decrypt = ["age", "-d", "-i", str(identity), str(dump)]
        # Verify age authentication before allocating the database.
        run(decrypt, credentials, timeout=240)
        run(["createdb", "--maintenance-db=postgres", "--template=template0", "--", database], credentials)
        # No plaintext file or unbounded in-memory dump is created.
        with subprocess.Popen(decrypt, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              stdin=subprocess.DEVNULL, env=credentials) as plain:
            try:
                subprocess.run(
                    ["pg_restore", "--exit-on-error", "--single-transaction", "--no-owner",
                     "--no-privileges", f"--dbname={database}"], env=credentials,
                    stdin=plain.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    check=True, timeout=240)
                plain.stdout.close()
                if plain.wait(timeout=15):
                    raise ValueError("Final copy authentication failed")
            finally:
                if plain.poll() is None:
                    plain.kill()
        if fingerprint(database, db_env(env, readonly=True)) != doc["database_sha256"]:
            raise ValueError("Production final-copy fingerprint mismatch")
        verify_keys(database, env, credentials)
        if entries != ledger_evidence(env, doc, settings, cfg):
            raise ValueError("Production deletion ledger changed during import")
        check_request(doc, move, sha, clock())
        mailbox.write(receipt_key, {"version": 1, "environment": "production", "move": move,
                                    "commit": sha, "database": database,
                                    "database_sha256": doc["database_sha256"],
                                    "source_run": doc["source_run"]}, once=True)
    return database


def preflight(env):
    credentials = db_env(env, readonly=True)
    if run(["psql", "-XAt", "-c", "SELECT current_setting('server_version_num')::integer / 10000"],
           credentials, capture=True).strip() != b"18":
        raise ValueError("Wrong production Postgres major version")
    _, cfg = storage(env, "production")
    if Mailbox.configured(cfg, env).status() is None:
        raise ValueError("Production mailbox not verified")


if __name__ == "__main__":
    # Draft safety interlock. Remove only after the protected workflow, route checks,
    # backup integration, and independent acceptance tests are complete.
    sys.exit("Draft implementation: production execution disabled.")
    os.umask(0o077)
    try:
        if sys.argv[1:] == ["preflight"]:
            preflight(os.environ)
            print("Production final-copy preflight verified.")
        elif sys.argv[1:] == ["import"]:
            import_final(os.environ)
            print("Production final-copy verified.")
        else:
            raise ValueError("Invalid final-copy role")
    except Exception:
        # Never emit database values, secrets, raw exception strings, or object URLs.
        sys.exit("Production final-copy worker refused or failed; no receipt issued.")
