"""Private append-only Railway writer for the existing locked staging ledger."""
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


def config(env):
    expected = {
        "APP_ENV": "staging", "RAILWAY_PROJECT_ID": PROJECT,
        "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT, "RAILWAY_SERVICE_ID": SERVICE,
    }
    token = env.get("RAILWAY_STAGING_LEDGER_TOKEN", "")
    backup_token = env.get("RAILWAY_STAGING_BACKUP_TOKEN", "")
    destination = env.get("BACKUP_DESTINATION_ID", "")
    epoch = env.get("RECOVERY_LEDGER_EPOCH", "")
    if (any(env.get(name) != value for name, value in expected.items())
            or not all(re.fullmatch(r"[A-Za-z0-9_-]{43}", credential) for credential in (token, backup_token))
            or token == backup_token or not re.fullmatch(r"[0-9a-f]{64}", destination)
            or not re.fullmatch(r"[0-9a-f]{32}", epoch)):
        raise ValueError("The staging ledger service configuration is unavailable")
    return token, epoch, backup_token, destination


def anchor_request(ledger, data, destination):
    try:
        request = json.loads(data)
        if (not isinstance(request, dict)
                or set(request) != {"run_id", "destination_id", "manifest_sha256"}
                or request["destination_id"] != destination or not run_timestamp(request["run_id"])
                or not isinstance(request["manifest_sha256"], str)
                or not re.fullmatch(r"[0-9a-f]{64}", request["manifest_sha256"])):
            return None
        ledger.append(f"backups/{destination}/{request['run_id']}", request["manifest_sha256"].encode("ascii"))
    except (OSError, ValueError, BackupError, RecursionError):
        return None
    return b"ok\n"


def handler(ledger, token, epoch, backup_token, destination):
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
            acknowledgement = anchor_request(ledger, data, destination) if is_anchor else handle_request(ledger, data)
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
        ledger = Ledger.configured("staging")
        # Startup health is available only once this identity demonstrates a
        # durable append in the same independent, locked staging ledger.
        ledger.append("railway-ready", b"staging-append-v1")
        with PrivateServer(("::", 8080), handler(ledger, token, epoch, backup_token, destination)) as server:
            server.serve_forever()
    except (ValueError, BackupError, OSError):
        raise SystemExit("The private Railway staging ledger could not start") from None


if __name__ == "__main__":
    main()
