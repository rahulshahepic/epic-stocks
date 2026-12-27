"""Publish non-secret backup receipts to the same private database as Admin.

The encrypted archive and independently anchored manifest remain authoritative.
A reporting failure must never replace, delete or invalidate an archive.
"""
import json
import os
import subprocess
from datetime import datetime, timezone

from services.backup_protocol import RAILWAY_STATUS_KEY, destination_id, revision

# Keep the last successful receipt on a later failed run, but never combine
# receipts from a different destination or accept older concurrent reports.
UPSERT = f"""
INSERT INTO public.system_settings (key, value)
VALUES ('{RAILWAY_STATUS_KEY}', :'payload')
ON CONFLICT (key) DO UPDATE SET value = CASE
    WHEN system_settings.value::jsonb->>'backup_destination_id' =
         EXCLUDED.value::jsonb->>'backup_destination_id'
    THEN (system_settings.value::jsonb || EXCLUDED.value::jsonb)::text
    ELSE EXCLUDED.value END
WHERE system_settings.value::jsonb->>'last_attempt_utc' <=
      EXCLUDED.value::jsonb->>'last_attempt_utc';
"""


def record(env, settings, fields):
    # The caller has validated the enrolled service and private database.
    # Only literal, bounded metadata assembled by the worker crosses this boundary.
    payload = {
        "source": "railway", "environment": settings["environment"],
        "collected_at_utc": datetime.now(timezone.utc).isoformat(),
        "settings": settings, "settings_revision": revision(settings),
        "backup_destination_id": destination_id(settings), "configured": True,
        "credentials_configured": True, "enabled": True, **fields,
    }
    connection = {"PATH": os.getenv("PATH", os.defpath), "PGSSLMODE": "require",
                  "PGCONNECT_TIMEOUT": "10"}
    connection.update({name: env[name] for name in
                       ("PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD")})
    try:
        subprocess.run(
            ["psql", "--no-psqlrc", "--no-password", "--quiet", "--set=ON_ERROR_STOP=1",
             "--set=payload=" + json.dumps(payload, separators=(",", ":"))],
            input=UPSERT, text=True, env=connection, check=True, timeout=25,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError):
        print("Railway backup status publication unavailable.")
