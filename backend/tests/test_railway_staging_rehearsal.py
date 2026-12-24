import importlib.util
import json
import os
import subprocess
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("railway_staging_rehearsal", ROOT / "ops/railway_staging_rehearsal.py")
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)

ENV = {
    "GITHUB_REPOSITORY": "rahulshahepic/epic-stocks",
    "GITHUB_REF": "refs/heads/staging",
    "GITHUB_ACTOR": "rahulshahepic",
    "GITHUB_RUN_ID": "12345",
    "GITHUB_RUN_ATTEMPT": "1",
    "STAGING_DEPLOY_PATH": "/opt/epic-stocks",
    "STAGING_VPS_HOST": "vps.example.invalid",
    "STAGING_VPS_USER": "deploy",
    "RAILWAY_STAGING_DB_SSH_USER": "synthetic-db-instance",
    "STAGING_SSH_DIRECTORY": "/tmp/synthetic-ssh",
}


class RailwayStagingRehearsalTests(unittest.TestCase):
    def test_other_repositories_branches_and_actors_stop_before_ssh(self):
        for key, value in [
            ("GITHUB_REPOSITORY", "somewhere/else"),
            ("GITHUB_REF", "refs/heads/main"),
            ("GITHUB_ACTOR", "other"),
            ("STAGING_DEPLOY_PATH", "/opt/a;id"),
            ("RAILWAY_STAGING_DB_SSH_USER", "option@elsewhere"),
        ]:
            with self.subTest(key=key), patch.object(migration, "check") as check:
                with self.assertRaises(migration.RehearsalError):
                    migration.rehearse({**ENV, key: value})
                check.assert_not_called()

    def test_restore_targets_an_unused_database_after_validating_both_endpoints(self):
        with patch.object(migration, "check", side_effect=[None, b"snapshot", None, b"snapshot", b"snapshot"]) as check:
            with patch.object(migration, "restore_stream") as copy:
                result = migration.rehearse(ENV)
        self.assertEqual(result, "epic_stocks_rehearsal_12345_1")
        self.assertIn("SELECT 1", check.call_args_list[0].args[0][-1])
        self.assertIn("APP_ENV=staging", check.call_args_list[1].args[0][-1])
        self.assertIn("createdb --template=template0 -- epic_stocks_rehearsal_12345_1", check.call_args_list[2].args[0][-1])
        source, target = copy.call_args.args
        self.assertIn("StrictHostKeyChecking=yes", source)
        self.assertIn("StrictHostKeyChecking=yes", target)
        self.assertIn("pg_dump -Fc", source[-1])
        self.assertIn(migration.DATABASE_SERVICE_ID, target[-1])
        self.assertIn("--single-transaction", target[-1])
        self.assertNotIn("--clean", target[-1])
        self.assertNotIn("--dbname=railway", target[-1])

    def test_source_writes_and_target_discrepancies_each_fail_parity(self):
        for after, restore, expected in [
            (b"changed", b"before", "changed during the copy"),
            (b"before", b"wrong", "did not match"),
        ]:
            with self.subTest(expected=expected):
                with patch.object(migration, "check", side_effect=[None, b"before", None, after, restore]):
                    with patch.object(migration, "restore_stream"):
                        with self.assertRaisesRegex(migration.RehearsalError, expected):
                            migration.rehearse(ENV)

    def test_real_pipe_passes_bytes_and_detects_failure_at_either_end(self):
        import sys

        producer = [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'PGDMP synthetic')"]
        restore = [sys.executable, "-c", "import sys; sys.exit(sys.stdin.buffer.read() != b'PGDMP synthetic')"]
        migration.restore_stream(producer, restore)
        for source, destination in [(producer, ["false"]), (["false"], restore)]:
            with self.assertRaisesRegex(migration.RehearsalError, "transactional restore failed"):
                migration.restore_stream(source, destination)

    def test_failed_ssh_never_surfaces_remote_error_text(self):
        with patch.object(migration.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"secret")):
            with self.assertRaisesRegex(migration.RehearsalError, r"^Staging rehearsal stopped at source identity\.$"):
                migration.check(["ssh"], "source identity", capture=True)

    def test_workflow_is_staging_and_owner_only(self):
        workflow = (ROOT / ".github/workflows/railway-staging-db-rehearsal.yml").read_text()
        self.assertIn("push:\n    branches: [staging]\n    paths:", workflow)
        self.assertIn("  workflow_dispatch:\n", workflow)
        self.assertIn("github.ref == 'refs/heads/staging'", workflow)
        self.assertIn("github.actor == 'rahulshahepic'", workflow)
        self.assertIn("github.triggering_actor == 'rahulshahepic'", workflow)
        self.assertIn("environment: staging", workflow)
        self.assertNotIn("upload-artifact", workflow)

    @unittest.skipUnless(os.getenv("TEST_POSTGRES_URL"), "requires the disposable CI Postgres service")
    def test_postgres_fingerprint_detects_row_changes_without_publishing_values(self):
        import psycopg2
        from psycopg2 import sql

        schema = f"rehearsal_test_{uuid.uuid4().hex}"
        with psycopg2.connect(os.environ["TEST_POSTGRES_URL"]) as conn, conn.cursor() as cursor:
            cursor.execute(sql.SQL("CREATE SCHEMA {};").format(sql.Identifier(schema)))
            fixture = sql.Identifier(schema, "oauth_fixture")
            cursor.execute(sql.SQL("CREATE TABLE {} (id serial PRIMARY KEY, value text NOT NULL);").format(fixture))
            cursor.execute(sql.SQL("INSERT INTO {} (value) VALUES (%s);").format(fixture), ("fictional grant",))
            cursor.execute(migration.FINGERPRINT_SQL)
            before = [json.loads(row[0]) for row in cursor.fetchall()]
            row_before = next(item for item in before if item[:2] == [schema, "oauth_fixture"])
            self.assertRegex(row_before[2], r"^[0-9a-f]{64}$")
            self.assertTrue(any(item[:2] == [schema, "oauth_fixture_id_seq"] for item in before))
            cursor.execute(sql.SQL("UPDATE {} SET value = %s;").format(fixture), ("fictional change",))
            cursor.execute(migration.FINGERPRINT_SQL)
            after = [json.loads(row[0]) for row in cursor.fetchall()]
            row_after = next(item for item in after if item[:2] == [schema, "oauth_fixture"])
            self.assertNotEqual(row_before, row_after)
            self.assertNotIn("fictional", repr(row_after))
            conn.rollback()


if __name__ == "__main__":
    unittest.main()
