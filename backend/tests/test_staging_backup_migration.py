"""Staging backup evidence never treats historical recovery as MCP continuity."""
import copy
import json
import os
import subprocess
import sys
import unittest
import uuid
from pathlib import Path
from datetime import datetime, timezone
from types import SimpleNamespace
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "ops"))
import staging_backup_migration as migration  # noqa: E402
import backup_database as backup  # noqa: E402
from services import backup_admin  # noqa: E402
from services.backup_protocol import destination_id, revision, safe_status  # noqa: E402


def sample_output(changed=None, omitted=None, excluded=None):
    tables = sorted(migration.REQUIRED_TABLES | set(migration.EXCLUDED_TABLES))
    rows = [
        ["public", table, "b" * 64 if table == changed else "a" * 64]
        for table in tables if table != omitted
    ]
    counts = dict.fromkeys(migration.EXCLUDED_TABLES, 0) | dict.fromkeys(migration.OAUTH_TABLES, 2)
    if excluded:
        counts[excluded] = 1
    return "\n".join(json.dumps(row) for row in [*rows, counts]).encode()


class MigrationEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.snapshot = migration.parse_snapshot(sample_output())
        self.source = {**self.snapshot, "keys": [b"synthetic-jwt-digest", b"synthetic-kek-digest"]}
        self.names = list(migration.KEY_FILES)

    def manifest(self):
        return {"environment": "staging", "format": 1, "secret_files": self.names,
                "staging_migration": migration.assess(self.source, self.source, self.names, anchored=True)}

    def test_candidate_matches_restored_database_without_secret_hashes(self):
        manifest = self.manifest()
        self.assertEqual(manifest["staging_migration"]["state"], "candidate")
        self.assertNotIn("synthetic", json.dumps(manifest))
        self.assertNotIn("keys", manifest["staging_migration"]["snapshot"])
        migration.verify_backup_parity(manifest, self.snapshot)
        # Each OAuth table, account state and redirect policy is part of parity.
        for table in sorted(migration.REQUIRED_TABLES):
            with self.subTest(table=table), self.assertRaises(migration.MigrationRefusal):
                migration.verify_backup_parity(manifest, migration.parse_snapshot(sample_output(changed=table)))

    def test_rejects_a_restore_that_revokes_or_loses_a_connector(self):
        target = copy.deepcopy(self.snapshot)
        target["oauth_rows"]["oauth_grants"] = 0
        with self.assertRaises(migration.MigrationRefusal):
            migration.verify_backup_parity(self.manifest(), target)
        for table in migration.OAUTH_TABLES:
            with self.subTest(table=table), self.assertRaises(migration.MigrationRefusal):
                migration.parse_snapshot(sample_output(omitted=table))

    def test_excluded_data_blocks_backup_only_migration_but_not_backup(self):
        for table in migration.EXCLUDED_TABLES:
            with self.subTest(table=table):
                source = {**migration.parse_snapshot(sample_output(excluded=table)), "keys": self.source["keys"]}
                result = migration.assess(source, source, self.names, anchored=True)
                self.assertEqual(result["state"], "excluded_data")
                self.assertEqual(result["excluded_tables"], [table])
                self.assertNotIn("snapshot", result)
                with self.assertRaises(migration.MigrationRefusal):
                    migration.verify_backup_parity({**self.manifest(), "staging_migration": result}, self.snapshot)

    def test_refuses_moving_source_changed_signing_key_missing_archive_key_or_ledger(self):
        for before, after, names, anchored, expected in (
            (None, self.source, self.names, True, "probe_unavailable"),
            (self.source, {**self.source, "database_sha256": "c" * 64}, self.names, True, "source_changed"),
            (self.source, {**self.source, "keys": [b"different"]}, self.names, True, "source_changed"),
            ({**self.source, "keys": None}, {**self.source, "keys": None}, self.names, True, "keys_missing"),
            (self.source, self.source, ["key_encryption_key"], True, "keys_missing"),
            (self.source, self.source, self.names, False, "ledger_unverified"),
        ):
            with self.subTest(expected=expected):
                result = migration.assess(before, after, names, anchored=anchored)
                self.assertEqual(result["state"], expected)
                self.assertNotIn("snapshot", result)

    def test_rejects_legacy_production_or_malformed_manifest(self):
        manifest = self.manifest()
        for alternative in (
            {"environment": "staging", "format": 1},
            {**manifest, "environment": "production"},
            {**manifest, "format": True},
            {**manifest, "secret_files": ["key_encryption_key"]},
            {**manifest, "secret_files": [None, {}]},
        ):
            with self.subTest(alternative=alternative), self.assertRaises(migration.MigrationRefusal):
                migration.verify_backup_parity(alternative, self.snapshot)

    def test_source_probe_is_staging_only_and_reads_fixed_database(self):
        with TemporaryDirectory() as temp:
            path = Path(temp)
            (path / ".env").write_text("APP_ENV=production\nDOMAIN=epic-stocks.com\n")
            with patch.object(migration.subprocess, "run") as command:
                self.assertIsNone(migration.source_snapshot(path))
                command.assert_not_called()
            (path / ".env").write_text("APP_ENV=staging\nDOMAIN=staging.epic-stocks.com\n")
            (path / ".secrets").mkdir()
            for name in migration.KEY_FILES:
                (path / ".secrets" / name).write_text("a" * 64)
            with patch.object(migration.subprocess, "run", return_value=subprocess.CompletedProcess(
                [], 0, stdout=sample_output(),
            )) as command:
                snapshot = migration.source_snapshot(path)
                self.assertEqual(snapshot["database_sha256"], self.snapshot["database_sha256"])
                self.assertIn("vesting", command.call_args.args[0])
                self.assertIn("READ ONLY", command.call_args.args[0][-1])
                self.assertTrue(command.call_args.kwargs["capture_output"])
            with patch.object(migration.subprocess, "run", side_effect=subprocess.CalledProcessError(
                1, ["psql"], stderr=b"fictional private data",
            )):
                self.assertIsNone(migration.source_snapshot(path))

    def test_source_probe_detects_each_rotated_key_and_refuses_invalid_files(self):
        with TemporaryDirectory() as temp:
            path = Path(temp)
            (path / ".env").write_text("APP_ENV=staging\nDOMAIN=staging.epic-stocks.com\n")
            secrets = path / ".secrets"
            secrets.mkdir()
            originals = {"jwt_secret": b"x" * 64, "key_encryption_key": b"a" * 64}
            for name, content in originals.items():
                (secrets / name).write_bytes(content)
            with patch.object(migration.subprocess, "run", return_value=subprocess.CompletedProcess(
                [], 0, stdout=sample_output(),
            )):
                baseline = migration.source_snapshot(path)
                self.assertEqual(migration.assess(baseline, baseline, self.names, anchored=True)["state"],
                                 "candidate")
                for name in originals:
                    with self.subTest(rotated=name):
                        key_file = secrets / name
                        key_file.write_bytes(b"b" * 64)
                        changed = migration.source_snapshot(path)
                        self.assertNotEqual(changed["keys"], baseline["keys"])
                        self.assertEqual(changed["database_sha256"], baseline["database_sha256"])
                        self.assertEqual(migration.assess(
                            baseline, changed, self.names, anchored=True)["state"], "source_changed")
                        key_file.write_bytes(originals[name])
                key_file = secrets / "key_encryption_key"
                target = path / "valid-key"
                target.write_bytes(originals[key_file.name])
                for case in ("missing", "symlink", "short", "non-hex"):
                    with self.subTest(invalid=case):
                        key_file.unlink(missing_ok=True)
                        if case == "symlink":
                            key_file.symlink_to(target)
                        elif case == "short":
                            key_file.write_bytes(b"a" * 16)
                        elif case == "non-hex":
                            key_file.write_bytes(b"z" * 64)
                        invalid = migration.source_snapshot(path)
                        self.assertIsNone(invalid["keys"])
                        result = migration.assess(invalid, invalid, self.names, anchored=True)
                        self.assertEqual(result["state"], "keys_missing")
                        self.assertNotIn("snapshot", result)

    def test_admin_migration_evidence_requires_current_enabled_destination(self):
        with TemporaryDirectory() as temp:
            folder = Path(temp)
            settings_path = folder / "settings.json"
            snapshot_path = folder / "host.json"
            settings = {"environment": "staging", "version": 1, "enabled": True,
                        "account_id": "a" * 32, "bucket": "test-backup", "retention_days": 30,
                        "recipient": "age1" + "q" * 58}
            now = datetime.now(timezone.utc).isoformat()
            candidate = {
                "environment": "staging", "last_result": "success", "configured": True,
                "last_success_run": "20261224T194541Z", "last_success_utc": now,
                "last_success_ledger_anchored": True, "last_success_migration_state": "candidate",
                "last_success_migration_excluded_tables": [],
            }
            with patch.dict(os.environ, {"APP_ENV": "staging", "BACKUP_SETTINGS_DIR": str(folder),
                                         "DIAGNOSTICS_HOST_FILE": str(snapshot_path)}):
                for case, current, observed_rev, observed_destination, visible in (
                    ("current", settings, revision(settings), destination_id(settings), True),
                    ("wrong destination", settings, revision(settings), "f" * 64, False),
                    ("pending", settings, None, destination_id(settings), False),
                    ("disabled", {**settings, "enabled": False}, revision({**settings, "enabled": False}),
                     destination_id({**settings, "enabled": False}), False),
                    ("invalid settings", {}, revision(settings), destination_id(settings), False),
                ):
                    with self.subTest(case=case):
                        settings_path.write_text(json.dumps(current))
                        snapshot_path.write_text(json.dumps({
                            "environment": "staging", "collected_at_utc": now,
                            "backup": {**candidate, "settings_revision": observed_rev,
                                       "backup_destination_id": observed_destination},
                        }))
                        status = backup_admin.status()["backup"]
                        self.assertEqual(status["last_success_migration_state"], "candidate" if visible else None)
                        self.assertEqual(status["last_success_migration_excluded_tables"], [] if visible else None)

    def test_only_bounded_staging_status_is_visible(self):
        record = {"environment": "staging", "last_success_run": "20261224T194541Z",
                  "last_success_utc": "2026-12-24T19:45:41+00:00",
                  "last_success_ledger_anchored": True, "last_success_migration_state": "candidate",
                  "last_success_migration_excluded_tables": []}
        self.assertEqual(safe_status(record, "staging")["last_success_migration_state"], "candidate")
        for bad in (
            {"last_success_ledger_anchored": False},
            {"last_success_migration_excluded_tables": ["secret text"]},
            {"last_success_migration_state": "fictional private data"},
            {"last_success_run": None},
        ):
            with self.subTest(bad=bad):
                self.assertIsNone(safe_status({**record, **bad}, "staging")["last_success_migration_state"])
        self.assertNotIn("last_success_migration_state", safe_status(
            {**record, "environment": "production"}, "production"))

    def test_backup_publishes_exact_candidate_record_and_safe_status(self):
        now = datetime(2026, 12, 24, 19, 45, 41, tzinfo=timezone.utc)
        env = {
            "BACKUP_R2_ACCOUNT_ID": "a" * 32, "BACKUP_BUCKET": "test-backup",
            "BACKUP_ACCESS_KEY_ID": "fake", "BACKUP_SECRET_ACCESS_KEY": "fake",
            "BACKUP_AGE_RECIPIENT": "age1" + "q" * 58, "RECOVERY_LEDGER_EPOCH": "b" * 32,
        }
        for environment, states, expected in (
            ("staging", [self.source, self.source], "candidate"),
            ("staging", [None, None], "probe_unavailable"),
            ("staging", [self.source, {**self.source, "database_sha256": "c" * 64}], "source_changed"),
            ("production", [], None),
        ):
            with self.subTest(environment=environment, expected=expected), TemporaryDirectory() as temp:
                directory = Path(temp)
                status = directory / "status.json"
                account = Mock()
                ledger = Mock()
                anchor_calls = []
                observed_order = []
                snapshots = iter(states)
                ledger.anchor.side_effect = lambda run, destination, manifest: anchor_calls.append(manifest)

                def probe(path):
                    observed_order.append("probe")
                    return next(snapshots)

                def write_secrets(path, recipient):
                    observed_order.append("secrets")
                    return b"encrypted fictional", self.names

                def write_dump(command, recipient, path):
                    observed_order.append("dump")
                    path.write_bytes(b"fictional encrypted dump")
                    return 123

                with (
                    patch.object(backup, "Store", return_value=account),
                    patch.object(backup, "source_snapshot", side_effect=probe),
                    patch.object(backup, "encrypted_dump", side_effect=write_dump),
                    patch.object(backup, "encrypted_secrets", side_effect=write_secrets),
                    patch.object(backup, "prune", return_value=(0, now.isoformat())),
                    patch.object(backup, "complete_runs", return_value=[now.strftime(backup.STAMP_FORMAT)]),
                    patch.object(backup.subprocess, "run", return_value=SimpleNamespace(
                        returncode=0, stdout=env["RECOVERY_LEDGER_EPOCH"].encode())),
                    patch.dict(sys.modules, {"recovery_ledger": SimpleNamespace(
                        Ledger=SimpleNamespace(configured=lambda environment, config: ledger))}),
                ):
                    backup.run(environment, directory, status, env=env, now=now)
                    expected_order = ["probe", "dump", "secrets", "probe"] if environment == "staging" else [
                        "dump", "secrets"]
                    self.assertEqual(observed_order, expected_order)
                manifest_bytes = account.put_bytes.call_args.args[1]
                self.assertEqual(anchor_calls, [manifest_bytes])
                manifest = json.loads(manifest_bytes)
                observed = safe_status(json.loads(status.read_text()), environment)
                self.assertEqual(observed["last_result"], "success")
                self.assertTrue(observed["last_success_ledger_anchored"])
                if environment == "staging":
                    self.assertEqual(manifest["staging_migration"]["state"], expected)
                    self.assertEqual(observed["last_success_migration_state"], expected)
                    self.assertNotIn("database_sha256", status.read_text())
                else:
                    self.assertNotIn("staging_migration", manifest)
                self.assertNotIn(b"synthetic-jwt-digest", manifest_bytes)

    @unittest.skipUnless(os.getenv("TEST_POSTGRES_URL"), "requires the disposable CI Postgres service")
    def test_real_postgres_fingerprint_detects_oauth_and_session_changes(self):
        import psycopg2
        from psycopg2 import sql
        from psycopg2.extensions import make_dsn

        database = "migration_test_" + uuid.uuid4().hex
        control = psycopg2.connect(os.environ["TEST_POSTGRES_URL"])
        control.autocommit = True
        try:
            with control.cursor() as cursor:
                cursor.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(database)))
            connection = psycopg2.connect(make_dsn(os.environ["TEST_POSTGRES_URL"], dbname=database))
            try:
                with connection.cursor() as cursor:
                    for table in sorted(migration.REQUIRED_TABLES | set(migration.EXCLUDED_TABLES)):
                        cursor.execute(sql.SQL("CREATE TABLE {} (id serial PRIMARY KEY, value text)").format(
                            sql.Identifier(table)))
                    for table in migration.REQUIRED_TABLES:
                        cursor.execute(sql.SQL("INSERT INTO {} (value) VALUES (%s)").format(sql.Identifier(table)),
                                       ("fictional value",))

                    def read():
                        cursor.execute(migration.FINGERPRINT_SQL)
                        rows = [row[0] for row in cursor.fetchall()]
                        cursor.execute(migration.COUNT_SQL)
                        return migration.parse_snapshot("\n".join([*rows, cursor.fetchone()[0]]).encode())

                    original = read()
                    migration.verify_backup_parity(
                        {"environment": "staging", "format": 1, "secret_files": self.names,
                         "staging_migration": migration.assess(
                             {**original, "keys": self.source["keys"]},
                             {**original, "keys": self.source["keys"]}, self.names, anchored=True)},
                        original)
                    cursor.execute("DELETE FROM oauth_grants")
                    changed = read()
                    self.assertNotEqual(original["database_sha256"], changed["database_sha256"])
                    self.assertEqual(changed["oauth_rows"]["oauth_grants"], 0)
                    cursor.execute("UPDATE users SET value='fictional changed session'")
                    self.assertNotEqual(changed["database_sha256"], read()["database_sha256"])
                    cursor.execute("INSERT INTO sensitive_reports (value) VALUES ('fictional excluded')")
                    self.assertEqual(read()["excluded_rows"]["sensitive_reports"], 1)
            finally:
                connection.close()
        finally:
            with control.cursor() as cursor:
                cursor.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(database)))
            control.close()


if __name__ == "__main__":
    unittest.main()
