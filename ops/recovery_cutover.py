"""Run an owner-approved recovery against the exact prepared candidate."""
import argparse
import fcntl
import os
import re
import secrets
import shutil
import subprocess
import time
from datetime import datetime, timedelta
from pathlib import Path

import recovery_worker as worker
from recovery_ledger import Ledger
from services.backup_protocol import destination_id, read_json
from services.recovery_protocol import HEX_32

MAINTENANCE = "/appdata/epic-stocks/full_maintenance"
TIMER = "epic-stocks-jobs.timer"
JOBS = "epic-stocks-jobs.service"
BACKUP = "epic-stocks-backup.service"
BACKUP_TRIGGERS = ("epic-stocks-backup.timer", "epic-stocks-backup.path")
RETAINED_PREFIX = "retained-"


def compose(*args, **options):
    return worker.command(["docker", "compose", *args], **options)


def sql(statement, capture=False):
    return compose("exec", "-T", "db", "psql", "-X", "-v", "ON_ERROR_STOP=1",
                   "-U", "postgres", "-d", "postgres", "-Atq", "-c", statement, capture=capture)


def maintenance(active):
    argv = (["sh", "-c", "mkdir -p /appdata/epic-stocks && touch " + MAINTENANCE] if active
            else ["rm", "-f", MAINTENANCE])
    worker.command(["docker", "run", "--rm", "--pull", "never", "-v", "caddy_appdata:/appdata", "alpine", *argv])


def require_open_site():
    # A pre-existing sentinel belongs to another maintenance operation.
    indicator = worker.command(
        ["docker", "run", "--rm", "--pull", "never", "-v", "caddy_appdata:/appdata:ro", "alpine",
         "sh", "-c", "if test -e " + MAINTENANCE + "; then echo busy; fi"],
        capture=True,
    )
    if indicator.strip():
        raise ValueError("Another maintenance operation is active")

def pause_services():
    worker.command(["systemctl", "stop", TIMER, JOBS, *BACKUP_TRIGGERS, BACKUP])
    compose("stop", "app")


def restart_app():
    # Recreating this dedicated, ephemeral cache clears every stale entry.
    compose("up", "-d", "--no-deps", "--force-recreate", "redis")
    compose("up", "-d", "--no-deps", "--force-recreate", "--wait", "--wait-timeout", "120",
            "app", timeout=150)
    compose("exec", "-T", "app", "curl", "-fsS", "http://localhost:8000/api/health")
    compose("exec", "-T", "app", "python", "-c",
            "from sqlalchemy import text; from database import SessionLocal; "
            "from scaffold.crypto import initialize_master_key; db = SessionLocal(); "
            "assert db.execute(text(\"SELECT value FROM system_settings WHERE key = 'master_key'\")).scalar(); "
            "initialize_master_key(db); db.close()")


def copy_database(job, target):
    source, _ = worker.names(job)
    sql(f'CREATE DATABASE "{target}" TEMPLATE template0')
    dump = subprocess.Popen(
        ["docker", "exec", "--user", "postgres", source, "pg_dump", "-Fc", "-U", "postgres", "postgres"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    try:
        subprocess.run(
            ["docker", "compose", "exec", "-T", "db", "pg_restore", "-U", "postgres", "-d", target,
             "--no-owner", "--exit-on-error", "--single-transaction"],
            stdin=dump.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=900, check=True,
        )
        if dump.wait(timeout=30) != 0:
            raise worker.Refusal("candidate_failed")
    finally:
        dump.stdout.close()
        if dump.poll() is None:
            dump.kill()
            dump.wait()


def swap(source, destination):
    # Renames run together or neither is applied. Fixed names are constructed
    # from the validated job ID. Services stop before opening this connection.
    sql(f'BEGIN; ALTER DATABASE vesting RENAME TO "{destination}"; '
        f'ALTER DATABASE "{source}" RENAME TO vesting; COMMIT;')


def update_env(path, changes):
    for value in changes.values():
        if not re.fullmatch(rb"[0-9a-fA-F]{64}", value):
            raise worker.Refusal("key_failed")
    current = path.read_bytes().splitlines()
    prefixes = tuple(name.encode() + b"=" for name in changes)
    current = [line for line in current if not line.startswith(prefixes)]
    result = b"\n".join([*current, *(name.encode() + b"=" + value for name, value in changes.items())])
    worker.atomic_bytes(path, result + b"\n")


def record_status(directory, public, state, status, error=None):
    state["job"].update(state=status, error=error, updated_at=worker.now().isoformat())
    state["collected_at"] = worker.now().isoformat()
    worker.atomic_json(directory / "state.json", state)
    worker.atomic_json(public, state, 0o644)


def finish(directory, journal, job):
    if (journal / "committed").exists():
        # No rollback may discard writes after the maintenance sentinel is lifted.
        # Keep the untouched previous database until the owner explicitly runs
        # the cleanup operation.  It contains writes made after the selected
        # backup and can still be useful for forensic comparison or salvage.
        state = read_json(directory / "state.json")
        worker.atomic_json(directory / (RETAINED_PREFIX + job + ".json"), {
            "version": 1,
            "environment": state["environment"],
            "job": job,
            "database": "before_" + job,
            "retained_at": worker.now().isoformat(),
        })
    worker.command(["systemctl", "start", TIMER, *BACKUP_TRIGGERS])
    maintenance(False)
    shutil.rmtree(directory / worker.PENDING, ignore_errors=True)
    worker.cleanup(job)
    # Remove retained credentials last. A restarted approval run is idempotent.
    retired = directory / ("finished-" + job)
    os.replace(journal, retired)
    shutil.rmtree(retired, ignore_errors=True)


def cleanup_retained(environment, job, directory=worker.STATE_DIR):
    """Drop one replaced database after a separately approved owner action."""
    if not HEX_32.fullmatch(job):
        raise ValueError("Invalid retained recovery ID")
    record = directory / (RETAINED_PREFIX + job + ".json")
    value = read_json(record)
    expected = {"version", "environment", "job", "database", "retained_at"}
    if (set(value) != expected or value["version"] != 1 or value["environment"] != environment
            or value["job"] != job or value["database"] != "before_" + job):
        raise ValueError("Retained recovery record does not match this environment")
    sql(f'DROP DATABASE IF EXISTS "before_{job}"')
    record.unlink()


def acquire_lock(lock, timeout=300):
    """Wait through the short worker key-rotation window, but never forever."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise TimeoutError("Recovery worker stayed busy") from None
            time.sleep(1)


def rollback(directory, deploy, journal, job):
    maintenance(True)
    pause_services()
    target, previous = "recover_" + job, "before_" + job
    names = sql(f"SELECT datname FROM pg_database WHERE datname IN ('{target}', '{previous}', 'vesting')", True)
    if previous.encode() in names.splitlines():
        swap(previous, target)
    worker.atomic_bytes(deploy / ".env", (journal / "env").read_bytes())
    for filename in ("key_encryption_key", "jwt_secret"):
        worker.atomic_bytes(deploy / ".secrets" / filename, (journal / filename).read_bytes())
    restart_app()
    sql(f'DROP DATABASE IF EXISTS "{target}"')


def cutover(environment, job, deploy, directory=worker.STATE_DIR, public=worker.PUBLIC_STATUS, config=None):
    if not HEX_32.fullmatch(job):
        raise ValueError("Invalid prepared recovery ID")
    journal = directory / worker.JOURNAL
    pending = directory / worker.PENDING
    state = read_json(directory / "state.json")
    if state["environment"] != environment or state["job"]["id"] != job:
        raise ValueError("Recovery job does not match the selected environment")
    if journal.exists():
        if (journal / "committed").exists():
            record_status(directory, public, state, "recovered")
            finish(directory, journal, job)
            return
        if not (journal / "ready").exists():
            # No host mutation occurs until the complete rollback record exists.
            shutil.rmtree(journal)
        else:
            try:
                rollback(directory, deploy, journal, job)
                record_status(directory, public, state, "rolled_back")
                finish(directory, journal, job)
                return
            except Exception:
                # Keep the journal and maintenance guard so a later owner run
                # can resume with the original database and credentials.
                record_status(directory, public, state, "failed", "rollback_failed")
                raise worker.Refusal("candidate_failed") from None
    if state["job"]["state"] != "awaiting_approval":
        raise ValueError("No verified candidate is awaiting approval")
    if worker.now() - datetime.fromisoformat(state["job"]["updated_at"]) >= timedelta(minutes=30):
        raise ValueError("Prepared recovery expired")
    candidate = read_json(pending / "request.json")
    if (candidate["environment"], candidate["challenge_id"], candidate["run_id"], candidate["destination_id"]) != (
        environment, job, state["job"]["run_id"], state["job"]["destination_id"]
    ):
        raise ValueError("Prepared candidate differs from the approved job")
    image = worker.command(["docker", "inspect", "--format", "{{.Image}}", "epic-stocks-app"], capture=True)
    if image.decode().strip() != candidate["image"]:
        raise ValueError("The release changed after candidate verification")
    if config is None:
        config = dict(line.split("=", 1) for line in Path("/etc/epic-stocks/backup.env").read_text().splitlines()
                      if line and "=" in line)
    settings, _ = worker.storage(environment, worker.CONFIG_DIR, config)
    if destination_id(settings) != candidate["destination_id"]:
        raise ValueError("Backup destination changed after candidate verification")
    ledger = Ledger.configured(environment, {**config,
        "BACKUP_R2_ACCOUNT_ID": settings.get("account_id", ""), "BACKUP_BUCKET": settings["bucket"]})
    coordinates = candidate["run_id"], candidate["destination_id"], (pending / "manifest").read_bytes()
    ledger.verified_entries(*coordinates)
    recovered_key = (pending / "key").read_bytes()
    previous_key = (deploy / ".secrets/key_encryption_key").read_bytes()
    previous_jwt = (deploy / ".secrets/jwt_secret").read_bytes()
    if not re.fullmatch(rb"[0-9a-fA-F]{64}", recovered_key) or not previous_key or not previous_jwt:
        raise ValueError("Recovery keys were not available")

    require_open_site()
    journal.mkdir(mode=0o700)
    worker.atomic_bytes(journal / "env", (deploy / ".env").read_bytes())
    worker.atomic_bytes(journal / "key_encryption_key", previous_key)
    worker.atomic_bytes(journal / "jwt_secret", previous_jwt)
    worker.atomic_bytes(journal / "ready", b"1")
    try:
        record_status(directory, public, state, "cutover")
        maintenance(True)
        pause_services()
        # Check again after every live writer has stopped. Nothing can acknowledge
        # a new deletion between this read and the recovery becoming available.
        entries = ledger.verified_entries(*coordinates)
        worker.verify_candidate(job, candidate["image"], recovered_key, entries)
        target, previous = "recover_" + job, "before_" + job
        copy_database(job, target)
        swap(target, previous)
        replacement_jwt = secrets.token_hex(32).encode()
        update_env(deploy / ".env", {"KEY_ENCRYPTION_KEY": recovered_key, "JWT_SECRET": replacement_jwt})
        worker.atomic_bytes(deploy / ".secrets/key_encryption_key", recovered_key)
        worker.atomic_bytes(deploy / ".secrets/jwt_secret", replacement_jwt)
        restart_app()
        worker.atomic_bytes(journal / "committed", b"1")
    except Exception:
        try:
            rollback(directory, deploy, journal, job)
            record_status(directory, public, state, "rolled_back")
            finish(directory, journal, job)
        except Exception:
            record_status(directory, public, state, "failed", "rollback_failed")
        raise worker.Refusal("candidate_failed") from None
    record_status(directory, public, state, "recovered")
    finish(directory, journal, job)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("environment", choices=("staging", "production"))
    parser.add_argument("job")
    parser.add_argument("--cleanup-retained", action="store_true",
                        help="drop the previous database retained by this completed recovery")
    args = parser.parse_args()
    try:
        with (worker.STATE_DIR / worker.LOCK).open("a") as lock:
            acquire_lock(lock)
            if args.cleanup_retained:
                cleanup_retained(args.environment, args.job)
            else:
                cutover(args.environment, args.job, Path.cwd())
    except Exception:
        parser.exit(1, "Recovery did not finish. Check the authorized recovery status.\n")


if __name__ == "__main__":
    main()
