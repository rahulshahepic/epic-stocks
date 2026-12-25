"""One encrypted off-site staging backup from the private Railway database."""
import hashlib
import http.client
import io
import json
import os
import re
import subprocess
import tarfile
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from xml.etree.ElementTree import ParseError

import backup_database as backup
from services.backup_protocol import destination_id, validate_settings
from staging_backup_migration import EXCLUDED_TABLES


PROJECT = "75826cc1-c4ec-48d6-823a-328195cdd422"
ENVIRONMENT = "63ab966c-ebbd-4d19-b695-c76642c7059b"
SERVICE = "856b8676-f81a-4ea6-b665-2e2bb48ab4e4"
LEDGER_HOST = "staging-deletion-ledger.railway.internal"
LEDGER_PORT = 8080


def inputs(env):
    expected = {
        "APP_ENV": "staging", "RAILWAY_PROJECT_ID": PROJECT, "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT,
        "RAILWAY_SERVICE_ID": SERVICE, "PGHOST": "postgres.railway.internal", "PGPORT": "5432",
    }
    if (any(env.get(key) != value for key, value in expected.items())
            or not re.fullmatch(r"epic_stocks_rehearsal_[0-9]{1,20}_[0-9]{1,5}", env.get("PGDATABASE", ""))
            or not re.fullmatch(r"[0-9a-f]{40}", env.get("RAILWAY_GIT_COMMIT_SHA", ""))
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", env.get("RAILWAY_STAGING_BACKUP_TOKEN", ""))
            or not env.get("PGUSER") or not env.get("PGPASSWORD")):
        raise backup.BackupError("Wrong staging backup service or missing private database settings")
    settings = validate_settings({
        "version": 1, "environment": "staging", "enabled": True, "account_id": env.get("BACKUP_R2_ACCOUNT_ID", ""),
        "bucket": env.get("BACKUP_BUCKET", ""), "recipient": env.get("BACKUP_AGE_RECIPIENT", ""),
        "retention_days": int(env.get("BACKUP_RETENTION_DAYS") or "30"),
    }, "staging")
    config = backup.config(env, settings)
    if not config:
        raise backup.BackupError("Staging R2 backup credentials are unavailable")
    return settings, config


def anchor_run(env, stamp, settings, manifest):
    payload = json.dumps({"run_id": stamp, "destination_id": destination_id(settings),
                          "manifest_sha256": hashlib.sha256(manifest).hexdigest()}).encode() + b"\n"
    connection = http.client.HTTPConnection(LEDGER_HOST, LEDGER_PORT, timeout=20)
    try:
        connection.request("POST", "/anchor", body=payload, headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + env["RAILWAY_STAGING_BACKUP_TOKEN"],
        })
        response = connection.getresponse()
        if response.status != 200 or response.read(4) != b"ok\n":
            raise backup.BackupError("The independent staging ledger did not anchor the backup")
    except (OSError, http.client.HTTPException):
        raise backup.BackupError("The independent staging ledger is unavailable") from None
    finally:
        connection.close()


def secret_archive(recipient, env):
    secrets = {"jwt_secret": env.get("JWT_SECRET", ""), "key_encryption_key": env.get("KEY_ENCRYPTION_KEY", "")}
    if (not 32 <= len(secrets["jwt_secret"]) <= 4096
            or not re.fullmatch(r"[0-9a-fA-F]{64}", secrets["key_encryption_key"])):
        raise backup.BackupError("The staging app keys cannot be backed up")
    for path, name in (("unsubscribe_secret", "UNSUBSCRIBE_SECRET"), ("legacy_master_key", "LEGACY_MASTER_KEY")):
        if env.get(name):
            secrets[path] = env[name]
    names = sorted(secrets)
    with io.BytesIO() as clear:
        with tarfile.open(fileobj=clear, mode="w") as archive:
            for name in names:
                value = secrets[name].encode()
                if len(value) > 4096:
                    raise backup.BackupError("A staging key exceeds the archive limit")
                entry = tarfile.TarInfo(name)
                entry.mode = 0o600
                entry.size = len(value)
                archive.addfile(entry, io.BytesIO(value))
        result = subprocess.run(["age", "-r", recipient], input=clear.getvalue(), stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, check=True, timeout=60)
    if not result.stdout:
        raise backup.BackupError("The encrypted staging keys archive is empty")
    return result.stdout, names


def put_new(store, key, body, length, digest=None):
    # A first deployment and a cron retry can start in the same second. The
    # R2 precondition protects a completed run even if both listings were empty.
    _, _, connection = store._request("PUT", key, body=body, length=length,
                                      payload_hash=digest, extra={"if-none-match": "*"})
    connection.close()
    store.verify(key, length)


def run(env=os.environ, now=None):
    if env.get("RAILWAY_STAGING_BACKUP_ENABLED") != "1":
        return None
    settings, config = inputs(env)
    started = now or datetime.now(timezone.utc)
    stamp = started.strftime(backup.STAMP_FORMAT)
    prefix = backup.archive_directory("staging", "railway") + "/" + stamp
    store = backup.Store(config["endpoint"], config["bucket"], config["access_key"], config["secret_key"])
    if store.list(prefix + "/"):
        raise backup.BackupError("The staging backup run already exists")
    with tempfile.TemporaryDirectory(prefix="railway-r2-") as temp:
        path = Path(temp)
        dump = path / "database.dump.age"
        encrypted_keys, names = secret_archive(config["recipient"], env)
        pg_dump = ["pg_dump", "-Fc", "--no-owner", "--no-privileges", "--no-password",
                   *(f"--exclude-table-data=public.{table}" for table in EXCLUDED_TABLES),
                   "--dbname=" + env["PGDATABASE"]]
        plain_size = backup.encrypted_dump(pg_dump, config["recipient"], dump)
        if not 0 < dump.stat().st_size <= 2 * 1024**3:
            raise backup.BackupError("Encrypted database backup exceeded the recoverable size limit")
        dump_hash = backup.sha256_file(dump)
        manifest = json.dumps({
            "version": 1, "format": 1, "environment": "staging", "source": "railway", "postgres_major": 18,
            "created_at_utc": started.isoformat(),
            "commit": env["RAILWAY_GIT_COMMIT_SHA"], "database_plaintext_bytes": plain_size,
            "database_encrypted_sha256": dump_hash, "secrets_encrypted_sha256": hashlib.sha256(encrypted_keys).hexdigest(),
            "secret_files": names, "kek_included": True,
        }).encode()
        with dump.open("rb") as ciphertext:
            put_new(store, f"{prefix}/database.dump.age", ciphertext, dump.stat().st_size, dump_hash)
        put_new(store, f"{prefix}/secrets.tar.age", encrypted_keys, len(encrypted_keys))
        anchor_run(env, stamp, settings, manifest)
        # Mark the archive complete only after its encrypted objects and
        # separately locked manifest anchor have been acknowledged.
        put_new(store, f"{prefix}/manifest.json", manifest, len(manifest))
    try:
        backup.prune(store, "staging", started, config["retention_days"], source="railway")
    except (backup.BackupError, ValueError, OSError, ParseError):
        print("Railway staging R2 retention cleanup needs attention.")
    return stamp


if __name__ == "__main__":
    os.umask(0o077)
    try:
        finished = run()
    except (backup.BackupError, ValueError, OSError, ParseError, subprocess.SubprocessError):
        raise SystemExit("Railway staging R2 backup did not complete") from None
    if finished:
        print(f"Railway staging R2 backup anchored: {finished}.")
