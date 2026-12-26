"""Restore an authenticated Hetzner backup to an isolated Railway database."""
import argparse
import fcntl
from http.client import HTTPException
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from xml.etree.ElementTree import ParseError

import backup_database as backup
from railway_backup_archive import storage
from recovery_ledger import Ledger
from recovery_worker import (
    RecoveryStore, atomic_json, new_challenge, now, open_identity, recovered_key,
)
from scaffold.railway_production import RESTORE_DATABASE_HOST, restore_database
from services.backup_protocol import destination_id, read_json
from services.recovery_protocol import REQUEST, Refusal, safe_challenge, validate_request

HANDOFF = Path("/var/lib/epic-stocks-railway-restore")
CHALLENGE = "challenge.json"
PRIVATE_KEY = "challenge.pem"
RECEIPT = "restore-result.json"


def command(args, env, *, input=None, stdin=None, timeout=900):
    subprocess.run(args, check=True, env=env, input=input, stdin=stdin, timeout=timeout,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def restore_dump(bundle, identity, database, env):
    decrypt = subprocess.Popen(
        ["age", "-d", "-i", "-", str(bundle / "database.dump.age")], env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    try:
        decrypt.stdin.write(identity)
        decrypt.stdin.close()
        command(["pg_restore", "--no-owner", "--no-privileges", "--exit-on-error",
                 "--single-transaction", "--dbname", database], env, stdin=decrypt.stdout)
        if decrypt.wait(timeout=30) != 0:
            raise Refusal("key_failed")
    finally:
        if decrypt.poll() is None:
            decrypt.kill()
        decrypt.wait()
        decrypt.stdout.close()
        decrypt.stdin.close()


def verified_entries(ledger, run, target, manifest):
    try:
        return ledger.verified_entries(run, target, manifest)
    except (backup.BackupError, HTTPException, OSError, ParseError, ValueError, RecursionError):
        raise Refusal("ledger_unverified") from None


def restore(request, identity, env):
    job, run = request["challenge_id"], request["run_id"]
    database = restore_database(job, env)
    password = env.get("RAILWAY_RESTORE_DB_PASSWORD")
    if not password:
        raise Refusal("unavailable")
    db_env = {key: env[key] for key in (
        "PATH", "APP_ENV", "RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID",
        "RAILWAY_SERVICE_ID", "RAILWAY_PRODUCTION_RESTORE_ENABLED",
    ) if key in env}
    db_env.update(PGHOST=RESTORE_DATABASE_HOST, PGPORT="5432", PGUSER="postgres",
                  PGDATABASE="postgres", PGPASSWORD=password, PGCONNECT_TIMEOUT="10")

    settings, cfg = storage(env, "production")
    target = destination_id(settings)
    if request["destination_id"] != target:
        raise Refusal("destination_changed")
    store = RecoveryStore(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    try:
        ledger = Ledger.configured("production", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                                 "BACKUP_BUCKET": settings["bucket"]})
    except (backup.BackupError, OSError, ValueError):
        raise Refusal("ledger_unverified") from None

    with tempfile.TemporaryDirectory(prefix="railway-restore-") as work:
        bundle = Path(work) / "backup"
        try:
            backup.fetch(store, "production", run, bundle, source="vps")
            manifest = (bundle / "manifest.json").read_bytes()
        except (backup.BackupError, HTTPException, OSError, ParseError, ValueError):
            raise Refusal("archive_failed") from None
        entries = verified_entries(ledger, run, target, manifest)
        key = recovered_key(bundle, identity)
        # CREATE DATABASE fails if the name exists. Never restore to, clean
        # or reuse an existing database when a request is replayed.
        command(["createdb", "--template", "template0", database], db_env, timeout=30)
        verified = False
        try:
            restore_dump(bundle, identity, database, db_env)
            url = f"postgresql://postgres@{RESTORE_DATABASE_HOST}:5432/{database}"
            command([sys.executable, "-m", "recovery_candidate", "--railway-migration", job],
                    {**db_env, "DATABASE_URL": url}, input=key + b"\n" + entries)
            if entries != verified_entries(ledger, run, target, manifest):
                raise Refusal("ledger_unverified")
            verified = True
            return {"database": database, "run_id": run, "state": "verified"}
        finally:
            if not verified:
                try:
                    command(["dropdb", "--force", database], db_env, timeout=30)
                except (OSError, subprocess.SubprocessError):
                    raise Refusal("rollback_failed") from None


def consume(directory, env):
    request = validate_request(read_json(directory / REQUEST), "production",
                               allow_production_railway=True)
    if request.get("mode") != "railway":
        raise Refusal("invalid_request")
    challenge = safe_challenge(read_json(directory / CHALLENGE), now())
    if not challenge or challenge["id"] != request["challenge_id"]:
        raise Refusal("expired")
    (directory / CHALLENGE).unlink()
    (directory / REQUEST).unlink()
    identity = open_identity(directory / PRIVATE_KEY, request)
    return restore(request, identity, env)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("challenge", "restore"))
    args = parser.parse_args(argv)
    try:
        # Refuse before opening a handoff or touching any external service.
        restore_database("0" * 32)
        st = HANDOFF.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise Refusal("unavailable")
        fd = os.open(HANDOFF / "worker.lock", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if args.action == "challenge":
                atomic_json(HANDOFF / CHALLENGE, new_challenge(HANDOFF / PRIVATE_KEY, now()))
            else:
                (HANDOFF / RECEIPT).unlink(missing_ok=True)
                atomic_json(HANDOFF / RECEIPT, consume(HANDOFF, os.environ))
        return 0
    except Refusal as exc:
        print(f"Railway restore refused: {exc.code}", file=sys.stderr)
    except (OSError, ValueError, ParseError, HTTPException, backup.BackupError, subprocess.SubprocessError):
        print("Railway restore failed", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
