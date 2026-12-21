"""Exercise retention, manifest provenance, and atomic credential updates."""
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from backup_database import BackupError
import recovery_cutover as cut
import recovery_worker as worker
from recovery_cutover import cleanup_retained, cutover, finish, update_env
from recovery_drill import LockedFixtureStore
from recovery_ledger import Ledger, handle_request


RUN = "20261220T031700Z"
DESTINATION = "a" * 64
MANIFEST = b'{"fixture":true}'
ENTRY = {
    "subject_hash": "b" * 64,
    "account_created_at": "2026-11-10T04:00:00+00:00",
    "deleted_at": "2026-12-20T04:00:00+00:00",
}


class LedgerTests(unittest.TestCase):
    def setUp(self):
        self.store = LockedFixtureStore()
        self.ledger = Ledger(self.store, "staging/test/")

    def test_lost_host_uses_independent_anchor_and_entries(self):
        self.ledger.anchor(RUN, DESTINATION, MANIFEST)
        self.ledger.record(ENTRY)
        self.ledger.record(ENTRY)
        recreated_host = Ledger(self.store, "staging/test/")
        self.assertEqual(json.loads(recreated_host.verified_entries(RUN, DESTINATION, MANIFEST))["entries"],
                         [ENTRY])
        with self.assertRaises(BackupError):
            recreated_host.verified_entries(RUN, DESTINATION, b"Different manifest")

    def test_unlocked_bucket_refuses_deletions_and_recovery(self):
        self.ledger.anchor(RUN, DESTINATION, MANIFEST)
        self.store.locked = False
        with self.assertRaises(BackupError):
            self.ledger.record(ENTRY)
        with self.assertRaises(BackupError):
            self.ledger.verified_entries(RUN, DESTINATION, MANIFEST)

    def test_missing_anchor_and_corrupt_entry_refused(self):
        with self.assertRaises(BackupError):
            self.ledger.verified_entries(RUN, DESTINATION, MANIFEST)
        self.ledger.anchor(RUN, DESTINATION, MANIFEST)
        self.ledger.record(ENTRY)
        [key] = self.store.list("staging/test/deletions/")
        self.store.objects[key] = b"{}"
        with self.assertRaises(BackupError):
            self.ledger.verified_entries(RUN, DESTINATION, MANIFEST)

    def test_key_switch_replaces_duplicates_and_preserves_other_settings(self):
        with tempfile.TemporaryDirectory() as temp:
            env = Path(temp) / ".env"
            env.write_text("SETTING=retained\nKEY_ENCRYPTION_KEY=one\nKEY_ENCRYPTION_KEY=two\n")
            update_env(env, {"KEY_ENCRYPTION_KEY": b"a" * 64, "JWT_SECRET": b"b" * 64})
            self.assertEqual(env.read_bytes().splitlines(),
                             [b"SETTING=retained", b"KEY_ENCRYPTION_KEY=" + b"a" * 64,
                              b"JWT_SECRET=" + b"b" * 64])
            self.assertEqual(env.stat().st_mode & 0o777, 0o600)

    def test_socket_handler_only_acks_bounded_valid_durable_entries(self):
        self.assertEqual(handle_request(self.ledger, json.dumps(ENTRY).encode() + b"\n"), b"ok\n")
        before = dict(self.store.objects)
        for requested in (b"{}", b"not-json\n", b"{}\n", b"x" * 2049 + b"\n"):
            with self.subTest(requested=requested[:20]):
                self.assertIsNone(handle_request(self.ledger, requested))
                self.assertEqual(self.store.objects, before)
        self.store.locked = False
        different = {**ENTRY, "subject_hash": "d" * 64}
        self.assertIsNone(handle_request(self.ledger, json.dumps(different).encode() + b"\n"))


class CutoverJournalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.deploy = self.root / "deploy"
        (self.deploy / ".secrets").mkdir(parents=True)
        self.public = self.root / "public.json"
        self.job = "c" * 32
        self.state = {"version": 1, "environment": "staging", "job": {
            "id": self.job, "run_id": RUN, "destination_id": DESTINATION,
            "state": "awaiting_approval", "error": None,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }}
        worker.atomic_json(self.root / "state.json", self.state)
        (self.root / worker.PENDING).mkdir()

    def journal(self, *, ready=True, committed=False):
        journal = self.root / worker.JOURNAL
        journal.mkdir()
        worker.atomic_bytes(journal / "env", b"OLD=1\n")
        worker.atomic_bytes(journal / "key_encryption_key", b"a" * 64)
        worker.atomic_bytes(journal / "jwt_secret", b"b" * 64)
        if ready:
            worker.atomic_bytes(journal / "ready", b"1")
        if committed:
            worker.atomic_bytes(journal / "committed", b"1")
        return journal

    def host_patches(self):
        return patch.multiple(cut, maintenance=lambda active: None,
                              pause_services=lambda: None, restart_app=lambda: None)

    def test_finish_retains_previous_database_until_explicit_cleanup(self):
        journal = self.journal(committed=True)
        with patch.object(worker, "command"), patch.object(worker, "cleanup"):
            finish(self.root, journal, self.job)
        retained = self.root / (cut.RETAINED_PREFIX + self.job + ".json")
        value = json.loads(retained.read_text())
        self.assertEqual(value["database"], "before_" + self.job)
        self.assertEqual(value["environment"], "staging")
        self.assertFalse(journal.exists())
        with patch.object(cut, "sql") as sql_call:
            cleanup_retained("staging", self.job, self.root)
        sql_call.assert_called_once_with(f'DROP DATABASE IF EXISTS "before_{self.job}"')
        self.assertFalse(retained.exists())

    def test_ready_journal_resumes_rollback_and_restores_all_credentials(self):
        self.journal()
        (self.deploy / ".env").write_text("NEW=1\n")
        (self.deploy / ".secrets/key_encryption_key").write_bytes(b"c" * 64)
        (self.deploy / ".secrets/jwt_secret").write_bytes(b"d" * 64)

        def fake_sql(statement, capture=False):
            if capture:
                return ("before_" + self.job + "\nvesting\n").encode()
            return None

        with self.host_patches(), patch.object(cut, "sql", side_effect=fake_sql), \
                patch.object(worker, "command"), patch.object(worker, "cleanup"):
            cutover("staging", self.job, self.deploy, directory=self.root, public=self.public)
        self.assertEqual((self.deploy / ".env").read_bytes(), b"OLD=1\n")
        self.assertEqual((self.deploy / ".secrets/key_encryption_key").read_bytes(), b"a" * 64)
        self.assertEqual((self.deploy / ".secrets/jwt_secret").read_bytes(), b"b" * 64)
        self.assertEqual(json.loads(self.public.read_text())["job"]["state"], "rolled_back")
        self.assertFalse((self.root / worker.JOURNAL).exists())

    def test_committed_journal_finalises_without_rollback_and_keeps_database(self):
        journal = self.journal(committed=True)
        with patch.object(cut, "rollback") as rollback_call, patch.object(worker, "command"), \
                patch.object(worker, "cleanup"):
            cutover("staging", self.job, self.deploy, directory=self.root, public=self.public)
        rollback_call.assert_not_called()
        self.assertFalse(journal.exists())
        self.assertTrue((self.root / (cut.RETAINED_PREFIX + self.job + ".json")).exists())
        self.assertEqual(json.loads(self.public.read_text())["job"]["state"], "recovered")

    def test_incomplete_journal_is_discarded_before_state_validation(self):
        journal = self.journal(ready=False)
        self.state["job"]["state"] = "failed"
        worker.atomic_json(self.root / "state.json", self.state)
        with self.assertRaises(ValueError):
            cutover("staging", self.job, self.deploy, directory=self.root, public=self.public)
        self.assertFalse(journal.exists())

    def test_failed_resumed_rollback_reports_failure_and_keeps_guard(self):
        journal = self.journal()
        with patch.object(cut, "rollback", side_effect=RuntimeError("fixture")):
            with self.assertRaises(worker.Refusal):
                cutover("staging", self.job, self.deploy, directory=self.root, public=self.public)
        result = json.loads(self.public.read_text())
        self.assertEqual(result["job"]["state"], "failed")
        self.assertEqual(result["job"]["error"], "rollback_failed")
        self.assertTrue(journal.exists())
