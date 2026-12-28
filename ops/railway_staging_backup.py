"""One encrypted off-site staging backup from the private Railway database."""
import os
from datetime import datetime, timezone
import re
import subprocess
from xml.etree.ElementTree import ParseError

import backup_database as backup
import railway_backup_archive as archive
import railway_backup_status as status


PROJECT = "75826cc1-c4ec-48d6-823a-328195cdd422"
ENVIRONMENT = "63ab966c-ebbd-4d19-b695-c76642c7059b"
SERVICE = "856b8676-f81a-4ea6-b665-2e2bb48ab4e4"
LEDGER_HOST = "staging-deletion-ledger.railway.internal"
LEDGER_PORT = 8080


def inputs(env):
    expected = {
        "APP_ENV": "staging", "RAILWAY_PROJECT_ID": PROJECT, "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT,
        "RAILWAY_SERVICE_ID": SERVICE, "PGHOST": "postgres.railway.internal", "PGPORT": "5432",
    }
    if (any(env.get(key) != value for key, value in expected.items())
            or not re.fullmatch(r"epic_stocks_rehearsal_[0-9]{1,20}_[0-9]{1,5}", env.get("PGDATABASE", ""))
            or not re.fullmatch(r"[0-9a-f]{40}", env.get("RAILWAY_GIT_COMMIT_SHA", ""))
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", env.get("RAILWAY_STAGING_BACKUP_TOKEN", ""))
            or not env.get("PGUSER") or not env.get("PGPASSWORD")):
        raise backup.BackupError("Wrong staging backup service or missing private database settings")
    return archive.storage(env, "staging")


def anchor_run(env, stamp, settings, manifest):
    archive.anchor_manifest(LEDGER_HOST, env["RAILWAY_STAGING_BACKUP_TOKEN"], stamp, settings, manifest, port=LEDGER_PORT)


def run(env=os.environ, now=None):
    if env.get("RAILWAY_STAGING_BACKUP_ENABLED") != "1":
        return None
    settings, config = inputs(env)
    started = now or datetime.now(timezone.utc)
    try:
        return archive.publish(env, settings, config, anchor_run, now=started,
                               report=lambda fields: status.record(env, settings, fields))
    except (backup.BackupError, ValueError, OSError, ParseError, subprocess.SubprocessError):
        status.record(env, settings, {"last_attempt_utc": started.isoformat(), "last_result": "failed",
                                      "last_run": started.strftime(backup.STAMP_FORMAT), "inventory": None,
                                      "error": "The host backup job reported an error. Check its service journal."})
        raise


if __name__ == "__main__":
    os.umask(0o077)
    try:
        finished = run()
    except (backup.BackupError, ValueError, OSError, ParseError, subprocess.SubprocessError):
        raise SystemExit("Railway staging R2 backup did not complete") from None
    if finished:
        print(f"Railway staging R2 backup anchored: {finished}.")
