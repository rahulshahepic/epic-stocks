"""Private append-only Railway writer for the existing locked staging ledger."""
import hmac
import json
import os
import re
import socket
from http.server import BaseHTTPRequestHandler, HTTPServer

from backup_database import BackupError
from recovery_ledger import Ledger, handle_request


PROJECT = "75826cc1-c4ec-48d6-823a-328195cdd422"
ENVIRONMENT = "63ab966c-ebbd-4d19-b695-c76642c7059b"
SERVICE = "0520571c-41ed-4340-ac3c-10e9b328b111"


def config(env):
    expected = {
        "APP_ENV": "staging", "RAILWAY_PROJECT_ID": PROJECT,
        "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT, "RAILWAY_SERVICE_ID": SERVICE,
    }
    token = env.get("RAILWAY_STAGING_LEDGER_TOKEN", "")
    epoch = env.get("RECOVERY_LEDGER_EPOCH", "")
    if (any(env.get(name) != value for name, value in expected.items())
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token) or not re.fullmatch(r"[0-9a-f]{32}", epoch)):
        raise ValueError("The staging ledger service configuration is unavailable")
    return token, epoch


def handler(ledger, token, epoch):
    expected = ("Bearer " + token).encode("ascii")

    class Append(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(6)
            super().setup()

        def log_message(self, _format, *_args):
            # Do not log request paths, headers, or marked subjects.
            return

        def authorized(self):
            return hmac.compare_digest(self.headers.get("Authorization", "").encode(), expected)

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
            if not self.authorized():
                self.reply(403)
                return
            if self.path != "/append":
                self.reply(404)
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
        token, epoch = config(os.environ)
        ledger = Ledger.configured("staging")
        # Startup health is available only once this identity demonstrates a
        # durable append in the same independent, locked staging ledger.
        ledger.append("railway-ready", b"staging-append-v1")
        with PrivateServer(("::", 8080), handler(ledger, token, epoch)) as server:
            server.serve_forever()
    except (ValueError, BackupError, OSError):
        raise SystemExit("The private Railway staging ledger could not start") from None


if __name__ == "__main__":
    main()
