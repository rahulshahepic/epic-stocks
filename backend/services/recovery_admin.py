"""Admin's restricted, atomic handoff for an isolated recovery test."""
import os
from datetime import datetime, timezone
from pathlib import Path

from services import backup_admin
from services.backup_protocol import read_json
from services.recovery_protocol import REQUEST, STATUS, fixture_destination, safe_status, validate_request


def status():
    now = datetime.now(timezone.utc)
    folder = Path(os.getenv("DIAGNOSTICS_HOST_FILE", "/run/epic-stocks-diagnostics/host.json")).parent
    try:
        current = safe_status(read_json(folder / STATUS), backup_admin.environment(), now)
    except (OSError, ValueError, TypeError):
        current = None
    backups = backup_admin.status()
    inventory = backups["restore_inventory"]
    fixture = current["fixture_inventory"] if current else None
    settings = backups["settings"]
    fixture_target = (fixture_destination({**settings, "environment": "staging"})
                      if backup_admin.environment() == "staging" and settings["enabled"] else None)
    if fixture and fixture["destination_id"] != fixture_target:
        fixture = None
    if current and current["job"]:
        # Keep a completed test bound to its original destination; do not
        # present it as proof for a different backup key or bucket.
        target = (fixture_target if current["job"].get("source") == "fixture"
                  else (inventory or {}).get("destination_id"))
        if current["job"]["destination_id"] != target:
            current["job"] = None
    return {"environment": backup_admin.environment(), "inventory": inventory, "fixture_inventory": fixture,
            "worker": current, "controls_available": backups["controls_available"]}


def request_test(document):
    request = validate_request(document, backup_admin.environment())
    with backup_admin.locked() as folder:
        current = status()
        inventory = current["fixture_inventory" if request.get("source") == "fixture" else "inventory"]
        worker = current["worker"]
        if (not inventory or request["destination_id"] != inventory["destination_id"]
                or request["run_id"] not in inventory["runs"]):
            raise ValueError("Refresh and select an exact retained backup run")
        challenge = worker["challenge"] if worker else None
        if worker and request.get("mode") == "recover" and not worker["recover_available"]:
            raise ValueError("Independent recovery storage is unavailable")
        if request.get("mode") == "railway" and (not worker or not worker["railway_available"]):
            raise ValueError("Railway staging restore is unavailable")
        if not challenge or request["challenge_id"] != challenge["id"]:
            raise ValueError("Recovery key submission expired. Refresh and try again.")
        if worker["job"] and worker["job"]["state"] in {"queued", "checking", "restoring", "verifying", "awaiting_approval", "cutover"}:
            raise FileExistsError("A restore test is already running")
        path = folder / REQUEST
        try:
            previous = read_json(path)
            if previous.get("challenge_id") == challenge["id"]:
                raise FileExistsError("This recovery key submission was already used")
        except FileNotFoundError:
            pass
        backup_admin.write_json(path, request)
    return {"queued": True, "job_id": challenge["id"], "run_id": request["run_id"]}
