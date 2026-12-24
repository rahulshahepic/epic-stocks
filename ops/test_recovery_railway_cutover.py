"""Staging-only cutover and interruption regression tests."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from railway_staging_cutover import CANONICAL, JOURNAL, WEB, RehearsalError, cutover
from recovery_worker import atomic_json
from services.backup_protocol import read_json


SHA = "a" * 40
EPOCH = "b" * 32


class StagingCutoverTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        self.folder = Path(scratch.name)
        self.hold = self.folder / "source-held"
        self.journal = self.folder / JOURNAL
        self.addCleanup(patch.stopall)
        self.freeze = patch("railway_staging_cutover.source.maintenance").start()
        patch("railway_staging_cutover.source.require_open_site").start()
        patch("railway_staging_cutover.source.compose", return_value=EPOCH.encode()).start()
        patch("railway_staging_cutover.command").start()
        patch("railway_staging_cutover.railway_config", return_value=("worker", "staging-token", self.folder)).start()
        patch("railway_staging_cutover.backup._commit", return_value=SHA).start()
        self.scope = patch("railway_staging_cutover.verify_worker").start()
        patch("railway_staging_cutover.railway", return_value={"service": {"id": WEB, "name": "web"}}).start()
        self.health = patch("railway_staging_cutover.health", return_value=False).start()
        self.target = patch("railway_staging_cutover.set_worker_variables").start()
        self.deploy = patch("railway_staging_cutover.deploy_web").start()

    def invoke(self, phase):
        return cutover(SHA, phase, {"RECOVERY_LEDGER_EPOCH": EPOCH}, self.folder, self.hold)

    def available_rehearsal(self):
        atomic_json(self.folder / "railway-verified.json", {
            "version": 1, "environment": "staging", "commit": SHA, "job_id": "a" * 32,
        })

    def test_scope_is_checked_before_touching_the_source(self):
        self.scope.side_effect = RehearsalError("wrong environment")
        with self.assertRaisesRegex(RehearsalError, "wrong environment"):
            self.invoke("prepare")
        self.freeze.assert_not_called()
        self.target.assert_not_called()
        self.assertFalse(self.hold.exists())

    def test_failed_final_copy_reopens_the_source(self):
        self.available_rehearsal()
        with patch("railway_staging_cutover.final_copy", side_effect=RehearsalError("different data")):
            with self.assertRaisesRegex(RehearsalError, "different data"):
                self.invoke("prepare")
        self.assertEqual([c.args for c in self.freeze.call_args_list], [(True,), (False,)])
        self.assertFalse(self.hold.exists())
        self.assertFalse(self.journal.exists())
        self.target.assert_not_called()

    def test_canonical_probe_precedes_activation_and_abort_stays_closed_after_writes(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "prepared", "commit": SHA, "database": "scratch"})
        with self.assertRaisesRegex(RehearsalError, "canonical staging hostname"):
            self.invoke("activate")
        self.target.assert_not_called()
        self.health.assert_called_once_with(CANONICAL, SHA)
        self.health.return_value = True
        self.deploy.side_effect = RehearsalError("interrupted deployment")
        with self.assertRaisesRegex(RehearsalError, "interrupted deployment"):
            self.invoke("activate")
        self.assertTrue(self.hold.exists())
        self.assertEqual(read_json(self.journal)["phase"], "activating")
        with self.assertRaisesRegex(RehearsalError, "No prepared staging move"):
            self.invoke("abort")
        self.freeze.assert_not_called()
        self.deploy.side_effect = None
        self.invoke("activate")
        self.assertEqual(read_json(self.journal)["phase"], "live")
        self.assertTrue(self.hold.exists())
