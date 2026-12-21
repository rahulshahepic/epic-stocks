"""Host-only immutable storage for recovery coverage and authorized deletions."""
import hashlib
import json
import os
import re
import socketserver
import stat
from pathlib import Path

from backup_database import BackupError, Store
from services.backup_protocol import run_timestamp
from services.tombstone_protocol import MAX_BYTES, validate_document

SOCKET = Path("/run/epic-stocks-ledger/append.sock")
LOCKED = "PUT failed: HTTP 409 ObjectLockedByBucketPolicy"
HEX = re.compile(r"[a-f0-9]{32}")
BUCKET = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]")


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


class Ledger:
    def __init__(self, store, prefix):
        self.store = store
        self.prefix = prefix

    @classmethod
    def configured(cls, environment, env=os.environ):
        epoch, account, bucket, access, secret = (
            env.get("RECOVERY_LEDGER_" + key, "")
            for key in ("EPOCH", "ACCOUNT_ID", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY")
        )
        if not all((HEX.fullmatch(epoch), HEX.fullmatch(account), BUCKET.fullmatch(bucket), access, secret)):
            raise BackupError("Independent recovery ledger is not configured")
        if account == env.get("BACKUP_R2_ACCOUNT_ID") and bucket == env.get("BACKUP_BUCKET"):
            raise BackupError("Recovery ledger requires a separate bucket")
        if access == env.get("BACKUP_ACCESS_KEY_ID"):
            raise BackupError("Recovery ledger requires separate credentials")
        if environment not in {"staging", "production"}:
            raise ValueError("Invalid recovery ledger environment")
        store = Store(f"https://{account}.r2.cloudflarestorage.com", bucket, access, secret)
        return cls(store, f"{environment}/{epoch}/")

    def read(self, name):
        _, reply, conn = self.store._request("GET", self.prefix + name)
        try:
            raw = reply.read(MAX_BYTES + 1)
        finally:
            conn.close()
        if len(raw) > MAX_BYTES:
            raise BackupError("Recovery ledger object is too large")
        return raw

    def assert_locked(self, name, data):
        # A conditional same-byte write cannot change the object even if the
        # lock is absent. R2 checks bucket locks before conditional headers.
        try:
            _, _, conn = self.store._request(
                "PUT", self.prefix + name, body=data, extra={"if-none-match": "*"}
            )
            conn.close()
        except BackupError as exc:
            if str(exc) == LOCKED:
                return
            raise
        raise BackupError("Recovery ledger object is not covered by a bucket lock")

    def append(self, name, data):
        try:
            _, _, conn = self.store._request(
                "PUT", self.prefix + name, body=data, extra={"if-none-match": "*"}
            )
            conn.close()
        except BackupError as exc:
            if str(exc) != LOCKED:
                raise
        if self.read(name) != data:
            raise BackupError("Recovery ledger object differs")
        self.assert_locked(name, data)

    def record(self, entry):
        clean, = validate_document({"version": 1, "entries": [entry]})
        raw = encode(clean)
        self.append("deletions/" + hashlib.sha256(raw).hexdigest(), raw)

    def anchor(self, run, destination, manifest):
        if not run_timestamp(run):
            raise ValueError("Invalid backup run")
        self.append(f"backups/{destination}/{run}", hashlib.sha256(manifest).hexdigest().encode())

    def verified_entries(self, run, destination, manifest):
        anchor = f"backups/{destination}/{run}"
        digest = hashlib.sha256(manifest).hexdigest().encode()
        if self.read(anchor) != digest:
            raise BackupError("Backup manifest lacks independent provenance")
        self.assert_locked(anchor, digest)
        prefix = self.prefix + "deletions/"
        keys = self.store.list(prefix)
        if len(keys) > 4096 or len(set(keys)) != len(keys):
            raise BackupError("Invalid deletion ledger inventory")
        entries = []
        for key in keys:
            suffix = key.removeprefix(prefix)
            if not re.fullmatch(r"[a-f0-9]{64}", suffix):
                raise BackupError("Invalid deletion ledger inventory")
            name = "deletions/" + suffix
            raw = self.read(name)
            if hashlib.sha256(raw).hexdigest() != suffix:
                raise BackupError("Deletion ledger digest differs")
            self.assert_locked(name, raw)
            entry, = validate_document({"version": 1, "entries": [json.loads(raw)]})
            entries.append(entry)
        ledger = encode({"version": 1, "entries": entries})
        if len(ledger) > MAX_BYTES:
            raise BackupError("Deletion ledger is too large")
        return ledger


def serve(environment, path=SOCKET):
    ledger = Ledger.configured(environment)

    class Write(socketserver.StreamRequestHandler):
        def handle(self):
            self.request.settimeout(6)
            try:
                requested = self.rfile.readline(2049)
                reply = handle_request(ledger, requested)
                if reply:
                    self.wfile.write(reply)
            except (OSError, ValueError, BackupError, RecursionError):
                return

    if path.exists() and not stat.S_ISSOCK(path.lstat().st_mode):
        raise ValueError("Unexpected ledger socket path")
    path.unlink(missing_ok=True)
    with socketserver.UnixStreamServer(str(path), Write) as server:
        os.chown(path, 0, 1000)
        path.chmod(0o660)
        server.serve_forever()


def handle_request(ledger, requested):
    """Validate one bounded socket line and acknowledge only durable storage."""
    if len(requested) > 2048 or not requested.endswith(b"\n"):
        return None
    try:
        value = json.loads(requested)
    except (ValueError, RecursionError):
        return None
    try:
        ledger.record(value)
    except (OSError, ValueError, BackupError, RecursionError):
        return None
    return b"ok\n"


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("environment", choices=("staging", "production"))
    serve(parser.parse_args().environment)
