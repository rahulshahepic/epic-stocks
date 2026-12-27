import json
import subprocess
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops"))
import railway_backup_status as worker
from services.backup_protocol import backup_state, destination_id, railway_snapshot, revision


SETTINGS = {"version": 1, "environment": "production", "enabled": True, "account_id": "a" * 32,
            "bucket": "fictional-backups", "recipient": "age1" + "a" * 58, "retention_days": 30}
ENV = {"PGHOST": "postgres.railway.internal", "PGPORT": "5432", "PGDATABASE": "fixture",
       "PGUSER": "fixture", "PGPASSWORD": "fictional-password", "PGHOSTADDR": "192.0.2.1",
       "BACKUP_SECRET_ACCESS_KEY": "fictional-storage-secret"}


class RailwayStatusTests(unittest.TestCase):
    def test_report_is_bounded_and_private(self):
        fields = {"last_result": "success", "last_success_run": "20261227T000000Z",
                  "last_success_utc": datetime.now(timezone.utc).isoformat(), "last_success_ledger_anchored": True}
        with patch.object(worker.subprocess, "run") as run:
            worker.record(ENV, SETTINGS, fields)
        args, kwargs = run.call_args
        payload = json.loads(next(arg.removeprefix("--set=payload=") for arg in args[0] if arg.startswith("--set=payload=")))
        self.assertEqual(payload["backup_destination_id"], destination_id(SETTINGS))
        self.assertEqual(payload["settings_revision"], revision(SETTINGS))
        self.assertNotIn(ENV["PGPASSWORD"], str(args))
        self.assertNotIn("PGHOSTADDR", kwargs["env"])
        self.assertNotIn("BACKUP_SECRET_ACCESS_KEY", kwargs["env"])
        self.assertEqual(kwargs["env"]["PGSSLMODE"], "require")
        self.assertIn("ON CONFLICT (key)", kwargs["input"])
        self.assertIn("system_settings.value::jsonb || EXCLUDED.value::jsonb", kwargs["input"])
        self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
        with patch.object(worker.subprocess, "run", side_effect=subprocess.TimeoutExpired("psql", 25)):
            worker.record(ENV, SETTINGS, fields)  # Reporting failure cannot invalidate a completed archive.

    def test_fresh_stale_wrong_environment_and_future_reports(self):
        now = datetime.now(timezone.utc)
        base = {"source": "railway", "environment": "production", "settings": SETTINGS,
                "settings_revision": revision(SETTINGS), "backup_destination_id": destination_id(SETTINGS),
                "last_result": "success", "last_success_run": "20261227T000000Z",
                "last_success_ledger_anchored": True}
        for age, expected in [(timedelta(hours=1), "succeeded"), (timedelta(hours=27), "overdue")]:
            observed = (now - age).isoformat()
            raw = json.dumps({**base, "collected_at_utc": observed, "last_success_utc": observed})
            result, _ = railway_snapshot(raw, "production", now)
            self.assertEqual(backup_state(result, now), expected)
            self.assertEqual(railway_snapshot(raw, "staging", now), (None, None))
        for bad in [{"collected_at_utc": (now + timedelta(hours=1)).isoformat()},
                    {"backup_destination_id": "b" * 64}, {"source": "vps"}]:
            raw = json.dumps({**base, "collected_at_utc": now.isoformat(), **bad})
            self.assertEqual(railway_snapshot(raw, "production", now), (None, None))


if __name__ == "__main__":
    unittest.main()
