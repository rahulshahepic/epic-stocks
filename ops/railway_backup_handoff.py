"""Prepare a private Railway staging rehearsal handoff on the recovery host."""
import hashlib
import hmac
import json
import os
import re
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import backup_database as backup
from railway_staging_rehearsal import RehearsalError, check, database_name, dispatch_snapshot, railway, verify_worker
from recovery_ledger import Ledger, encode
from recovery_worker import MAX_ARCHIVE, RecoveryStore, atomic_json, recovered_secrets, storage
from services.backup_protocol import destination_id, run_timestamp, timestamp
from services.recovery_protocol import Refusal
from services.tombstone_protocol import validate_document
from staging_backup_migration import KEY_FILES, backup_snapshot, source_snapshot


def railway_config(environ):
    worker = environ.get("RAILWAY_REHEARSAL_WORKER_ID", "")
    token = environ.get("RAILWAY_STAGING_DEPLOY_TOKEN", "")
    deploy = environ.get("RAILWAY_SOURCE_DEPLOY_PATH", "")
    if (worker != "1ba2578f-46b6-4570-a013-acec8bfb6371" or not re.fullmatch(r"[!-~]+", token)
            or not re.fullmatch(r"/opt/[A-Za-z0-9/._-]+", deploy)):
        raise Refusal("unavailable")
    return worker, token, Path(deploy)


def snapshot_transport(cfg, database):
    return {
        "store": backup.Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"]),
        "object_path": f"rehearsal/{database}.age",
    }


def new_transport_identity(scratch):
    identity = scratch / "transfer-identity"
    check(["age-keygen", "-o", str(identity)], "one-time transfer identity")
    recipient = check(["age-keygen", "-y", str(identity)], "one-time recipient", capture=True).decode().strip()
    return identity, recipient


def restore_railway_backup(request, identity, controls, env, scratch, report):
    """Send the masked request's selected backup to the private staging worker."""
    if request.get("environment") != "staging" or request.get("mode") != "railway":
        raise Refusal("invalid_request")
    worker, token, deploy = railway_config(env)
    sha = backup._commit(deploy)
    if not sha or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise Refusal("unavailable")

    def graphql(query, variables, step):
        return railway(token, query, variables, step)

    try:
        verify_worker(graphql, worker)
    except RehearsalError:
        raise Refusal("railway_worker_unavailable") from None
    settings, cfg = storage("staging", controls, env)
    destination = destination_id(settings)
    if request["destination_id"] != destination:
        raise Refusal("destination_changed")
    try:
        ledger = Ledger.configured("staging", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                               "BACKUP_BUCKET": settings["bucket"]})
    except (backup.BackupError, ValueError):
        raise Refusal("ledger_unverified") from None
    transfer_id = request["challenge_id"]
    run, attempt = str(int(transfer_id[:16], 16)), "1"
    database = database_name(run, attempt)
    snapshot = scratch / "snapshot.age"
    try:
        transfer_key, recipient = new_transport_identity(scratch)
        ledger.append(f"railway-transfers/{transfer_id}", encode({
            "version": 1, "environment": "staging", "run_id": request["run_id"], "destination_id": destination,
            "recipient": recipient, "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=18)).isoformat(),
        }))
    except (backup.BackupError, OSError, RehearsalError, subprocess.SubprocessError):
        raise Refusal("railway_transfer_failed") from None
    manifest = prepare_transfer(request, identity, controls, env, deploy, transfer_id, snapshot)
    if len(manifest) > 16384 or backup._commit(deploy) != sha:
        raise Refusal("candidate_failed")
    report("restoring")
    try:
        dispatch_snapshot(
            graphql, worker, sha, run, attempt, transfer_key, snapshot, manifest=manifest.decode(),
            **snapshot_transport(cfg, database),
        )
    except (backup.BackupError, OSError, RehearsalError, subprocess.SubprocessError):
        raise Refusal("railway_restore_failed") from None
    atomic_json(scratch.parent / "railway-verified.json", {
        "version": 1, "environment": "staging", "commit": sha, "job_id": transfer_id,
        "database": database, "manifest": json.loads(manifest),
    })


def assert_deletions_covered(ledger, run, destination, manifest, created):
    try:
        contents = ledger.verified_entries(run, destination, manifest)
        entries = validate_document(json.loads(contents))
        if any(datetime.fromisoformat(entry["deleted_at"]) >= created for entry in entries):
            raise Refusal("archive_failed")
    except (backup.BackupError, OSError, ValueError, TypeError, RecursionError):
        raise Refusal("ledger_unverified") from None


def seal_dump(bundle, identity, recipient, output):
    try:
        with subprocess.Popen(
            ["age", "-d", "-i", "-", str(bundle / "database.dump.age")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as decrypt:
            try:
                decrypt.stdin.write(identity)
                decrypt.stdin.close()
                subprocess.run(
                    ["age", "-r", recipient, "-o", str(output)], stdin=decrypt.stdout,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=240,
                )
                decrypt.stdout.close()
                if decrypt.wait(timeout=15):
                    raise Refusal("key_failed")
            finally:
                if decrypt.poll() is None:
                    decrypt.kill()
    except (OSError, subprocess.SubprocessError):
        raise Refusal("archive_failed") from None
    try:
        if not 0 < output.stat().st_size <= MAX_ARCHIVE:
            raise Refusal("archive_failed")
    except OSError:
        raise Refusal("archive_failed") from None


def transfer_recipient(ledger, transfer_id, run, destination, now):
    """Resolve a one-use recipient registered in the separate locked bucket."""
    name = f"railway-transfers/{transfer_id}"
    try:
        raw = ledger.read(name)
        document = json.loads(raw)
        ledger.assert_locked(name, raw)
        expires = timestamp(document.get("expires_at"))
        recipient = document.get("recipient")
        if (set(document) != {"version", "environment", "run_id", "destination_id", "recipient", "expires_at"}
                or type(document["version"]) is not int or document["version"] != 1
                or document["environment"] != "staging" or document["run_id"] != run
                or document["destination_id"] != destination
                or not expires or not timedelta(0) < expires - now <= timedelta(minutes=20)
                or not isinstance(recipient, str) or not re.fullmatch(r"age1[0-9a-z]{58}", recipient)):
            raise ValueError("Invalid transfer registration")
        return recipient
    except (backup.BackupError, OSError, AttributeError, TypeError, ValueError, RecursionError):
        raise Refusal("ledger_unverified") from None


def prepare_transfer(request, identity, controls, env, deploy_path, transfer_id, output, *,
                     clock=lambda: datetime.now(timezone.utc)):
    """Write one encrypted dump and return its verified manifest.

    Only a recipient enrolled by the staging coordinator in the independent
    locked bucket can receive the copy. The caller consumes that registration
    once and keeps the output private. This never dispatches a deployment,
    changes keys, or switches live traffic.
    """
    output = Path(output)
    if (request.get("environment") != "staging" or request.get("source") == "fixture"
            or not run_timestamp(request.get("run_id"))
            or not isinstance(transfer_id, str) or not re.fullmatch(r"[0-9a-f]{32}", transfer_id)
            or os.path.lexists(output)):
        raise Refusal("invalid_request")
    run = request["run_id"]
    settings, cfg = storage("staging", controls, env)
    destination = destination_id(settings)
    if request.get("destination_id") != destination:
        raise Refusal("destination_changed")
    store = RecoveryStore(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".railway-transfer-") as temp:
        folder = Path(temp)
        bundle = folder / "backup"
        try:
            backup.fetch(store, "staging", run, bundle)
            manifest = (bundle / "manifest.json").read_bytes()
            document = json.loads(manifest)
            backup_snapshot(document)
            created = datetime.fromisoformat(document["created_at_utc"])
        except (backup.BackupError, OSError, ValueError, KeyError, TypeError, RecursionError):
            raise Refusal("archive_failed") from None
        try:
            ledger = Ledger.configured("staging", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                                   "BACKUP_BUCKET": settings["bucket"]})
        except (backup.BackupError, ValueError):
            raise Refusal("ledger_unverified") from None
        assert_deletions_covered(ledger, run, destination, manifest, created)
        recipient = transfer_recipient(ledger, transfer_id, run, destination, clock())

        source = source_snapshot(deploy_path)
        if not source or not source["keys"]:
            raise Refusal("key_failed")
        secrets = recovered_secrets(bundle, identity, KEY_FILES)
        for name, expected in zip(KEY_FILES, source["keys"], strict=True):
            recovered = secrets[name].strip()
            if not hmac.compare_digest(hashlib.sha256(recovered).digest(), expected):
                raise Refusal("key_failed")

        encrypted = folder / "snapshot.age"
        seal_dump(bundle, identity, recipient, encrypted)
        assert_deletions_covered(ledger, run, destination, manifest, created)
        if recipient != transfer_recipient(ledger, transfer_id, run, destination, clock()):
            raise Refusal("ledger_unverified")
        encrypted.chmod(0o600)
        # Publish only after both age processes and the ledger check finish.
        # link() refuses to replace even a concurrently created destination.
        os.link(encrypted, output)
        return manifest
