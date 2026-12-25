"""Client for the staging-only private Railway deletion ledger writer."""
import http.client
import json
import os
import re


ENVIRONMENT_ID = "63ab966c-ebbd-4d19-b695-c76642c7059b"
WEB_SERVICE_ID = "636871ae-f36d-48b4-8475-fcc1f498a227"
LEDGER_HOST = "staging-deletion-ledger.railway.internal"
LEDGER_PORT = 8080
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")


def is_staging_web(environ=None):
    env = os.environ if environ is None else environ
    return (env.get("APP_ENV"), env.get("RAILWAY_ENVIRONMENT_ID"), env.get("RAILWAY_SERVICE_ID")) == (
        "staging", ENVIRONMENT_ID, WEB_SERVICE_ID,
    )


def _call(method, path, payload=None):
    token = os.getenv("RAILWAY_STAGING_LEDGER_TOKEN", "")
    if not is_staging_web() or not TOKEN.fullmatch(token):
        raise OSError("Private staging ledger is unavailable")
    connection = http.client.HTTPConnection(LEDGER_HOST, LEDGER_PORT, timeout=8)
    try:
        connection.request(method, path, body=payload, headers={
            "Authorization": "Bearer " + token, "Content-Type": "application/json",
        })
        response = connection.getresponse()
        if response.status != 200:
            raise OSError("Private staging ledger refused the request")
        result = response.read(129)
        if len(result) > 128:
            raise OSError("Invalid private staging ledger response")
        return result
    except http.client.HTTPException:
        raise OSError("Private staging ledger is unavailable") from None
    finally:
        connection.close()


def retain(entry):
    if _call("POST", "/append", json.dumps(entry).encode() + b"\n") != b"ok\n":
        raise OSError("No durable erasure acknowledgement")


def ready_for_epoch(epoch):
    if not isinstance(epoch, str) or not re.fullmatch(r"[0-9a-f]{32}", epoch):
        return False
    try:
        return json.loads(_call("GET", "/health")) == {"status": "ok", "epoch": epoch}
    except (ValueError, OSError):
        return False
