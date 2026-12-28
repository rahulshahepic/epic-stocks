"""Periodic encrypted backups for the enrolled private Railway production database."""
import os
from datetime import datetime, timezone
import re
import subprocess
from xml.etree.ElementTree import ParseError

import backup_database as backup
import railway_backup_archive as archive
import railway_backup_status as status


PROJECT = "073aed40-7c2d-4dd8-808e-54735da1ac26"
ENVIRONMENT = "3598448d-b8a5-4644-b7c5-7678393cc6c9"
SERVICE = "2abb3bac-1006-4902-9299-74276cbc0854"
LEDGER_HOST = "production-deletion-ledger.railway.internal"


def inputs(env):
    expected = {
        "APP_ENV": "production", "RAILWAY_PROJECT_ID": PROJECT, "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT,
        "RAILWAY_SERVICE_ID": SERVICE, "PGHOST": "postgres.railway.internal", "PGPORT": "5432",
    }
    database = env.get("PGDATABASE", "")
    if (any(env.get(name) != value for name, value in expected.items())
            or not re.fullmatch(r"(?!postgres$|template[01]$)[a-z_][a-z0-9_]{0,62}", database)
            or not re.fullmatch(r"[a-f0-9]{40}", env.get("RAILWAY_GIT_COMMIT_SHA", ""))
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", env.get("RAILWAY_PRODUCTION_BACKUP_TOKEN", ""))
            or not re.fullmatch(r"[a-f0-9]{32}", env.get("RECOVERY_LEDGER_EPOCH", ""))
            or not env.get("PGUSER") or not env.get("PGPASSWORD")):
        raise backup.BackupError("Wrong production backup service or missing private database or ledger settings")
    return archive.storage(env, "production")


def anchor_run(env, stamp, settings, manifest):
    archive.anchor_manifest(LEDGER_HOST, env["RAILWAY_PRODUCTION_BACKUP_TOKEN"], stamp, settings, manifest,
                            epoch=env["RECOVERY_LEDGER_EPOCH"])


def run(env=os.environ, now=None):
    if env.get("RAILWAY_PRODUCTION_BACKUP_ENABLED") != "1":
        return None
    settings, config = inputs(env)
    started = now or datetime.now(timezone.utc)
    try:
        return archive.publish(env, settings, config, anchor_run, now=started, epoch=env["RECOVERY_LEDGER_EPOCH"],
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
        raise SystemExit("Railway production R2 backup did not complete") from None
    if finished:
        print(f"Railway production R2 backup anchored: {finished}.")
