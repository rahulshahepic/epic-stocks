"""Guard and namespace regression tests for the disposable recovery drill."""
import tempfile
from pathlib import Path
import unittest

from recovery_drill import DrillStore, LocalStore, checked_key, revision, validate_runner


class RecoveryGuardTests(unittest.TestCase):
    def setUp(self):
        self.env = {
            "GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted",
            "GITHUB_REF": "refs/heads/staging", "GITHUB_EVENT_NAME": "push",
            "GITHUB_SHA": "a" * 40, "RECOVERY_PREVIOUS_SHA": "b" * 40,
        }

    def test_runner_and_r2_guards(self):
        validate_runner(self.env, "r2")
        for change in (
            {"RUNNER_ENVIRONMENT": "self-hosted"},
            {"GITHUB_REF": "refs/heads/main"},
            {"GITHUB_EVENT_NAME": "pull_request"},
            {"RECOVERY_PREVIOUS_SHA": "main"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_runner({**self.env, **change}, "r2")
        validate_runner({**self.env, "GITHUB_EVENT_NAME": "pull_request"}, "local")

    def test_revision_requires_one_head(self):
        self.assertEqual(revision("a123 (head)\n"), "a123")
        for output in ("", "a (head)\nb (head)", "a (branchpoint)"):
            with self.assertRaises(ValueError):
                revision(output)

    def test_namespace_cleanup_preserves_other_runs_and_real_backups(self):
        with tempfile.TemporaryDirectory() as folder:
            store = LocalStore(Path(folder))
            store.put_bytes("staging/20260101T000000Z/manifest.json", b"real")
            store.put_bytes("drills/2-1/staging/20260102T000000Z/manifest.json", b"other")
            drill = DrillStore(store, "1-1")
            drill.put_bytes("staging/20260103T000000Z/manifest.json", b"fixture")
            self.assertEqual(drill.list("staging/"), ["staging/20260103T000000Z/manifest.json"])
            for invalid in ("../../staging/x", "/staging/x", "staging/../x", "a//b"):
                with self.assertRaises(ValueError):
                    checked_key(invalid)
            with self.assertRaises(ValueError):
                DrillStore(store, "../staging")
            drill.cleanup()
            self.assertEqual(set(store.list("")), {
                "staging/20260101T000000Z/manifest.json",
                "drills/2-1/staging/20260102T000000Z/manifest.json",
            })

    def test_unexpected_listing_fails_closed(self):
        class BadStore:
            def list(self, prefix):
                return ["staging/real/manifest.json"]
        with self.assertRaises(ValueError):
            DrillStore(BadStore(), "1-1").cleanup()


if __name__ == "__main__":
    unittest.main()
