"""Guard and namespace regression tests for the disposable recovery drill."""
import hashlib
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
import unittest
from unittest.mock import patch

from recovery_drill import DrillStore, LocalStore, checked_key, publish_fixture, revision, validate_runner, BUCKET
import backup_database as backup
from recovery_worker import RecoveryStore
from services.recovery_protocol import fixture_destination
from services.backup_protocol import destination_id, revision as settings_revision, safe_inventory
from services import backup_admin
from services.tombstone_protocol import read_entries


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


class FixturePublisherTests(unittest.TestCase):
    def test_publish_uses_only_fictional_namespace_and_reads_back_bundle(self):
        recipient = "age1" + "q" * 58
        env = {"BACKUP_R2_ACCOUNT_ID": "a" * 32, "BACKUP_ACCESS_KEY_ID": "fixture",
               "BACKUP_SECRET_ACCESS_KEY": "fixture"}
        for override in ("", "explicit-fixture-bucket"):
            with self.subTest(bucket=override), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                store = LocalStore(root / "objects")
                bucket = override or BUCKET
                store.put_bytes("staging/20260101T000000Z/manifest.json", b"ordinary backup")
                target = fixture_destination({"environment": "staging", "account_id": env["BACKUP_R2_ACCOUNT_ID"],
                                              "bucket": bucket, "recipient": recipient})
                prefix = f"recovery-fixtures/{target}/staging/"
                buckets = set()

                def dump(_cmd, key, path):
                    self.assertEqual(key, recipient)
                    path.write_bytes(b"fictional ciphertext")
                    return 5

                def put_file(source, key, path, digest):
                    buckets.add(source.bucket)
                    store.put_file(key, path, digest)

                with patch("recovery_drill.assert_users") as assert_users, \
                     patch.object(backup, "encrypted_dump", side_effect=dump), \
                     patch.object(backup, "encrypted_secrets", return_value=(b"fictional encrypted secrets", [])), \
                     patch.object(RecoveryStore, "put_file", put_file), \
                     patch.object(RecoveryStore, "put_bytes", lambda _, *args: store.put_bytes(*args)), \
                     patch.object(RecoveryStore, "list", lambda _, key: store.list(key)), \
                     patch.object(RecoveryStore, "download", lambda _, *args: store.download(*args)):
                    publish_fixture(root, root, env, recipient, override)
                    assert_users.assert_called_once()
                self.assertEqual(buckets, {bucket})
                self.assertEqual(len(store.list(prefix)), 3)
                self.assertEqual(len(store.list("staging/")), 1)
                self.assertEqual((root / "published-fixture-readback/database.dump.age").read_bytes(),
                                 b"fictional ciphertext")

    def test_missing_recipient_skips_and_invalid_publication_fails(self):
        with patch("recovery_drill.assert_users") as assert_users:
            publish_fixture(None, None, {}, "")
            assert_users.assert_not_called()
        env = {"BACKUP_R2_ACCOUNT_ID": "a" * 32, "BACKUP_ACCESS_KEY_ID": "fixture",
               "BACKUP_SECRET_ACCESS_KEY": "fixture"}
        for status, runs in (
            ({"last_result": "failed", "prune_error": None}, ["unused"]),
            ({"last_result": "success", "prune_error": "storage failure"}, ["unused"]),
            ({"last_result": "success", "prune_error": None}, []),
        ):
            with self.subTest(status=status), patch("recovery_drill.assert_users"), \
                 patch("recovery_drill.read_status", return_value=status), patch.object(backup, "run"), \
                 patch.object(backup, "complete_runs", return_value=runs), patch.object(backup, "fetch") as fetch:
                with self.assertRaisesRegex(ValueError, "publication failed"):
                    publish_fixture(Path("."), Path("."), env, "age1" + "q" * 58)
                fetch.assert_not_called()


class RecoveryMetadataTests(unittest.TestCase):
    def test_inventory_and_exact_bundle_integrity(self):
        now = datetime(2026, 11, 7, 3, 20, tzinfo=timezone.utc)
        run = now.strftime(backup.STAMP_FORMAT)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = LocalStore(root / "objects")
            database = b"fictional database ciphertext"
            secrets = b"fictional secrets ciphertext"
            manifest = {"environment": "staging", "format": 1, "created_at_utc": now.isoformat(),
                        "database_encrypted_sha256": hashlib.sha256(database).hexdigest(),
                        "secrets_encrypted_sha256": hashlib.sha256(secrets).hexdigest()}
            for name, data in (("manifest.json", json.dumps(manifest).encode()),
                               ("database.dump.age", database), ("secrets.tar.age", secrets)):
                store.put_bytes(f"staging/{run}/{name}", data)
                store.put_bytes(f"production/{run}/{name}", data)  # separate environment
                store.put_bytes(f"staging/20261131T032000Z/{name}", data)  # impossible date
            store.put_bytes("staging/20261108T032000Z/manifest.json", b"partial")
            self.assertEqual(backup.complete_runs(store, "staging"), [run])
            dest = root / "candidate"
            backup.fetch(store, "staging", run, dest)
            self.assertEqual((dest / "database.dump.age").read_bytes(), database)
            store.put_bytes(f"staging/{run}/database.dump.age", b"corrupt")
            with self.assertRaises(backup.BackupError):
                backup.fetch(store, "staging", run, root / "bad")
            self.assertFalse((root / "bad").exists())
            with self.assertRaises(backup.BackupError):
                backup.fetch(store, "production", run, root / "bad")
            with self.assertRaises(backup.BackupError):
                backup.fetch(store, "staging", "latest", root / "bad")

    def test_host_upload_publishes_inventory_only_after_complete_listing(self):
        now = datetime(2026, 11, 7, 3, 20, tzinfo=timezone.utc)
        env = {"BACKUP_BUCKET": "fixture-backups", "BACKUP_R2_ACCOUNT_ID": "a" * 32,
               "BACKUP_ACCESS_KEY_ID": "fixture", "BACKUP_SECRET_ACCESS_KEY": "fixture",
               "BACKUP_AGE_RECIPIENT": "age1" + "q" * 58}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = LocalStore(root / "objects")
            status = root / "status.json"

            def dump(command, recipient, path):
                path.write_bytes(b"fictional ciphertext")
                return 5

            with patch.object(backup, "Store", return_value=store), \
                    patch.object(backup, "encrypted_dump", side_effect=dump), \
                    patch.object(backup, "encrypted_secrets", return_value=(b"fictional", [])):
                backup.run("staging", root, status, env=env, now=now, cmd=["unused"])
                first = json.loads(status.read_text())
                self.assertEqual(first["inventory"]["runs"], [now.strftime(backup.STAMP_FORMAT)])
                backup.run("staging", root, status, env=env, now=now + timedelta(days=1), cmd=["unused"])
                second = json.loads(status.read_text())
                self.assertEqual(second["inventory"]["runs"], [
                    (now + timedelta(days=1)).strftime(backup.STAMP_FORMAT), now.strftime(backup.STAMP_FORMAT)])
                with patch.object(backup, "complete_runs", side_effect=OSError("fixture unavailable")):
                    backup.run("staging", root, status, env=env, now=now + timedelta(days=2), cmd=["unused"])
                third = json.loads(status.read_text())
                self.assertEqual(third["last_result"], "success")
                self.assertIsNone(third["inventory"])

    def test_inventory_rejects_invalid_and_unbounded_metadata(self):
        now = datetime(2026, 11, 7, 3, 20, tzinfo=timezone.utc)
        run = now.strftime(backup.STAMP_FORMAT)
        old = (now - timedelta(days=1)).strftime(backup.STAMP_FORMAT)
        value = {"observed_at_utc": now.isoformat(), "destination_id": "a" * 64,
                 "runs": [run, old], "truncated": False}
        self.assertEqual(safe_inventory(value), value)
        for change in ({"runs": [old, run]}, {"runs": [run, run]},
                       {"runs": [run, "private"]}, {"runs": ["20261131T032000Z"]},
                       {"runs": [(now + timedelta(days=1)).strftime(backup.STAMP_FORMAT)]},
                       {"runs": [run] * 101}, {"destination_id": "secret"},
                       {"truncated": True}):
            with self.subTest(change=change):
                self.assertIsNone(safe_inventory({**value, **change}))

    def test_admin_inventory_current_destination_and_exact_confirmation(self):
        now = datetime.now(timezone.utc)
        latest = now.strftime(backup.STAMP_FORMAT)
        older = (now - timedelta(days=1)).strftime(backup.STAMP_FORMAT)
        settings = {"version": 1, "environment": "staging", "account_id": "a" * 32,
                    "bucket": "fixture-backups", "recipient": "age1" + "q" * 58,
                    "retention_days": 30, "enabled": True}
        target = destination_id(settings)
        inventory = {"observed_at_utc": now.isoformat(), "destination_id": target,
                     "runs": [latest, older], "truncated": False}
        observed = {"environment": "staging", "last_result": "success",
                    "last_success_utc": now.isoformat(), "last_success_run": latest,
                    "backup_destination_id": target, "settings": settings,
                    "settings_revision": settings_revision(settings), "inventory": inventory}
        with tempfile.TemporaryDirectory() as folder:
            snapshot = Path(folder) / "host.json"
            with patch.dict(os.environ, {"APP_ENV": "staging", "BACKUP_SETTINGS_DIR": folder,
                                         "DIAGNOSTICS_HOST_FILE": str(snapshot)}):
                def publish():
                    snapshot.write_text(json.dumps({"environment": "staging",
                                                       "collected_at_utc": now.isoformat(), "backup": observed}))
                publish()
                self.assertEqual(backup_admin.status()["restore_inventory"], inventory)
                self.assertEqual(backup_admin.record_restore(older)["restore_test"]["run_id"], older)
                observed["inventory"] = {**inventory, "destination_id": "f" * 64}
                publish()
                self.assertIsNone(backup_admin.status()["restore_inventory"])
                with self.assertRaises(ValueError):
                    backup_admin.record_restore(older)

    def test_verified_ledger_refuses_missing_changed_and_symlink(self):
        document = b'{"version":1,"entries":[]}'
        digest = hashlib.sha256(document).hexdigest()
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "candidate-ledger"
            self.assertEqual(read_entries(path), [])
            with self.assertRaises(ValueError):
                read_entries(path, expected_sha256=digest)
            path.write_bytes(document + b" ")
            with self.assertRaises(ValueError):
                read_entries(path, expected_sha256=digest)
            path.write_bytes(document)
            self.assertEqual(read_entries(path, expected_sha256=digest), [])
            path.rename(path.with_suffix(".real"))
            path.symlink_to(path.with_suffix(".real"))
            with self.assertRaises(OSError):
                read_entries(path, expected_sha256=digest)


if __name__ == "__main__":
    unittest.main()
