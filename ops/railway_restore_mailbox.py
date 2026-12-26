"""Authenticated handoff of a public challenge and a browser-sealed request via private R2."""
import hashlib
import hmac
import json
import re

from backup_database import BackupError, Store
from services.recovery_protocol import HEX_32, Refusal

PREFIX = "railway-restore/v1/production/"
STATUS = PREFIX + "status"
MAX_MESSAGE = 8192


class Mailbox:
    def __init__(self, store, secret):
        if not re.fullmatch(r"[a-f0-9]{64}", secret or "") or len(set(bytes.fromhex(secret))) < 16:
            raise Refusal("unavailable")
        self.store = store
        self.secret = bytes.fromhex(secret)

    @classmethod
    def configured(cls, config, environ):
        account = environ.get("RAILWAY_RESTORE_MAILBOX_ACCOUNT_ID", "")
        bucket = environ.get("RAILWAY_RESTORE_MAILBOX_BUCKET", "")
        access = environ.get("RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID")
        secret = environ.get("RAILWAY_RESTORE_MAILBOX_SECRET_ACCESS_KEY")
        endpoint = f"https://{account}.r2.cloudflarestorage.com"
        if (not re.fullmatch(r"[a-f0-9]{32}", account) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket)
                or not access or not secret or access in {config["access_key"], environ.get("RECOVERY_LEDGER_ACCESS_KEY_ID")}
                or (endpoint, bucket) == (config["endpoint"], config["bucket"])
                or (account, bucket) == (environ.get("RECOVERY_LEDGER_ACCOUNT_ID"), environ.get("RECOVERY_LEDGER_BUCKET"))):
            raise Refusal("unavailable")
        store = Store(endpoint, bucket, access, secret)
        return cls(store, environ.get("RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET"))

    @staticmethod
    def request_key(challenge_id):
        if not isinstance(challenge_id, str) or not HEX_32.fullmatch(challenge_id):
            raise Refusal("invalid_request")
        return PREFIX + "requests/" + challenge_id

    def signature(self, key, body):
        return hmac.digest(self.secret, key.encode("ascii") + b"\n" + body, hashlib.sha256).hex().encode()

    def read(self, key):
        try:
            _, stream, connection = self.store._request("GET", key)
        except BackupError as exc:
            if re.fullmatch(r"GET failed: HTTP 404(?: [A-Za-z]+)?", str(exc)):
                return None
            raise
        try:
            raw = stream.read(MAX_MESSAGE + 1)
        finally:
            connection.close()
        signature, separator, body = raw.partition(b"\n")
        if len(raw) > MAX_MESSAGE or not separator or not hmac.compare_digest(signature, self.signature(key, body)):
            raise Refusal("invalid_request")
        try:
            document = json.loads(body)
        except (ValueError, RecursionError):
            raise Refusal("invalid_request") from None
        if not isinstance(document, dict):
            raise Refusal("invalid_request")
        return document

    def write(self, key, document, *, once=False):
        body = json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
        raw = self.signature(key, body) + b"\n" + body
        if len(raw) > MAX_MESSAGE:
            raise Refusal("invalid_request")
        try:
            _, _, connection = self.store._request(
                "PUT", key, body=raw, extra={"if-none-match": "*"} if once else None,
            )
        except BackupError as exc:
            # A retry may see its own earlier write. A different envelope for
            # the same challenge must never replace it.
            if not once or not re.fullmatch(r"PUT failed: HTTP 412(?: [A-Za-z]+)?", str(exc)):
                raise
            if self.read(key) != document:
                raise Refusal("invalid_request") from None
        else:
            connection.close()

    def status(self):
        return self.read(STATUS)

    def publish(self, status):
        self.write(STATUS, status)

    def send(self, request):
        self.write(self.request_key(request["challenge_id"]), request, once=True)

    def receive(self, challenge_id):
        return self.read(self.request_key(challenge_id))

    def remove(self, challenge_id):
        self.store.delete(self.request_key(challenge_id))
