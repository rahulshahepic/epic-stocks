"""Exercise retention, manifest provenance, and atomic credential updates."""
import json
import tempfile
import unittest
from pathlib import Path

from backup_database import BackupError
from recovery_cutover import update_env
from recovery_drill import LockedFixtureStore
from recovery_ledger import Ledger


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
