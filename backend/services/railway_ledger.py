"""Client for the separately enrolled private Railway deletion ledger writers."""
import http.client
import json
import os
import re

from scaffold.railway_production import is_production_web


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


def is_railway_web(environ=None):
    return is_staging_web(environ) or is_production_web(environ)


def _call(method, path, payload=None):
    production = is_production_web()
    token_name = "RAILWAY_PRODUCTION_LEDGER_TOKEN" if production else "RAILWAY_STAGING_LEDGER_TOKEN"
    host = "production-deletion-ledger.railway.internal" if production else LEDGER_HOST
    token = os.getenv(token_name, "")
    if not is_railway_web() or not TOKEN.fullmatch(token):
        raise OSError("Private Railway ledger is unavailable")
    connection = http.client.HTTPConnection(host, LEDGER_PORT, timeout=8)
    try:
        connection.request(method, path, body=payload, headers={
            "Authorization": "Bearer " + token, "Content-Type": "application/json",
        })
        response = connection.getresponse()
        if response.status != 200:
            raise OSError("Private Railway ledger refused the request")
        result = response.read(129)
        if len(result) > 128:
            raise OSError("Invalid private Railway ledger response")
        return result
    except http.client.HTTPException:
        raise OSError("Private Railway ledger is unavailable") from None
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
