import hashlib
import importlib.util
import json
import os
import runpy
import subprocess
import sys
import unittest
import uuid
from contextlib import redirect_stdout
from io import BytesIO, StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("railway_staging_rehearsal", ROOT / "ops/railway_staging_rehearsal.py")
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)

ENV = {
    "GITHUB_REPOSITORY": "rahulshahepic/epic-stocks",
    "GITHUB_REF": "refs/heads/staging",
    "GITHUB_ACTOR": "rahulshahepic",
    "GITHUB_TRIGGERING_ACTOR": "rahulshahepic",
    "GITHUB_EVENT_NAME": "workflow_dispatch",
    "GITHUB_RUN_ID": "12345",
    "GITHUB_RUN_ATTEMPT": "1",
    "STAGING_DEPLOY_PATH": "/opt/epic-stocks",
    "STAGING_VPS_HOST": "vps.example.invalid",
    "STAGING_VPS_USER": "deploy",
    "STAGING_SSH_DIRECTORY": "/tmp/synthetic-ssh",
}
SHA = "f" * 40
WORKER = "1" * 36
DISPATCH_ENV = {
    **ENV, "GITHUB_SHA": SHA, "GH_TOKEN": "synthetic", "RAILWAY_REHEARSAL_WORKER_ID": WORKER,
    "RAILWAY_STAGING_DEPLOY_TOKEN": "synthetic", "REHEARSAL_R2_BUCKET": "bucket",
    "REHEARSAL_R2_ENDPOINT": "https://" + "a" * 32 + ".r2.cloudflarestorage.com",
}


class RailwayStagingRehearsalTests(unittest.TestCase):
    def test_host_preflight_identifies_railway_client_and_only_reads_staging(self):
        service = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        inputs = {"RAILWAY_REHEARSAL_WORKER_ID": service, "RAILWAY_STAGING_DEPLOY_TOKEN": "synthetic"}
        answers = [
            {"projectToken": {"projectId": migration.PROJECT_ID, "environmentId": migration.ENVIRONMENT_ID}},
            {"service": {"id": service, "name": migration.WORKER_NAME}},
        ]
        with patch.object(migration.urllib.request, "build_opener") as opener:
            send = opener.return_value.open
            send.side_effect = [BytesIO(json.dumps({"data": data}).encode()) for data in answers]
            self.assertEqual(migration.main(["verify-worker"], inputs),
                             "Verified the staging Railway token scope and private rehearsal worker.")
            opener.assert_called_with(migration.NoRedirect)
            queries = []
            for call in send.call_args_list:
                request, = call.args
                self.assertEqual(request.full_url, migration.RAILWAY_API)
                self.assertEqual(request.get_method(), "POST")
                self.assertEqual(request.get_header("User-agent"), "EpicStocks-Staging/1.0")
                self.assertEqual(request.get_header("Project-access-token"), "synthetic")
                self.assertEqual(call.kwargs, {"timeout": 15})
                queries.append(json.loads(request.data))
            self.assertEqual(queries, [
                {"query": "query { projectToken { projectId environmentId } }", "variables": {}},
                {"query": "query ($id: String!) { service(id: $id) { id name } }", "variables": {"id": service}},
            ])

    def run_worker_import(self, inputs, restored, stdout):
        def run_command(command, **_kwargs):
            output = restored if command[0] == "psql" else b""
            return subprocess.CompletedProcess(command, 0, output)

        script = str(ROOT / "ops/railway_staging_rehearsal.py")
        with (
            patch.dict(os.environ, inputs, clear=True),
            patch.object(os, "umask"),
            patch.object(sys, "argv", [script, "import"]),
            patch.object(subprocess, "run", side_effect=run_command) as run,
            patch.object(subprocess, "Popen") as popen,
            redirect_stdout(stdout),
        ):
            popen.return_value.__enter__.return_value.wait.return_value = 0
            runpy.run_path(script, run_name="__main__")
        return run

    def test_worker_checks_attested_oauth_records_after_restoring(self):
        with patch.object(sys, "path", [str(ROOT / "ops"), *sys.path]):
            import staging_backup_migration as backup

            counts = dict.fromkeys(backup.EXCLUDED_TABLES, 0) | dict.fromkeys(backup.OAUTH_TABLES, 1)
            tables = sorted(backup.REQUIRED_TABLES | set(backup.EXCLUDED_TABLES))
            rows = [["public", name, "a" * 64] for name in tables]
            original = "\n".join(json.dumps(row) for row in [*rows, counts]).encode()
            candidate = backup.parse_snapshot(original)
            manifest = {"environment": "staging", "format": 1, "secret_files": list(backup.KEY_FILES),
                        "staging_migration": {"version": 1, "state": "candidate", "excluded_tables": [],
                                              "snapshot": candidate}}
            url = ("https://" + "a" * 32 + ".r2.cloudflarestorage.com/bucket/rehearsal/"
                   "epic_stocks_rehearsal_12345_1.age?signed")
            inputs = {
                "RAILWAY_PROJECT_ID": migration.PROJECT_ID, "RAILWAY_ENVIRONMENT_ID": migration.ENVIRONMENT_ID,
                "RAILWAY_ENVIRONMENT_NAME": "staging", "RAILWAY_SERVICE_NAME": migration.WORKER_NAME,
                "RAILWAY_SERVICE_ID": WORKER, "REHEARSAL_WORKER_ID": WORKER,
                "REHEARSAL_RUN_ID": "12345", "REHEARSAL_RUN_ATTEMPT": "1", "REHEARSAL_OBJECT_URL": url,
                "REHEARSAL_AGE_IDENTITY": "fictional", "PGHOST": "postgres.railway.internal",
                "PGPORT": "5432", "PGUSER": "test", "PGPASSWORD": "fictional",
                "REHEARSAL_BACKUP_MANIFEST": json.dumps(manifest),
            }

            stdout = StringIO()
            run = self.run_worker_import(inputs, original, stdout)
            self.assertEqual(stdout.getvalue(), "Staging R2 backup rehearsal matched: epic_stocks_rehearsal_12345_1.\n")
            self.assertEqual(run.call_args.args[0][-1], backup.SNAPSHOT_SQL)
            restore = run.call_args_list[-2].args[0]
            self.assertIn("--single-transaction", restore)
            self.assertIn("--dbname=epic_stocks_rehearsal_12345_1", restore)

            changed_rows = [[schema, name, "b" * 64 if name == "oauth_grants" else digest]
                            for schema, name, digest in rows]
            changed = "\n".join(json.dumps(row) for row in [*changed_rows, counts]).encode()
            stdout = StringIO()
            with self.assertRaisesRegex(SystemExit, "did not match the staging backup"):
                self.run_worker_import(inputs, changed, stdout)
            self.assertEqual(stdout.getvalue(), "")

            invalid_inputs = {
                "production": {"REHEARSAL_BACKUP_MANIFEST": json.dumps({**manifest, "environment": "production"})},
                "malformed": {"REHEARSAL_BACKUP_MANIFEST": "malformed"},
                "oversized": {"REHEARSAL_BACKUP_MANIFEST": json.dumps(manifest) + " " * 16384},
                "ambiguous": {"REHEARSAL_SOURCE_DIGEST": "a" * 64},
            }
            for reason, invalid in invalid_inputs.items():
                with self.subTest(reason=reason), patch.object(
                    migration, "check", side_effect=AssertionError("Invalid evidence ran a worker command"),
                ) as check:
                    with self.assertRaisesRegex(migration.RehearsalError, "Invalid staging backup restore evidence"):
                        migration.import_snapshot({**inputs, **invalid})
                    check.assert_not_called()

    def test_other_repositories_branches_and_actors_stop_before_ssh(self):
        for key, value in [
            ("GITHUB_REPOSITORY", "somewhere/else"),
            ("GITHUB_REF", "refs/heads/main"),
            ("GITHUB_ACTOR", "other"),
            ("GITHUB_TRIGGERING_ACTOR", "other"),
            ("GITHUB_EVENT_NAME", "push"),
        ]:
            with self.subTest(key=key), patch.object(migration, "check") as check:
                with self.assertRaises(migration.RehearsalError):
                    migration.rehearse({**ENV, key: value})
                check.assert_not_called()

    def test_source_access_remains_pinned_to_verified_staging(self):
        fingerprint, dump = migration.source_commands(ENV)
        self.assertIn("StrictHostKeyChecking=yes", dump)
        self.assertIn("APP_ENV=staging", dump[-1])
        self.assertIn("DOMAIN=staging.epic-stocks.com", dump[-1])
        self.assertIn("pg_dump -Fc", dump[-1])
        self.assertIn("psql", fingerprint[-1])

    def test_invalid_railway_target_or_stale_head_stops_before_snapshot(self):
        scope = {"projectToken": {"projectId": migration.PROJECT_ID, "environmentId": migration.ENVIRONMENT_ID}}
        worker = {"service": {"name": migration.WORKER_NAME, "id": WORKER}}
        for tip, responses, message, requests in (
            ("b" * 40, [], "Staging advanced", 0),
            (SHA, [{"projectToken": {**scope["projectToken"], "projectId": "wrong"}}, worker], "token does not belong", 1),
            (SHA, [{"projectToken": {**scope["projectToken"], "environmentId": "wrong"}}, worker], "token does not belong", 1),
            (SHA, [scope, {"service": {"name": "web", "id": WORKER}}], "not the dedicated", 2),
        ):
            with (
                self.subTest(message=message, responses=responses),
                patch.object(migration, "api_request", return_value={"object": {"sha": tip}}),
                patch.object(migration, "railway", side_effect=responses) as api,
                patch.object(migration, "encrypted_snapshot") as snapshot,
                patch.object(migration, "set_worker_variables") as variables,
            ):
                with self.assertRaisesRegex(migration.RehearsalError, message):
                    migration.rehearse(DISPATCH_ENV)
                self.assertEqual(api.call_count, requests)
                snapshot.assert_not_called()
                variables.assert_not_called()

    def test_export_rejects_a_snapshot_that_changed(self):
        with TemporaryDirectory() as temp, patch.object(
            migration, "check", side_effect=[None, b"recipient", b"before", b"after"],
        ), patch.object(migration, "restore_stream") as export:
            with self.assertRaisesRegex(migration.RehearsalError, "database changed"):
                migration.encrypted_snapshot(ENV, Path(temp))
            self.assertEqual(export.call_args.args[1][:2], ["age", "-r"])

    def test_import_authenticates_before_creating_a_fresh_database(self):
        worker = "1" * 36
        expected = hashlib.sha256(b"snapshot").hexdigest()
        url = "https://" + "a" * 32 + ".r2.cloudflarestorage.com/bucket/rehearsal/epic_stocks_rehearsal_12345_1.age?signed"
        inputs = {
            "RAILWAY_PROJECT_ID": migration.PROJECT_ID,
            "RAILWAY_ENVIRONMENT_NAME": "staging",
            "RAILWAY_ENVIRONMENT_ID": migration.ENVIRONMENT_ID,
            "RAILWAY_SERVICE_NAME": migration.WORKER_NAME,
            "RAILWAY_SERVICE_ID": worker, "REHEARSAL_WORKER_ID": worker,
            "REHEARSAL_RUN_ID": "12345", "REHEARSAL_RUN_ATTEMPT": "1",
            "REHEARSAL_SOURCE_DIGEST": expected, "REHEARSAL_OBJECT_URL": url,
            "REHEARSAL_AGE_IDENTITY": "fictional", "PGHOST": "postgres.railway.internal",
            "PGPORT": "5432", "PGUSER": "test", "PGPASSWORD": "fictional",
        }
        stdout = StringIO()
        run = self.run_worker_import(inputs, b"snapshot", stdout)
        self.assertEqual(stdout.getvalue(), "Staging PostgreSQL rehearsal matched: epic_stocks_rehearsal_12345_1.\n")
        commands = [call.args[0] for call in run.call_args_list]
        self.assertEqual([command[0] for command in commands], ["curl", "age", "createdb", "pg_restore", "psql"])
        self.assertEqual(commands[-1][-1], migration.FINGERPRINT_SQL)
        self.assertIn("--single-transaction", commands[3])
        self.assertNotIn("--clean", commands[3])

        stdout = StringIO()
        with self.assertRaisesRegex(SystemExit, "did not match the Hetzner snapshot"):
            self.run_worker_import(inputs, b"different", stdout)
        self.assertEqual(stdout.getvalue(), "")

        for k, value in [("PGHOST", "public.example"), ("RAILWAY_ENVIRONMENT_NAME", "production"),
                         ("REHEARSAL_OBJECT_URL", url.replace("12345", "12346"))]:
            with self.subTest(k=k), patch.object(migration, "check") as check:
                with self.assertRaises(migration.RehearsalError):
                    migration.import_snapshot({**inputs, k: value})
                check.assert_not_called()

    def test_deployed_worker_must_prove_parity_for_this_attempt(self):
        deployment = "worker-deployment"
        database = "epic_stocks_rehearsal_12345_1"
        status = {"serviceInstance": {"latestDeployment": {"id": deployment, "status": "SUCCESS"}}}
        graphql_results = [
            status, {"deploymentLogs": [{"message": "Staging PostgreSQL rehearsal matched: wrong."}]},
            status, {"deploymentLogs": [{"message": f"Staging PostgreSQL rehearsal matched: {database}."}]},
        ]
        graphql = Mock(side_effect=graphql_results)
        pause = Mock()
        migration.wait_for_worker(graphql, "worker", deployment, database, pause)
        pause.assert_called_once()
        self.assertEqual(graphql.call_args.args[1]["deploymentId"], deployment)

    def test_backup_waits_for_the_exact_deployment_and_backup_receipt(self):
        deployment = "worker-deployment"
        database = "epic_stocks_rehearsal_12345_1"
        success = {"serviceInstance": {"latestDeployment": {"id": deployment, "status": "SUCCESS"}}}
        superseded = {"serviceInstance": {"latestDeployment": {"id": "old", "status": "SUCCESS"}}}
        graphql = Mock(side_effect=[
            superseded,
            success, {"deploymentLogs": [{"message": f"Staging PostgreSQL rehearsal matched: {database}."}]},
            success, {"deploymentLogs": [{"message": "Staging R2 backup rehearsal matched: wrong."}]},
            success, {"deploymentLogs": [{"message": f"Staging R2 backup rehearsal matched: {database}."}]},
        ])
        pause = Mock()
        migration.wait_for_worker(graphql, WORKER, deployment, database, pause, from_backup=True)
        self.assertEqual(pause.call_count, 3)
        for call in graphql.call_args_list[2::2]:
            self.assertEqual(call.args[1], {"deploymentId": deployment, "limit": 40})

    def test_failed_deployment_is_rejected_without_polling_again(self):
        graphql = Mock(return_value={"serviceInstance": {"latestDeployment": {"id": "deployment", "status": "FAILED"}}})
        pause = Mock()
        with self.assertRaisesRegex(migration.RehearsalError, "did not complete successfully"):
            migration.wait_for_worker(graphql, WORKER, "deployment", "scratch", pause)
        graphql.assert_called_once()
        pause.assert_not_called()

    def test_status_poll_recovers_from_two_consecutive_errors(self):
        failure = migration.RehearsalError("status request failed")
        building = {"serviceInstance": {"latestDeployment": {"id": "deployment", "status": "BUILDING"}}}
        success = {"serviceInstance": {"latestDeployment": {"id": "deployment", "status": "SUCCESS"}}}
        evidence = {"deploymentLogs": [{"message": "Staging PostgreSQL rehearsal matched: scratch."}]}
        graphql = Mock(side_effect=[failure, failure, building, failure, failure, success, evidence])
        pause = Mock()
        migration.wait_for_worker(graphql, WORKER, "deployment", "scratch", pause)
        self.assertEqual(pause.call_count, 5)

    def test_status_poll_stops_after_third_consecutive_error(self):
        graphql = Mock(side_effect=migration.RehearsalError("status request failed"))
        pause = Mock()
        with self.assertRaisesRegex(migration.RehearsalError, "status request failed"):
            migration.wait_for_worker(graphql, WORKER, "deployment", "scratch", pause)
        self.assertEqual(graphql.call_count, 3)
        self.assertEqual(pause.call_count, 2)

    def test_receiver_failure_cleans_up_object_and_blanks_worker_inputs(self):
        url = "https://" + "a" * 32 + ".r2.cloudflarestorage.com/bucket/rehearsal/epic_stocks_rehearsal_12345_1.age?signed"
        with patch.object(migration, "api_request", return_value={"object": {"sha": SHA}}), patch.object(
            migration, "verify_worker",
        ), patch.object(migration, "encrypted_snapshot", return_value=(Mock(), "encrypted.age", "digest")), patch.object(
            migration, "check", side_effect=[None, url.encode(), None],
        ) as check, patch.object(migration, "set_worker_variables") as variables, patch.object(
            migration, "railway", side_effect=migration.RehearsalError("dispatch failed"),
        ):
            with self.assertRaisesRegex(migration.RehearsalError, "dispatch failed"):
                migration.rehearse(DISPATCH_ENV)
        self.assertIn("rm", check.call_args.args[0])
        self.assertEqual(variables.call_count, 2)
        self.assertEqual(variables.call_args_list[0].args[2]["REHEARSAL_BACKUP_MANIFEST"], "")
        self.assertEqual(variables.call_args.args[2], dict.fromkeys(migration.REHEARSAL_FIELDS, ""))

    def test_backup_dispatch_uses_validated_manifest_and_cleans_up_after_failure(self):
        with patch.object(sys, "path", [str(ROOT / "ops"), *sys.path]):
            import staging_backup_migration as backup

        tables = sorted(backup.REQUIRED_TABLES | set(backup.EXCLUDED_TABLES))
        rows = [["public", name, "a" * 64] for name in tables]
        counts = dict.fromkeys(backup.EXCLUDED_TABLES, 0) | dict.fromkeys(backup.OAUTH_TABLES, 1)
        snapshot = backup.parse_snapshot("\n".join(json.dumps(row) for row in [*rows, counts]).encode())
        manifest = {
            "environment": "staging", "format": 1, "secret_files": list(backup.KEY_FILES),
            "staging_migration": {"version": 1, "state": "candidate", "excluded_tables": [], "snapshot": snapshot},
        }
        url = "https://" + "a" * 32 + ".r2.cloudflarestorage.com/bucket/rehearsal/epic_stocks_rehearsal_12345_1.age?signed"

        identity = Mock()
        identity.read_text.return_value = "fictional"
        with (
            patch.object(sys, "path", [str(ROOT / "ops"), *sys.path]),
            patch.object(migration, "check", side_effect=[None, url.encode(), None]) as check,
            patch.object(migration, "set_worker_variables") as variables,
            patch.object(migration, "wait_for_worker", side_effect=migration.RehearsalError("receipt missing")) as wait,
        ):
            with self.assertRaisesRegex(migration.RehearsalError, "receipt missing"):
                migration.dispatch_snapshot(Mock(return_value={"serviceInstanceDeployV2": "d" * 36}),
                                            WORKER, SHA, "12345", "1", identity, "copy.age",
                                            s3=["aws", "s3"], object_path="fixture", manifest=json.dumps(manifest))
            self.assertIn("rm", check.call_args.args[0])
            supplied = variables.call_args_list[0].args[2]
            self.assertEqual(json.loads(supplied["REHEARSAL_BACKUP_MANIFEST"]), manifest)
            self.assertEqual(supplied["REHEARSAL_SOURCE_DIGEST"], "")
            self.assertEqual(variables.call_args.args[2], dict.fromkeys(migration.REHEARSAL_FIELDS, ""))
            self.assertEqual(wait.call_args.kwargs, {"from_backup": True})

    def test_backup_dispatch_refuses_malformed_manifest_before_upload(self):
        with (
            patch.object(sys, "path", [str(ROOT / "ops"), *sys.path]),
            patch.object(migration, "check") as check,
            patch.object(migration, "set_worker_variables") as variables,
        ):
            for evidence in ("{", "{}", " " * 16385):
                with self.subTest(evidence_size=len(evidence)):
                    with self.assertRaisesRegex(migration.RehearsalError, "Invalid staging backup restore evidence"):
                        migration.dispatch_snapshot(Mock(), WORKER, SHA, "12345", "1", None, None,
                                                    s3=["aws", "s3"], object_path="fixture", manifest=evidence)
            check.assert_not_called()
            variables.assert_not_called()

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
        self.assertNotIn("push:", workflow)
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
