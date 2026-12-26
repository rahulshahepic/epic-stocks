"""Bounded, stdlib-only contract between the admin app and the host recovery worker.

The app can request an isolated test or prepare a recovery candidate. It cannot choose a host path, storage
endpoint, command, database, or cutover destination. The offline age identity
is sealed in the browser to a short-lived host key; never include plaintext.
"""
import base64
import binascii
import re
from datetime import timedelta

from services.backup_protocol import destination_id, revision, run_timestamp, safe_inventory, timestamp

REQUEST = "recovery-request.json"
STATUS = "recovery.json"
RAILWAY_RESTORE_REQUEST = "railway-restore-request.json"
RAILWAY_RESTORE_STATUS = "railway-restore.json"
VERSION = 1
ENVIRONMENTS = {"staging", "production"}
JOB_STATES = {"queued", "checking", "restoring", "verifying", "succeeded", "awaiting_approval", "cutover", "recovered", "rolled_back", "railway_verified", "failed"}
MODES = ("test", "recover", "railway")
ERRORS = {"expired", "invalid_request", "destination_changed", "archive_failed",
          "key_failed", "candidate_failed", "interrupted", "unavailable", "ledger_unverified", "rollback_failed",
          "railway_worker_unavailable", "railway_transfer_failed", "railway_restore_failed"}
HEX_32 = re.compile(r"^[0-9a-f]{32}$")
HEX_64 = re.compile(r"^[0-9a-f]{64}$")
CHALLENGE_TTL = timedelta(minutes=10)


class Refusal(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _hex(value, pattern):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _base64(value, size=None):
    if not isinstance(value, str) or len(value) > 1024:
        return None
    try:
        result = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        return None
    if not result or base64.b64encode(result).decode("ascii") != value:
        return None
    return result if size is None or len(result) == size else None


def fixture_destination(settings):
    return revision({"staging_test_fixture": destination_id(settings)})


def validate_request(value, environment, *, allow_production_railway=False):
    if (not isinstance(value, dict)
            or set(value) - {"mode", "source"} != {"version", "environment", "run_id", "destination_id",
                              "challenge_id", "sealed_identity"}
            or value.get("mode", "test") not in MODES
            or (value.get("mode") == "railway" and environment != "staging"
                and not (environment == "production" and allow_production_railway))
            or ("source" in value and (value["source"] != "fixture"
                or environment != "staging" or value.get("mode", "test") != "test"))
            or type(value["version"]) is not int or value["version"] != VERSION
            or environment not in ENVIRONMENTS or value["environment"] != environment
            or not run_timestamp(value["run_id"]) or not _hex(value["destination_id"], HEX_64)
            or not _hex(value["challenge_id"], HEX_32)
            or not _base64(value["sealed_identity"], 256)):
        raise ValueError("Invalid sealed recovery request")
    return {key: value[key] for key in value}


def safe_challenge(value, now):
    if not isinstance(value, dict):
        return None
    expires = timestamp(value.get("expires_at"))
    public = _base64(value.get("public_key"))
    # A 2048-bit RSA SubjectPublicKeyInfo from OpenSSL is 294 bytes.
    if (not _hex(value.get("id"), HEX_32) or not public or len(public) != 294
            or not expires or not timedelta(0) < expires - now <= CHALLENGE_TTL):
        return None
    return {"id": value["id"], "public_key": value["public_key"],
            "expires_at": expires.isoformat()}


def safe_job(value):
    if not isinstance(value, dict):
        return None
    updated = timestamp(value.get("updated_at"))
    state, error = value.get("state"), value.get("error")
    if (not _hex(value.get("id"), HEX_32) or not run_timestamp(value.get("run_id"))
            or not _hex(value.get("destination_id"), HEX_64)
            or not isinstance(state, str) or state not in JOB_STATES or not updated
            or (error is not None and (not isinstance(error, str) or error not in ERRORS))
            or (state == "failed") != (error is not None)):
        return None
    return {"id": value["id"], "run_id": value["run_id"],
            "mode": value["mode"] if value.get("mode") in MODES else "test",
            **({"source": "fixture"} if value.get("source") == "fixture" else {}),
            "destination_id": value["destination_id"], "state": state,
            "updated_at": updated.isoformat(), "error": error}


def safe_status(value, environment, now):
    if (not isinstance(value, dict) or environment not in ENVIRONMENTS
            or value.get("environment") != environment or value.get("version") != VERSION):
        return None
    checked = timestamp(value.get("collected_at"))
    if not checked or not timedelta(seconds=-30) <= now - checked <= timedelta(minutes=3):
        return None
    inventory = safe_inventory(value.get("fixture_inventory")) if environment == "staging" else None
    if inventory and now - timestamp(inventory["observed_at_utc"]) > timedelta(minutes=6):
        inventory = None
    job = safe_job(value.get("job"))
    if environment != "staging" and job and job["mode"] == "railway":
        job = None
    return {"environment": environment, "fixture_inventory": inventory,
            "recover_available": value.get("recover_available") is True,
            "railway_available": environment == "staging" and value.get("railway_available") is True,
            "challenge": safe_challenge(value.get("challenge"), now),
            "job": job, "collected_at": checked.isoformat()}


def safe_railway_restore_status(value, destination, now):
    if (not isinstance(value, dict) or value.get("version") != VERSION
            or value.get("environment") != "production" or not _hex(destination, HEX_64)
            or value.get("destination_id") != destination):
        return None
    checked = timestamp(value.get("collected_at"))
    if not checked or not timedelta(seconds=-30) <= now - checked <= timedelta(minutes=3):
        return None
    job = safe_job(value.get("job"))
    if job and (job["mode"] != "railway" or job["destination_id"] != destination or job.get("source")
                or job["state"] not in {"queued", "checking", "railway_verified", "failed"}):
        return None
    return {"version": VERSION, "environment": "production", "destination_id": destination,
            "challenge": safe_challenge(value.get("challenge"), now), "job": job,
            "collected_at": checked.isoformat()}
