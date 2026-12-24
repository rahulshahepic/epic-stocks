"""Restore-time deletion tombstones (#819, option 1).

When an account is deleted, the one deletion service records a minimal
marker — a hash of the IdP subject, no financial data, no plaintext
identifiers — in the backup settings handoff directory. That directory
is host-side and outside the pg_dump set, so a database restore cannot
lose the markers. After a restore, apply_tombstones re-deletes any
resurrected account through the same deletion service; it also runs from
the app startup bootstrap, so the check happens before the service opens.
Matching is by subject hash only: email is mutable, so an email match
could condemn a different live account that later holds the deleted
account's old address.
"""
import json
import logging
import os
import socket
from datetime import datetime, timezone

from services import tombstone_protocol as protocol
from services import railway_ledger

logger = logging.getLogger(__name__)


def _aware(value):
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _pruning_window(now):
    """Only retire markers older than every complete archive in the last successful inventory."""
    from services import backup_admin
    from services.backup_protocol import backup_state, destination_id, timestamp

    observed, _ = backup_admin.snapshot()
    if (backup_state(observed, now) != "succeeded" or observed.get("last_result") != "success"
            or observed.get("prune_error") or observed.get("pruned_runs") is None):
        return None
    oldest = timestamp(observed.get("oldest_retained_utc"))
    if oldest is None or oldest > timestamp(observed["last_success_utc"]):
        return None
    try:
        settings, rev, _ = backup_admin.current_settings(observed)
    except (OSError, ValueError):
        return None
    if (not settings["enabled"] or rev != observed.get("settings_revision")
            or destination_id(settings) != observed.get("backup_destination_id")):
        return None
    # A sparse schedule can keep even very old archives among the newest seven.
    return max(settings["retention_days"], protocol.KEEP_NEWEST, (now - oldest).days + 1)


def retain_deletion_intent(provider_name, subject, created_at):
    """In enrolled deployments, keep the authorized erasure off-host before commit."""
    if not os.getenv("RECOVERY_LEDGER_EPOCH"):
        return
    entry = protocol.entry_for(provider_name, subject, created_at, datetime.now(timezone.utc))
    try:
        if railway_ledger.is_staging_web():
            railway_ledger.retain(entry)
            return
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(8)
            connection.connect("/run/epic-stocks-ledger/append.sock")
            connection.sendall(json.dumps(entry).encode() + b"\n")
            with connection.makefile("rb") as response:
                if response.readline(4) != b"ok\n":
                    raise OSError("No durable erasure acknowledgement")
    except OSError:
        from fastapi import HTTPException
        raise HTTPException(503, "Account deletion is temporarily unavailable. Please try again.") from None


def record_deletion(provider_name, subject, account_created_at, deleted_at=None):
    """Append one marker. Returns False when the host handoff is not
    installed (local development); raises when it is installed but the
    store cannot be read or written — a broken store must be repaired,
    never silently overwritten."""
    from services.backup_admin import locked, settings_dir, write_json
    if settings_dir() is None:
        return False
    entry = protocol.entry_for(provider_name, subject, account_created_at,
                               deleted_at or datetime.now(timezone.utc))
    with locked() as folder:
        path = folder / protocol.FILE_NAME
        entries = protocol.read_entries(path)
        entries = [e for e in entries if e["subject_hash"] != entry["subject_hash"]]
        entries.append(entry)
        now = datetime.now(timezone.utc)
        window = _pruning_window(now)
        if window is not None:
            entries = protocol.prune_entries(entries, now, window)
        write_json(path, {"version": protocol.VERSION, "entries": entries})
    return True


def apply_tombstones(db, *, expected_sha256=None, entries=None):
    """Re-delete restored accounts a tombstone names. Returns how many.

    A live account matches only when its subject hash matches an entry
    AND the account was created no later than the recorded deletion: an
    account the person re-registered after deleting is a new account
    and is never touched. Does not commit — the caller owns the
    transaction, like the deletion service itself.
    """
    if entries is None:
        from services.backup_admin import settings_dir
        folder = settings_dir()
        if folder is None:
            if expected_sha256 is not None:
                raise ValueError("Verified deletion ledger is not installed")
            return 0
        entries = protocol.read_entries(folder / protocol.FILE_NAME, expected_sha256=expected_sha256)
    if not entries:
        return 0
    from scaffold.models import User
    from scaffold.user_deletion import delete_user
    removed = 0
    for user in db.query(User).all():
        if user.is_synthetic:
            continue
        subject = protocol.subject_hash(user.provider_name, user.google_id)
        created = _aware(user.created_at)
        for entry in entries:
            if subject != entry["subject_hash"]:
                continue
            deleted = protocol._timestamp(entry["deleted_at"])
            if deleted is not None and created <= deleted:
                delete_user(db, user.id, record=False)
                removed += 1
                break
    if removed:
        logger.warning("Re-deleted %d account(s) a backup restore had resurrected", removed)
    return removed
