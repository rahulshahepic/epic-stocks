"""Shared publication of encrypted Railway backups after an independent anchor."""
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
from services import operational_heartbeat
from services.backup_protocol import INVENTORY_LIMIT, destination_id, validate_settings


def storage(env, environment):
    settings = validate_settings({
        "version": 1, "environment": environment, "enabled": True, "account_id": env.get("BACKUP_R2_ACCOUNT_ID", ""),
        "bucket": env.get("BACKUP_BUCKET", ""), "recipient": env.get("BACKUP_AGE_RECIPIENT", ""),
        "retention_days": int(env.get("BACKUP_RETENTION_DAYS") or "30"),
    }, environment)
    config = backup.config(env, settings)
    if not config:
        raise backup.BackupError("R2 backup credentials are unavailable")
    return settings, config


def anchor_manifest(host, token, stamp, settings, manifest, *, epoch=None, port=8080):
    payload = {"run_id": stamp, "destination_id": destination_id(settings),
               "manifest_sha256": hashlib.sha256(manifest).hexdigest()}
    if epoch is not None:
        payload["ledger_epoch"] = epoch
    connection = http.client.HTTPConnection(host, port, timeout=20)
    try:
        connection.request("POST", "/anchor", body=json.dumps(payload).encode() + b"\n", headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + token,
        })
        response = connection.getresponse()
        if response.status != 200 or response.read(4) != b"ok\n":
            raise backup.BackupError("The independent ledger did not anchor the backup")
    except (OSError, http.client.HTTPException):
        raise backup.BackupError("The independent ledger is unavailable") from None
    finally:
        connection.close()


def secret_archive(recipient, env, *, include_vapid=False):
    secrets = {"jwt_secret": env.get("JWT_SECRET", ""), "key_encryption_key": env.get("KEY_ENCRYPTION_KEY", "")}
    if (not 32 <= len(secrets["jwt_secret"]) <= 4096
            or not re.fullmatch(r"[0-9a-fA-F]{64}", secrets["key_encryption_key"])):
        raise backup.BackupError("The app keys cannot be backed up")
    for path, name in (("unsubscribe_secret", "UNSUBSCRIBE_SECRET"), ("legacy_master_key", "LEGACY_MASTER_KEY")):
        if env.get(name):
            secrets[path] = env[name]
    if include_vapid:
        private = env.get("VAPID_PRIVATE_KEY", "")
        public = env.get("VAPID_PUBLIC_KEY", "")
        if bool(private) != bool(public):
            raise backup.BackupError("The archived web push keys must be a complete pair")
        if private:
            secrets.update(vapid_private_key=private, vapid_public_key=public)
    names = sorted(secrets)
    with io.BytesIO() as clear:
        with tarfile.open(fileobj=clear, mode="w") as archive:
            for name in names:
                value = secrets[name].encode()
                if len(value) > 4096:
                    raise backup.BackupError("An app key exceeds the archive limit")
                entry = tarfile.TarInfo(name)
                entry.mode = 0o600
                entry.size = len(value)
                archive.addfile(entry, io.BytesIO(value))
        result = subprocess.run(["age", "-r", recipient], input=clear.getvalue(), stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, check=True, timeout=60)
    if not result.stdout:
        raise backup.BackupError("The encrypted keys archive is empty")
    return result.stdout, names


def put_new(store, key, body, length, digest=None):
    # A first deployment and a cron retry can start in the same second. The
    # R2 precondition protects a completed run even if both listings were empty.
    _, _, connection = store._request("PUT", key, body=body, length=length,
                                      payload_hash=digest, extra={"if-none-match": "*"})
    connection.close()
    store.verify(key, length)


def publish(env, settings, config, anchor, *, now=None, epoch=None, report=None):
    environment = settings["environment"]
    started = now or datetime.now(timezone.utc)
    stamp = started.strftime(backup.STAMP_FORMAT)
    prefix = backup.archive_directory(environment, "railway") + "/" + stamp
    store = backup.Store(config["endpoint"], config["bucket"], config["access_key"], config["secret_key"])
    if store.list(prefix + "/"):
        raise backup.BackupError("The backup run already exists")
    with tempfile.TemporaryDirectory(prefix="railway-r2-") as temp:
        path = Path(temp)
        dump = path / "database.dump.age"
        encrypted_keys, names = secret_archive(config["recipient"], env, include_vapid=epoch is not None)
        pg_dump = ["pg_dump", "-Fc", "--no-owner", "--no-privileges", "--no-password",
                   *(f"--exclude-table-data=public.{table}" for table in backup.EXCLUDED_TABLES),
                   "--dbname=" + env["PGDATABASE"]]
        if epoch is None:
            plain_size = backup.encrypted_dump(pg_dump, config["recipient"], dump)
        else:
            # No inherited libpq routing values (such as PGHOSTADDR) or
            # unrelated service credentials are passed to the database client.
            connection_env = {"PATH": os.getenv("PATH", os.defpath), "PGSSLMODE": "require"}
            connection_env.update({name: env[name] for name in ("PGHOST", "PGPORT", "PGUSER", "PGPASSWORD")})
            plain_size = backup.encrypted_dump(pg_dump, config["recipient"], dump, dump_env=connection_env)
        if not 0 < dump.stat().st_size <= 2 * 1024**3:
            raise backup.BackupError("Encrypted database backup exceeded the recoverable size limit")
        dump_size = dump.stat().st_size
        dump_hash = backup.sha256_file(dump)
        fields = {
            "version": 1, "format": 1, "environment": environment, "source": "railway", "postgres_major": 18,
            "created_at_utc": started.isoformat(),
            "commit": env["RAILWAY_GIT_COMMIT_SHA"], "database_plaintext_bytes": plain_size,
            "database_encrypted_sha256": dump_hash, "secrets_encrypted_sha256": hashlib.sha256(encrypted_keys).hexdigest(),
            "secret_files": names, "kek_included": True,
        }
        if epoch is not None:
            fields["ledger_epoch"] = epoch
        manifest = json.dumps(fields).encode()
        with dump.open("rb") as ciphertext:
            put_new(store, f"{prefix}/database.dump.age", ciphertext, dump.stat().st_size, dump_hash)
        put_new(store, f"{prefix}/secrets.tar.age", encrypted_keys, len(encrypted_keys))
        anchor(env, stamp, settings, manifest)
        # Mark the archive complete only after its encrypted objects and
        # separately locked manifest anchor have been acknowledged.
        put_new(store, f"{prefix}/manifest.json", manifest, len(manifest))
    completed = datetime.now(timezone.utc)
    operational_heartbeat.publish_success(env, "backup", completed)
    deleted, oldest, warning = None, None, None
    try:
        deleted, oldest = backup.prune(store, environment, started, config["retention_days"], source="railway")
    except (backup.BackupError, ValueError, OSError, ParseError):
        warning = "The host backup job reported an error. Check its service journal."
        print(f"Railway {environment} R2 retention cleanup needs attention.")
    if report is not None:
        inventory = None
        try:
            runs = backup.complete_runs(store, environment, source="railway")
            if stamp in runs:
                inventory = {"observed_at_utc": datetime.now(timezone.utc).isoformat(),
                             "destination_id": destination_id(settings),
                             "runs": runs[:INVENTORY_LIMIT], "truncated": len(runs) > INVENTORY_LIMIT}
        except (backup.BackupError, ValueError, OSError, ParseError):
            print(f"Railway {environment} R2 inventory unavailable.")
        duration = max(0, (completed - started).total_seconds())
        report({"last_attempt_utc": started.isoformat(), "last_result": "success",
                "last_run": stamp, "last_success_run": stamp, "last_success_utc": completed.isoformat(),
                "last_success_ledger_anchored": True, "duration_seconds": duration,
                "last_success_duration_seconds": duration, "database_plaintext_bytes": plain_size,
                "database_encrypted_bytes": dump_size, "secrets_encrypted_bytes": len(encrypted_keys),
                "pruned_runs": deleted, "oldest_retained_utc": oldest, "prune_error": warning,
                "inventory": inventory, "error": None})
    return stamp
