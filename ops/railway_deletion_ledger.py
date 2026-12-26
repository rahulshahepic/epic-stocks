"""Private append-only Railway writer for the separately enrolled locked ledgers."""
import hmac
import json
import os
import re
import socket
from http.server import BaseHTTPRequestHandler, HTTPServer

from backup_database import BackupError
from recovery_ledger import Ledger, handle_request
from services.backup_protocol import run_timestamp


PROJECT = "75826cc1-c4ec-48d6-823a-328195cdd422"
ENVIRONMENT = "63ab966c-ebbd-4d19-b695-c76642c7059b"
SERVICE = "0520571c-41ed-4340-ac3c-10e9b328b111"
PRODUCTION_PROJECT = "073aed40-7c2d-4dd8-808e-54735da1ac26"
PRODUCTION_ENVIRONMENT = "3598448d-b8a5-4644-b7c5-7678393cc6c9"
PRODUCTION_SERVICE = "19cd8530-e09e-4c6e-a582-fa7610e5b5a7"


def config(env):
    production = env.get("APP_ENV") == "production"
    expected = {
        "APP_ENV": "production" if production else "staging",
        "RAILWAY_PROJECT_ID": PRODUCTION_PROJECT if production else PROJECT,
        "RAILWAY_ENVIRONMENT_ID": PRODUCTION_ENVIRONMENT if production else ENVIRONMENT,
        "RAILWAY_SERVICE_ID": PRODUCTION_SERVICE if production else SERVICE,
    }
    prefix = "RAILWAY_PRODUCTION_" if production else "RAILWAY_STAGING_"
    token = env.get(prefix + "LEDGER_TOKEN", "")
    backup_token = env.get(prefix + "BACKUP_TOKEN", "")
    destination = env.get("BACKUP_DESTINATION_ID", "")
    epoch = env.get("RECOVERY_LEDGER_EPOCH", "")
    if (any(env.get(name) != value for name, value in expected.items())
            or not all(re.fullmatch(r"[A-Za-z0-9_-]{43}", credential) for credential in (token, backup_token))
            or token == backup_token or not re.fullmatch(r"[0-9a-f]{64}", destination)
            or not re.fullmatch(r"[0-9a-f]{32}", epoch)):
        raise ValueError("The Railway ledger service configuration is unavailable")
    return token, epoch, backup_token, destination


def anchor_request(ledger, data, destination, *, epoch=None):
    try:
        request = json.loads(data)
        fields = {"run_id", "destination_id", "manifest_sha256"}
        if epoch is not None:
            fields.add("ledger_epoch")
        if (not isinstance(request, dict) or set(request) != fields or request.get("ledger_epoch") != epoch
                or request["destination_id"] != destination or not run_timestamp(request["run_id"])
                or not isinstance(request["manifest_sha256"], str)
                or not re.fullmatch(r"[0-9a-f]{64}", request["manifest_sha256"])):
            return None
        ledger.append(f"backups/{destination}/{request['run_id']}", request["manifest_sha256"].encode("ascii"))
    except (OSError, ValueError, BackupError, RecursionError):
        return None
    return b"ok\n"


def handler(ledger, token, epoch, backup_token, destination, *, require_anchor_epoch=False):
    expected = ("Bearer " + token).encode("ascii")
    expected_backup = ("Bearer " + backup_token).encode("ascii")

    class Append(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(6)
            super().setup()

        def log_message(self, _format, *_args):
            # Do not log request paths, headers, or marked subjects.
            return

        def authorized(self, credential=expected):
            return hmac.compare_digest(self.headers.get("Authorization", "").encode(), credential)

        def reply(self, status, payload=b"", media="text/plain"):
            self.send_response(status)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Content-Type", media)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            if self.path != "/health":
                self.reply(404)
                return
            status = {"status": "ok"}
            if self.authorized():
                status["epoch"] = epoch
            self.reply(200, json.dumps(status).encode(), "application/json")

        def do_POST(self):
            if self.path not in {"/append", "/anchor"}:
                self.reply(404)
                return
            is_anchor = self.path == "/anchor"
            if not self.authorized(expected_backup if is_anchor else expected):
                self.reply(403)
                return
            lengths = self.headers.get_all("Content-Length") or []
            if (len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,4}", lengths[0])
                    or not 0 < int(lengths[0]) <= 2048 or self.headers.get("Transfer-Encoding")):
                self.reply(413)
                return
            try:
                data = self.rfile.read(int(lengths[0]))
            except OSError:
                self.reply(400)
                return
            if len(data) != int(lengths[0]):
                self.reply(400)
                return
            if is_anchor:
                acknowledgement = anchor_request(ledger, data, destination,
                                                 epoch=epoch if require_anchor_epoch else None)
            else:
                acknowledgement = handle_request(ledger, data)
            if acknowledgement != b"ok\n":
                self.reply(503)
                return
            self.reply(200, acknowledgement)

    return Append


class PrivateServer(HTTPServer):
    address_family = socket.AF_INET6


def main():
    try:
        token, epoch, backup_token, destination = config(os.environ)
        environment = os.environ["APP_ENV"]
        ledger = Ledger.configured(environment)
        # Startup health is available only once this identity demonstrates a
        # durable append in the same independent, locked environment ledger.
        ledger.append("railway-ready", (environment + "-append-v1").encode("ascii"))
        writer = handler(ledger, token, epoch, backup_token, destination,
                         require_anchor_epoch=environment == "production")
        with PrivateServer(("::", 8080), writer) as server:
            server.serve_forever()
    except (ValueError, BackupError, OSError):
        raise SystemExit("The private Railway ledger could not start") from None


if __name__ == "__main__":
    main()
