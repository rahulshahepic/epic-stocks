"""Restore an authenticated Hetzner backup to an isolated Railway database."""
import argparse
import fcntl
from http.client import HTTPException
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from xml.etree.ElementTree import ParseError

import backup_database as backup
from railway_backup_archive import storage
from railway_restore_mailbox import Mailbox
from recovery_ledger import Ledger
from recovery_worker import (
    RecoveryStore, atomic_json, new_challenge, now, open_identity, recovered_key,
)
from scaffold.railway_production import RESTORE_DATABASE_HOST, restore_database
from services.backup_protocol import destination_id, read_json
from services.recovery_protocol import HEX_32, REQUEST, VERSION, Refusal, safe_challenge, safe_job, validate_request

HANDOFF = Path("/var/lib/epic-stocks-railway-restore")
CHALLENGE = "challenge.json"
PRIVATE_KEY = "challenge.pem"
RECEIPT = "restore-result.json"
JOB = "relay-job.json"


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


def database_environment(env):
    password = env.get("RAILWAY_RESTORE_DB_PASSWORD")
    if not password:
        raise Refusal("unavailable")
    db_env = {key: env[key] for key in (
        "PATH", "APP_ENV", "RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID",
        "RAILWAY_SERVICE_ID", "RAILWAY_PRODUCTION_RESTORE_ENABLED",
    ) if key in env}
    return {**db_env, "PGHOST": RESTORE_DATABASE_HOST, "PGPORT": "5432", "PGUSER": "postgres",
            "PGDATABASE": "postgres", "PGPASSWORD": password, "PGCONNECT_TIMEOUT": "10"}


def check_database(env):
    result = subprocess.run(["psql", "-XAt", "-c", "SELECT current_setting('server_version_num')::integer / 10000"],
                            env=database_environment(env), check=True, timeout=15,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.stdout.strip() != b"18":
        raise Refusal("unavailable")


def interrupted_candidate_exists(job, env):
    database = restore_database(job, env)
    result = subprocess.run(
        ["psql", "-XAt", "-c", f"SELECT 1 FROM pg_database WHERE datname = '{database}'"],
        env=database_environment(env), check=True, timeout=15, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    return result.stdout.strip() == b"1"


def restore(request, identity, env):
    job, run = request["challenge_id"], request["run_id"]
    database = restore_database(job, env)
    db_env = database_environment(env)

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


def read_optional(path):
    try:
        return read_json(path)
    except FileNotFoundError:
        return None


def poll_mailbox(directory, env, mailbox, target, clock=now):
    """Publish only a signed, short-lived public challenge and redacted status."""
    private = directory / PRIVATE_KEY
    job_path = directory / JOB
    job = safe_job(read_optional(job_path))
    challenge_path = directory / CHALLENGE

    def publish(challenge):
        mailbox.publish({"version": VERSION, "environment": "production", "destination_id": target,
                         "challenge": challenge, "job": job, "collected_at": clock().isoformat()})

    def receive(challenge_id):
        payload = mailbox.receive(challenge_id)
        if payload is None:
            return None
        request = validate_request(payload, "production", allow_production_railway=True)
        if (request.get("mode") != "railway" or request["challenge_id"] != challenge_id
                or request["destination_id"] != target):
            raise Refusal("invalid_request")
        return request

    def request_job(request, state, error=None):
        return {"id": request["challenge_id"], "run_id": request["run_id"], "destination_id": target,
                "mode": "railway", "state": state, "error": error, "updated_at": clock().isoformat()}

    if job and job["state"] == "checking":
        # A crash did not produce a verified candidate. Do not reopen its key.
        challenge_path.unlink(missing_ok=True)
        private.unlink(missing_ok=True)
        (directory / REQUEST).unlink(missing_ok=True)
        job.update(state="failed", error="interrupted", updated_at=clock().isoformat())
        atomic_json(job_path, job)
    if job and job["error"] in {"interrupted", "rollback_failed"}:
        if interrupted_candidate_exists(job["id"], env):
            publish(None)
            return

    stored = read_optional(challenge_path)
    challenge = safe_challenge(stored, clock())
    if not challenge or not private.is_file():
        previous_id = stored.get("id") if isinstance(stored, dict) else None
        if isinstance(previous_id, str) and HEX_32.fullmatch(previous_id) and (not job or job["id"] != previous_id):
            try:
                previous_request = receive(previous_id)
            except (Refusal, ValueError):
                mailbox.remove(previous_id)
                previous_request = None
            if previous_request is not None:
                job = request_job(previous_request, "failed", "expired")
                atomic_json(job_path, job)
                mailbox.remove(previous_id)
        check_database(env)
        challenge = new_challenge(private, clock())
        atomic_json(challenge_path, challenge)
    publish(challenge)
    request = receive(challenge["id"])
    if request is None:
        return

    job = request_job(request, "checking")
    atomic_json(job_path, job)
    publish(None)
    stopped = threading.Event()

    def heartbeat():
        while not stopped.wait(30):
            try:
                publish(None)
            except (Refusal, OSError, HTTPException, backup.BackupError):
                continue

    pulse = threading.Thread(target=heartbeat, daemon=True)
    pulse.start()
    try:
        (directory / RECEIPT).unlink(missing_ok=True)
        atomic_json(directory / REQUEST, request)
        atomic_json(directory / RECEIPT, consume(directory, env))
        state, error = "railway_verified", None
    except Refusal as exc:
        state, error = "failed", exc.code
    except (OSError, ValueError, ParseError, HTTPException, backup.BackupError, subprocess.SubprocessError):
        state, error = "failed", "candidate_failed"
    finally:
        stopped.set()
        pulse.join()
        (directory / REQUEST).unlink(missing_ok=True)
        challenge_path.unlink(missing_ok=True)
        private.unlink(missing_ok=True)
    job.update(state=state, error=error, updated_at=clock().isoformat())
    atomic_json(job_path, job)
    publish(None)
    # A delete retry is unnecessary: there is no longer a key for this envelope.
    mailbox.remove(challenge["id"])


def serve(directory, env):
    settings, config = storage(env, "production")
    target = destination_id(settings)
    mailbox = Mailbox.configured(config, env)
    while True:
        try:
            poll_mailbox(directory, env, mailbox, target)
        except (Refusal, OSError, ValueError, ParseError, HTTPException, backup.BackupError, subprocess.SubprocessError):
            print("Railway restore handoff could not be refreshed", file=sys.stderr)
        time.sleep(20)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("challenge", "restore", "serve"))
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
            elif args.action == "restore":
                (HANDOFF / RECEIPT).unlink(missing_ok=True)
                atomic_json(HANDOFF / RECEIPT, consume(HANDOFF, os.environ))
            else:
                serve(HANDOFF, os.environ)
        return 0
    except Refusal as exc:
        print(f"Railway restore refused: {exc.code}", file=sys.stderr)
    except (OSError, ValueError, ParseError, HTTPException, backup.BackupError, subprocess.SubprocessError):
        print("Railway restore failed", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
