import hashlib
import io
import json
import subprocess
import sys
import tarfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops"))
import railway_staging_backup as worker


NOW = datetime(2026, 12, 24, 22, 0, tzinfo=timezone.utc)
STAMP = "20261224T220000Z"
PREFIX = f"staging/railway/{STAMP}"
ENV = {
    "APP_ENV": "staging", "RAILWAY_PROJECT_ID": worker.PROJECT,
    "RAILWAY_ENVIRONMENT_ID": worker.ENVIRONMENT, "RAILWAY_SERVICE_ID": worker.SERVICE,
    "RAILWAY_GIT_COMMIT_SHA": "a" * 40, "RAILWAY_STAGING_BACKUP_TOKEN": "x" * 43,
    "RAILWAY_STAGING_BACKUP_ENABLED": "1", "BACKUP_R2_ACCOUNT_ID": "c" * 32, "BACKUP_BUCKET": "fixture-backups",
    "BACKUP_ACCESS_KEY_ID": "fictional-id", "BACKUP_SECRET_ACCESS_KEY": "fictional-secret",
    "BACKUP_AGE_RECIPIENT": "age1" + "a" * 58, "BACKUP_RETENTION_DAYS": "30",
    "PGHOST": "postgres.railway.internal", "PGPORT": "5432", "PGDATABASE": "epic_stocks_rehearsal_197_2",
    "PGUSER": "postgres", "PGPASSWORD": "fictional-db-password", "JWT_SECRET": "z" * 40,
    "KEY_ENCRYPTION_KEY": "b" * 64, "UNSUBSCRIBE_SECRET": "fixture-unsubscribe",
}


class RailwayBackupTests(unittest.TestCase):
    def setUp(self):
        self.store = Mock()
        self.store.list.return_value = []
        self.store._request.return_value = None, None, Mock()
        self.constructor = self.enterContext(patch.object(worker.backup, "Store", return_value=self.store))
        self.trace = Mock()
        self.trace.attach_mock(self.store, "storage")
        self.dump = self.enterContext(patch.object(worker.backup, "encrypted_dump", side_effect=self.fixture_dump))
        self.keys = self.enterContext(patch.object(worker.archive.subprocess, "run", side_effect=self.fixture_keys))
        self.anchor = self.enterContext(patch.object(worker, "anchor_run"))
        self.trace.attach_mock(self.anchor, "anchor")
        self.prune = self.enterContext(patch.object(worker.backup, "prune", return_value=(0, NOW.isoformat())))
        self.enterContext(patch.object(worker.backup, "complete_runs", return_value=[STAMP]))
        self.report = self.enterContext(patch.object(worker.status, "record"))

    def fixture_dump(self, command, recipient, path):
        self.assertIn("--dbname=epic_stocks_rehearsal_197_2", command)
        self.assertNotIn(ENV["PGPASSWORD"], command)
        self.assertEqual(recipient, ENV["BACKUP_AGE_RECIPIENT"])
        for table in worker.backup.EXCLUDED_TABLES:
            self.assertIn(f"--exclude-table-data=public.{table}", command)
        path.write_bytes(b"encrypted fictional dump")
        return 23

    def fixture_keys(self, command, **options):
        self.assertEqual(command, ["age", "-r", ENV["BACKUP_AGE_RECIPIENT"]])
        with tarfile.open(fileobj=io.BytesIO(options["input"])) as archive:
            self.assertEqual(archive.extractfile("key_encryption_key").read(), ENV["KEY_ENCRYPTION_KEY"].encode())
            self.assertEqual(archive.extractfile("jwt_secret").read(), ENV["JWT_SECRET"].encode())
            self.assertTrue(all(entry.isfile() and entry.mode == 0o600 for entry in archive))
        return subprocess.CompletedProcess(command, 0, stdout=b"encrypted fictional keys")

    def test_staging_archive_is_encrypted_and_anchored_before_becoming_visible(self):
        self.assertEqual(worker.run(ENV, NOW), STAMP)
        self.assertEqual([call[0] for call in self.trace.mock_calls],
                         ["storage.list", "storage._request", "storage.verify", "storage._request", "storage.verify",
                          "anchor", "storage._request", "storage.verify"])
        for request in self.store._request.call_args_list:
            self.assertEqual(request.kwargs["extra"], {"if-none-match": "*"})
        path = self.store._request.call_args.args[1]
        manifest = self.store._request.call_args.kwargs["body"]
        self.assertEqual(path, f"{PREFIX}/manifest.json")
        self.assertEqual(self.anchor.call_args.args[3], manifest)
        doc = json.loads(manifest)
        self.assertEqual((doc["source"], doc["postgres_major"]), ("railway", 18))
        self.assertEqual(doc["secret_files"], ["jwt_secret", "key_encryption_key", "unsubscribe_secret"])
        self.assertEqual(doc["database_encrypted_sha256"], hashlib.sha256(b"encrypted fictional dump").hexdigest())
        self.assertNotIn(ENV["JWT_SECRET"].encode(), manifest)
        self.prune.assert_called_once_with(self.store, "staging", NOW, 30, source="railway")
        receipt = self.report.call_args.args[2]
        self.assertTrue(receipt["last_success_ledger_anchored"])
        self.assertEqual(receipt["inventory"]["runs"], [STAMP])
        self.assertEqual(receipt["last_result"], "success")

    def test_invalid_destination_disabled_service_and_duplicate_run_refuse_writes(self):
        for changes in ({"APP_ENV": "production"}, {"RAILWAY_SERVICE_ID": "other"}, {"PGHOST": "outside.invalid"},
                        {"PGDATABASE": "postgres"}):
            with self.subTest(changes=changes), self.assertRaises(worker.backup.BackupError):
                worker.run({**ENV, **changes}, NOW)
        self.assertIsNone(worker.run({**ENV, "RAILWAY_STAGING_BACKUP_ENABLED": "0"}, NOW))
        self.constructor.assert_not_called()
        self.store.list.return_value = [f"{PREFIX}/manifest.json"]
        with self.assertRaisesRegex(worker.backup.BackupError, "already exists"):
            worker.run(ENV, NOW)
        self.dump.assert_not_called()

    def test_unanchored_backup_keeps_the_manifest_unpublished(self):
        self.anchor.side_effect = worker.backup.BackupError("private writer unavailable")
        with self.assertRaises(worker.backup.BackupError):
            worker.run(ENV, NOW)
        files = [request.args[1] for request in self.store._request.call_args_list]
        self.assertEqual(files, [f"{PREFIX}/database.dump.age", f"{PREFIX}/secrets.tar.age"])
        self.prune.assert_not_called()
        receipt = self.report.call_args.args[2]
        self.assertEqual(receipt["last_result"], "failed")
        self.assertNotIn("last_success_ledger_anchored", receipt)

    def test_simultaneous_worker_cannot_replace_archive_after_its_initial_listing(self):
        self.store._request.side_effect = worker.backup.BackupError("conditional upload refused")
        with self.assertRaisesRegex(worker.backup.BackupError, "conditional upload refused"):
            worker.run(ENV, NOW)
        self.store._request.assert_called_once()
        self.anchor.assert_not_called()
        self.prune.assert_not_called()
