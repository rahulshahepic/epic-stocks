"""Staging-only cutover and interruption regression tests."""
import os
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from railway_staging_cutover import (
    BACKUP, BACKUP_SCHEDULE, CANONICAL, CRON, ENVIRONMENT_ID, JOURNAL, LEDGER, PROJECT_ID, REPOSITORY, WEB,
    RehearsalError, cutover, deploy_service, deploy_web, final_copy, prepare_auxiliaries, require_autodeploy_disabled, require_service,
    source, stop_prepared_backup, verified_rehearsal, verify_railway_archive, verify_railway_backup, web_settings,
)
from recovery_worker import atomic_json
from services.backup_protocol import read_json
from services.recovery_protocol import Refusal
from staging_backup_migration import EXCLUDED_TABLES, OAUTH_TABLES


SHA = "a" * 40
EPOCH = "b" * 32
NEXT_SHA = "c" * 40
BACKUP_RUN = "20261224T020000Z"
SNAPSHOT = {"database_sha256": "f" * 64, "excluded_rows": dict.fromkeys(EXCLUDED_TABLES, 0),
            "oauth_rows": dict.fromkeys(OAUTH_TABLES, 1)}


class StagingCutoverTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        self.folder = Path(scratch.name)
        self.hold = self.folder / "source-held"
        self.journal = self.folder / JOURNAL
        private = self.folder / ".secrets"
        private.mkdir()
        (private / "jwt_secret").write_text("fictional-jwt")
        (private / "key_encryption_key").write_text("fictional-kek")
        self.addCleanup(patch.stopall)
        self.freeze = patch("railway_staging_cutover.source.maintenance").start()
        self.web_settings = patch("railway_staging_cutover.web_settings", return_value={}).start()
        patch("railway_staging_cutover.source.require_open_site").start()
        patch("railway_staging_cutover.source.compose", return_value=EPOCH.encode()).start()
        self.command = patch("railway_staging_cutover.command").start()
        patch("railway_staging_cutover.railway_config", return_value=("worker", "staging-token", self.folder)).start()
        self.source_commit = patch("railway_staging_cutover.backup._commit", return_value=SHA).start()
        self.scope = patch("railway_staging_cutover.verify_worker").start()
        self.require = patch("railway_staging_cutover.require_service", return_value={"source": {"repo": REPOSITORY}}).start()
        self.autodeploy = patch("railway_staging_cutover.require_autodeploy_disabled").start()
        self.health = patch("railway_staging_cutover.health", return_value=False).start()
        self.target = patch("railway_staging_cutover.set_worker_variables").start()
        self.deploy = patch("railway_staging_cutover.deploy_web").start()
        self.aux_deploy = patch("railway_staging_cutover.deploy_service").start()
        self.configure = patch("railway_staging_cutover.configure_service").start()
        self.verify_backup = patch("railway_staging_cutover.verify_railway_backup", return_value=BACKUP_RUN).start()
        self.verify_archive = patch("railway_staging_cutover.verify_railway_archive").start()

    def invoke(self, phase, commit=SHA):
        return cutover(commit, phase, {"RECOVERY_LEDGER_EPOCH": EPOCH}, self.folder, self.hold)

    def available_rehearsal(self, sha=SHA):
        atomic_json(self.folder / "railway-verified.json", {
            "version": 1, "environment": "staging", "commit": sha, "job_id": "a" * 32,
        })

    def test_reused_rehearsal_still_requires_the_frozen_source_copy(self):
        self.available_rehearsal(NEXT_SHA)
        self.command.return_value = b"ops/railway_staging_cutover.py\0"
        with patch("railway_staging_cutover.final_copy", side_effect=RehearsalError("different data")) as copy:
            with self.assertRaisesRegex(RehearsalError, "different data"):
                self.invoke("prepare")
        copy.assert_called_once()
        self.assertEqual([c.args for c in self.freeze.call_args_list], [(True,), (False,)])
        self.assertFalse(self.hold.exists())
        self.target.assert_not_called()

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

    def test_bad_source_configuration_does_not_interrupt_staging(self):
        self.available_rehearsal()
        self.web_settings.side_effect = ValueError("private configuration")
        with self.assertRaisesRegex(RehearsalError, "read the running staging app's configuration") as error:
            self.invoke("prepare")
        self.assertNotIn("private configuration", str(error.exception))
        self.freeze.assert_not_called()
        self.assertFalse(self.journal.exists())

    def test_prepare_requires_each_auxiliary_to_have_a_repository(self):
        self.available_rehearsal()
        for affected in (LEDGER, CRON, BACKUP):
            with self.subTest(service=affected):
                self.require.side_effect = lambda _, service, name, **kwargs: {
                    "source": None if service == affected else {"repo": REPOSITORY},
                }
                with self.assertRaisesRegex(RehearsalError, "expected staging repository"):
                    self.invoke("prepare")
        self.freeze.assert_not_called()
        self.assertFalse(self.hold.exists())
        self.assertFalse(self.journal.exists())

    def test_prepare_requires_manual_deployments_before_touching_the_source(self):
        self.available_rehearsal()
        for affected in (LEDGER, CRON, BACKUP):
            with self.subTest(service=affected):
                def check_autodeploy(_, service, name):
                    if service == affected:
                        raise RehearsalError("Automatic deployments are enabled.")

                self.autodeploy.side_effect = check_autodeploy
                with (patch("railway_staging_cutover.final_copy") as copy,
                      self.assertRaisesRegex(RehearsalError, "Automatic deployments are enabled")):
                    self.invoke("prepare")
                copy.assert_not_called()
        self.freeze.assert_not_called()
        self.assertFalse(self.hold.exists())
        self.assertFalse(self.journal.exists())

    def test_unexpected_failure_after_copy_reports_the_step_and_reopens_staging(self):
        self.available_rehearsal()
        with (patch("railway_staging_cutover.final_copy", return_value=("scratch", SNAPSHOT)),
              patch("railway_staging_cutover.prepare_auxiliaries", side_effect=RuntimeError("private configuration"))):
            with self.assertRaisesRegex(RehearsalError, "configure the private Railway ledger") as error:
                self.invoke("prepare")
        self.assertNotIn("private configuration", str(error.exception))
        self.assertEqual([c.args for c in self.freeze.call_args_list], [(True,), (False,)])
        self.assertFalse(self.journal.exists())

    def test_successful_prepare_keeps_source_held_and_publishes_the_exact_target(self):
        self.available_rehearsal()
        settings = {"STAGING_RAILWAY_PAUSED": "1", "UNSUBSCRIBE_SECRET": "fictional"}
        ledger = {"RECOVERY_LEDGER_EPOCH": EPOCH}
        with (patch("railway_staging_cutover.final_copy", return_value=("scratch", SNAPSHOT)) as copy,
              patch("railway_staging_cutover.web_settings", return_value=settings),
              patch("railway_staging_cutover.prepare_auxiliaries", return_value=ledger),
              patch("railway_staging_cutover.source_snapshot", return_value=SNAPSHOT)):
            self.assertIn("ready for the hostname switch", self.invoke("prepare"))
        self.assertEqual(copy.call_args.args[-1], EPOCH)
        self.assertTrue(self.hold.exists())
        self.freeze.assert_called_once_with(True)
        self.assertEqual(read_json(self.journal), {"phase": "prepared", "commit": SHA, "database": "scratch",
                                                  "backup_armed": True, "railway_backup_run": BACKUP_RUN})
        self.assertEqual(self.verify_backup.call_args.args[-1], SHA)
        self.verify_archive.assert_called_once_with(BACKUP_RUN, SHA, {"RECOVERY_LEDGER_EPOCH": EPOCH})
        self.assertEqual(self.target.call_args.args[1:], (WEB, {**settings, **ledger}))
        self.assertEqual(settings["JWT_SECRET"], "fictional-jwt")
        self.assertEqual(settings["KEY_ENCRYPTION_KEY"], "fictional-kek")
        self.assertEqual(settings["DATABASE_URL"].rsplit("/", 1)[-1], "scratch")
        self.invoke("abort")
        self.configure.assert_called_once()
        self.assertEqual(self.configure.call_args.args[1:], (BACKUP,))
        self.assertEqual(self.configure.call_args.kwargs, {"cronSchedule": None})
        self.assertEqual(self.target.call_args.args[1:], (BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "0"}))
        self.command.assert_any_call(["systemctl", "enable", "--now", source.TIMER, *source.BACKUP_TRIGGERS])
        self.command.assert_called_with(["systemctl", "start", "--no-block", source.BACKUP])
        self.assertFalse(self.journal.exists())

    def test_failed_final_source_check_aborts_before_prepared_and_preserves_cleanup_on_retry(self):
        self.available_rehearsal()
        self.configure.side_effect = RehearsalError("fixture Railway unavailable")
        with (patch("railway_staging_cutover.final_copy", return_value=("scratch", SNAPSHOT)),
              patch("railway_staging_cutover.web_settings", return_value={}),
              patch("railway_staging_cutover.prepare_auxiliaries", return_value={}),
              patch("railway_staging_cutover.source_snapshot", return_value={**SNAPSHOT, "database_sha256": "0" * 64}),
              self.assertRaisesRegex(RehearsalError, "Retry abort")):
            self.invoke("prepare")
        self.assertEqual(read_json(self.journal), {"phase": "preparing", "commit": SHA, "backup_armed": True})
        self.assertFalse(self.hold.exists())
        self.command.assert_called_with(["systemctl", "enable", "--now", source.TIMER])

    def test_abort_uses_recorded_commit_after_staging_advances(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "prepared", "commit": SHA, "database": "scratch"})
        self.source_commit.return_value = NEXT_SHA
        self.invoke("abort", NEXT_SHA)
        self.health.assert_called_once_with(CANONICAL, SHA)
        self.assertFalse(self.journal.exists())
        self.assertFalse(self.hold.exists())
        self.scope.assert_not_called()

    def test_abort_recovers_both_journal_hold_crash_windows(self):
        for phase in ("preparing", "prepared"):
            with self.subTest(phase=phase):
                atomic_json(self.journal, {"phase": phase, "commit": SHA})
                self.assertFalse(self.hold.exists())
                self.invoke("abort", NEXT_SHA)
                self.assertFalse(self.journal.exists())

    def test_abort_reopens_app_but_preserves_backup_hold_on_provider_errors(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "preparing", "commit": SHA, "backup_armed": True})
        self.configure.side_effect = RehearsalError("fixture unavailable")
        with self.assertRaisesRegex(RehearsalError, "Hetzner is serving. Retry abort"):
            self.invoke("abort", NEXT_SHA)
        self.freeze.assert_called_once_with(False)
        self.assertTrue(self.journal.exists())
        self.assertFalse(self.hold.exists())
        self.command.assert_called_once_with(["systemctl", "enable", "--now", source.TIMER])
        self.configure.side_effect = None
        self.invoke("abort", NEXT_SHA)
        self.assertEqual(self.target.call_args.args[1:], (BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "0"}))
        self.assertFalse(self.journal.exists())

    def test_canonical_probe_precedes_activation_and_abort_stays_closed_after_writes(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "prepared", "commit": SHA, "database": "scratch",
                                   "railway_backup_run": BACKUP_RUN})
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
        self.source_commit.return_value = NEXT_SHA
        self.invoke("activate", NEXT_SHA)
        self.assertEqual(read_json(self.journal)["phase"], "live")
        self.assertTrue(self.hold.exists())
        self.assertEqual(self.deploy.call_args.args[-1], SHA)
        self.assertEqual(self.aux_deploy.call_args.args[1:3], (CRON, SHA))
        self.assertEqual(self.configure.call_args.kwargs, {"cronSchedule": "*/15 * * * *"})

    def test_activation_requires_canonical_health_again_after_unpausing(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "prepared", "commit": SHA, "database": "scratch",
                                   "railway_backup_run": BACKUP_RUN})
        self.health.side_effect = [True, False]
        with self.assertRaisesRegex(RehearsalError, "did not confirm the activated Railway build"):
            self.invoke("activate")
        self.assertEqual([call.args for call in self.health.call_args_list], [(CANONICAL, SHA), (CANONICAL, SHA)])
        self.assertEqual(read_json(self.journal)["phase"], "activating")
        self.configure.assert_not_called()
        self.command.assert_not_called()

    def test_repair_refuses_a_prepared_move_before_bypassing_its_hostname_gate(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "prepared", "commit": SHA, "database": "scratch",
                                   "railway_backup_run": BACKUP_RUN})
        with self.assertRaisesRegex(RehearsalError, "No prepared staging move"):
            self.invoke("repair", NEXT_SHA)
        self.target.assert_not_called()
        self.deploy.assert_not_called()

    def test_activation_checks_all_three_staging_repository_sources(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "prepared", "commit": SHA, "database": "scratch",
                                   "railway_backup_run": BACKUP_RUN})
        self.health.return_value = True
        for affected in (CRON, BACKUP, LEDGER):
            with self.subTest(service=affected):
                self.require.side_effect = lambda _, service, name, **kwargs: {
                    "source": {"repo": "other/repo" if service == affected else REPOSITORY},
                }
                with self.assertRaisesRegex(RehearsalError, "unexpected source"):
                    self.invoke("activate")
                self.target.assert_not_called()
                self.deploy.assert_not_called()

    def test_activation_refuses_to_open_railway_without_verified_offsite_backup(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "prepared", "commit": SHA, "database": "scratch"})
        with self.assertRaisesRegex(RehearsalError, "no verified off-site backup"):
            self.invoke("activate")
        self.target.assert_not_called()

    def test_repair_deploys_new_staging_commit_to_the_same_authoritative_database(self):
        self.hold.touch()
        atomic_json(self.journal, {"phase": "activating", "commit": SHA, "database": "scratch",
                                   "railway_backup_run": BACKUP_RUN})
        self.health.return_value = True
        ordered = Mock()
        ordered.attach_mock(self.configure, "schedule")
        ordered.attach_mock(self.aux_deploy, "deploy")
        self.invoke("repair", NEXT_SHA)
        self.assertEqual({call.args[1]: call.kwargs.get("idle_cron") for call in self.require.call_args_list
                          if call.args[1] in (LEDGER, CRON, BACKUP)},
                         dict.fromkeys((LEDGER, CRON, BACKUP), False))
        self.freeze.assert_not_called()
        self.assertTrue(self.hold.exists())
        self.assertEqual(read_json(self.journal), {"phase": "live", "commit": NEXT_SHA, "database": "scratch",
                                                  "railway_backup_run": BACKUP_RUN})
        self.assertEqual(self.deploy.call_args.args[-1], NEXT_SHA)
        self.assertEqual([call.args[1:] for call in self.target.call_args_list], [
            (WEB, {"STAGING_RAILWAY_PAUSED": "0", "RUN_MIGRATIONS_ON_STARTUP": "0"}),
            (BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "1"}),
            (CRON, {"RAILWAY_STAGING_JOBS_ENABLED": "1"}),
        ])
        self.command.assert_called_once_with(["systemctl", "disable", source.TIMER, *source.BACKUP_TRIGGERS])
        self.health.assert_called_once_with(CANONICAL, NEXT_SHA)
        self.assertEqual([call.args[1:3] for call in self.aux_deploy.call_args_list],
                         [(LEDGER, NEXT_SHA), (BACKUP, NEXT_SHA), (CRON, NEXT_SHA)])
        self.assertEqual([call.kwargs["cronSchedule"] for call in self.configure.call_args_list],
                         [BACKUP_SCHEDULE, "*/15 * * * *"])
        self.assertEqual([(call[0], call.args[1]) for call in ordered.mock_calls], [
            ("deploy", LEDGER), ("schedule", BACKUP), ("deploy", BACKUP), ("schedule", CRON), ("deploy", CRON),
        ])


class RehearsalReuseTests(unittest.TestCase):
    def test_reuse_requires_compatible_staging_history(self):
        with tempfile.TemporaryDirectory() as scratch:
            folder = Path(scratch)
            self.addCleanup(os.chdir, Path.cwd())
            os.chdir(folder)

            def git(*args):
                return subprocess.check_output([
                    "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.net",
                    "-c", "commit.gpgsign=false", *args,
                ], stderr=subprocess.DEVNULL).decode().strip()

            def commit(path, content):
                file = folder / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(content)
                git("add", "--", path)
                git("commit", "-m", "fixture")
                return git("rev-parse", "HEAD")

            git("init")
            base = commit("ops/railway_staging_rehearsal.py", "original worker")
            coordinator = commit("ops/railway_staging_cutover.py", "new coordinator")
            worker = commit("ops/railway_staging_rehearsal.py", "changed worker")
            git("checkout", "--detach", base)
            divergent = commit("ops/railway_staging_cutover.py", "divergent coordinator")

            record = folder / "verified.json"
            rehearsal = {"version": 1, "environment": "staging", "commit": base, "job_id": "a" * 32}
            atomic_json(record, rehearsal)
            self.assertEqual(verified_rehearsal(record, coordinator), base)
            with self.assertRaisesRegex(RehearsalError, "requires a verified masked backup rehearsal"):
                verified_rehearsal(record, worker)

            atomic_json(record, {**rehearsal, "commit": coordinator})
            self.assertEqual(verified_rehearsal(record, coordinator), coordinator)
            with self.assertRaisesRegex(RehearsalError, "requires a verified masked backup rehearsal"):
                verified_rehearsal(record, divergent)

            for bad_record in ({**rehearsal, "commit": "invalid"},
                               {**rehearsal, "commit": "0" * 40},
                               {**rehearsal, "environment": "production"},
                               {**rehearsal, "job_id": None}):
                atomic_json(record, bad_record)
                with self.assertRaisesRegex(RehearsalError, "requires a verified masked backup rehearsal"):
                    verified_rehearsal(record, coordinator)


class StagingCutoverPartsTests(unittest.TestCase):
    def test_web_deploy_requires_exact_healthcheck_and_one_migration_command(self):
        for config in (
            {},
            {"healthcheckPath": "/wrong", "preDeployCommand": ["python -m railway_staging_migrate"]},
            {"healthcheckPath": "/api/health", "preDeployCommand": []},
        ):
            with self.subTest(config=config), patch("railway_staging_cutover.deploy_service") as deploy:
                graphql = Mock(return_value={"serviceInstance": config})
                with self.assertRaisesRegex(RehearsalError, "private readiness and migration"):
                    deploy_web(graphql, SHA)
                deploy.assert_not_called()
                self.assertEqual(graphql.call_args.args[1], {"serviceId": WEB, "environmentId": ENVIRONMENT_ID})

        graphql = Mock(return_value={"serviceInstance": {
            "healthcheckPath": "/api/health", "preDeployCommand": ["python -m railway_staging_migrate"],
        }})
        with patch("railway_staging_cutover.deploy_service") as deploy:
            deploy_web(graphql, SHA)
            deploy.assert_called_once()
            self.assertEqual(deploy.call_args.args[:3], (graphql, WEB, SHA))
            self.assertTrue(deploy.call_args.args[3]("fixture-deployment"))


    def test_abort_stops_only_the_dedicated_backup_and_waits_for_it_to_stop(self):
        deployment = "a" * 36

        def result(status, stopped=False):
            return {"service": {"id": BACKUP, "name": "staging-r2-backups"}, "serviceInstance": {
                "source": {"repo": REPOSITORY}, "cronSchedule": None,
                "latestDeployment": {"id": deployment, "status": status, "deploymentStopped": stopped},
            }}

        for status, action, after in (("SUCCESS", "deploymentStop", result("SUCCESS", stopped=True)),
                                      ("BUILDING", "deploymentCancel", result("REMOVED"))):
            with (self.subTest(status=status), patch("railway_staging_cutover.staging_backup_receipt", return_value=None),
                  patch("railway_staging_cutover.configure_service") as configure,
                  patch("railway_staging_cutover.set_worker_variables") as variables):
                graphql = Mock(side_effect=[result(status), result(status), {action: True}, after])
                stop_prepared_backup(graphql, pause=Mock())
                configure.assert_called_once_with(graphql, BACKUP, cronSchedule=None)
                variables.assert_called_once_with(graphql, BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "0"})
                mutation, payload, _ = graphql.call_args_list[2].args
                self.assertIn(action, mutation)
                self.assertEqual(payload, {"id": deployment})
                for call in (graphql.call_args_list[0], graphql.call_args_list[1], graphql.call_args_list[3]):
                    self.assertEqual(call.args[1], {"id": BACKUP, "environmentId": ENVIRONMENT_ID})

    def test_abort_accepts_the_completed_backup_receipt_without_stopping_the_deployment(self):
        deployment = "a" * 36
        service = {"service": {"id": BACKUP, "name": "staging-r2-backups"}, "serviceInstance": {
            "source": {"repo": REPOSITORY}, "cronSchedule": None,
            "latestDeployment": {"id": deployment, "status": "SUCCESS", "deploymentStopped": False},
        }}
        logs = {"deploymentLogs": [{"message": f"Railway staging R2 backup anchored: {BACKUP_RUN}."}]}
        graphql = Mock(side_effect=[service, service, logs, {"deploymentStop": False}])
        pause = Mock()
        with (patch("railway_staging_cutover.configure_service") as configure,
              patch("railway_staging_cutover.set_worker_variables") as variables):
            stop_prepared_backup(graphql, pause=pause)
        configure.assert_called_once_with(graphql, BACKUP, cronSchedule=None)
        variables.assert_called_once_with(graphql, BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "0"})
        self.assertEqual(graphql.call_count, 3)
        query, payload, _ = graphql.call_args.args
        self.assertIn("deploymentLogs", query)
        self.assertEqual(payload, {"id": deployment})
        pause.assert_not_called()

    def test_railway_receipt_requires_exact_backup_namespace_build_and_independent_anchor(self):
        settings = {"account_id": "fixture-account", "bucket": "fixture-bucket"}
        config = {"endpoint": "https://example.net", "bucket": "fixture-bucket", "access_key": "fake", "secret_key": "fake"}
        fixture = {"format": 1, "environment": "staging", "source": "railway", "postgres_major": 18, "commit": SHA,
                   "created_at_utc": "2026-12-24T02:00:00+00:00", "secret_files": ["jwt_secret", "key_encryption_key"],
                   "database_encrypted_sha256": "a" * 64, "secrets_encrypted_sha256": "b" * 64}
        store, ledger, connection = Mock(), Mock(), Mock()
        with (patch("railway_staging_cutover.storage", return_value=(settings, config)),
              patch("railway_staging_cutover.backup.Store", return_value=store),
              patch("railway_staging_cutover.backup.complete_runs", return_value=[]) as listing,
              patch("railway_staging_cutover.Ledger.configured", return_value=ledger),
              patch("railway_staging_cutover.destination_id", return_value="destination")):
            manifest = json.dumps(fixture).encode()
            store._request.return_value = None, io.BytesIO(manifest), connection
            with self.assertRaisesRegex(RehearsalError, "could not be verified in R2"):
                verify_railway_archive(BACKUP_RUN, SHA, {})
            store._request.assert_not_called()
            listing.return_value = [BACKUP_RUN]
            for change in (
                {"commit": NEXT_SHA}, {"postgres_major": 16}, {"source": "vps"},
                {"secret_files": ["jwt_secret"]}, {"secret_files": ["key_encryption_key"]},
                {"created_at_utc": "2026-12-24T02:00:01+00:00"},
            ):
                store._request.return_value = None, io.BytesIO(json.dumps({**fixture, **change}).encode()), connection
                with self.subTest(change=change), self.assertRaisesRegex(RehearsalError, "could not be verified in R2"):
                    verify_railway_archive(BACKUP_RUN, SHA, {})
            ledger.verified_entries.assert_not_called()
            store._request.return_value = None, io.BytesIO(manifest), connection
            verify_railway_archive(BACKUP_RUN, SHA, {})
            listing.assert_called_with(store, "staging", source="railway")
            store._request.assert_called_with("GET", f"staging/railway/{BACKUP_RUN}/manifest.json")
            ledger.verified_entries.assert_called_once_with(BACKUP_RUN, "destination", manifest)
            ledger.verified_entries.side_effect = ValueError("fixture anchor missing")
            store._request.return_value = None, io.BytesIO(manifest), connection
            with self.assertRaisesRegex(RehearsalError, "could not be verified in R2"):
                verify_railway_archive(BACKUP_RUN, SHA, {})

    def test_require_service_checks_exact_identity_and_scheduler_inactivity(self):
        for actual_service, instance in (
            ({"id": CRON, "name": "web"}, {"cronSchedule": None}),
            ({"id": WEB, "name": "staging-scheduled-jobs"}, {"cronSchedule": None}),
            ({"id": CRON, "name": "staging-scheduled-jobs"}, None),
            ({"id": CRON, "name": "staging-scheduled-jobs"}, {"cronSchedule": "*/15 * * * *"}),
        ):
            with self.subTest(service=actual_service, instance=instance):
                graphql = Mock(return_value={"service": actual_service, "serviceInstance": instance})
                with self.assertRaisesRegex(RehearsalError, "missing or already active"):
                    require_service(graphql, CRON, "staging-scheduled-jobs", idle_cron=True)
                self.assertEqual(graphql.call_args.args[1], {"id": CRON, "environmentId": ENVIRONMENT_ID})
        instance = {"cronSchedule": None}
        graphql = Mock(return_value={"service": {"id": CRON, "name": "staging-scheduled-jobs"},
                                    "serviceInstance": instance})
        self.assertEqual(require_service(graphql, CRON, "staging-scheduled-jobs", idle_cron=True), instance)

    def test_requires_confirmed_disabled_autodeploy_without_mutating_railway(self):
        graphql = Mock(return_value={"serviceInstanceAutoDeployStatus": {"enabled": False}})
        require_autodeploy_disabled(graphql, LEDGER, "staging-deletion-ledger")
        self.assertTrue(graphql.call_args.args[0].startswith("query "))
        self.assertEqual(graphql.call_args.args[1], {
            "projectId": PROJECT_ID, "environmentId": ENVIRONMENT_ID, "serviceId": LEDGER,
        })
        for result in ({}, {"serviceInstanceAutoDeployStatus": {"enabled": True}},
                       {"serviceInstanceAutoDeployStatus": {"enabled": None}}):
            graphql.return_value = result
            with self.assertRaisesRegex(RehearsalError, "Disable automatic deployments"):
                require_autodeploy_disabled(graphql, LEDGER, "staging-deletion-ledger")

    def test_web_carries_original_settings_and_refuses_missing_unsubscribe_key(self):
        with tempfile.TemporaryDirectory() as scratch:
            folder = Path(scratch)
            settings = {"APP_ENV": "staging", "DOMAIN": "staging.epic-stocks.com", "ADMIN_EMAIL": "ops@example.net",
                        "OIDC_PROVIDERS": '[{"name":"google","client_secret":"fixture"}]',
                        "EMAIL_PROVIDER": "fixture", "RESEND_FROM": "Epic Stocks <noreply@example.net>",
                        "VAPID_PRIVATE_KEY": "fictional-vapid", "EPIC_MODE": "true",
                        "CHATGPT_UI_ORIGIN": "https://chatgpt.com", "CLIENT_IP_HEADER": "CF-Connecting-IP",
                        "TRUSTED_PROXY_HOPS": "2"}
            # The application receives unquoted values even if Compose's file
            # gives them quotes. The unsubscribe key can come from the deploy file.
            (folder / ".env").write_text('ADMIN_EMAIL="file@example.net"\nUNSUBSCRIBE_SECRET=fictional-unsubscribe\n')
            settings["OIDC_PROVIDERS"] = json.dumps(json.loads(settings["OIDC_PROVIDERS"]), indent=2)
            with patch("railway_staging_cutover.source.compose", return_value=json.dumps(settings).encode()) as compose:
                result = web_settings(folder)
            self.assertEqual(compose.call_args.args[:5], ("exec", "-T", "app", "python", "-c"))
            self.assertIn("OIDC_PROVIDERS", compose.call_args.args[6:])
            self.assertNotIn("DATABASE_URL", compose.call_args.args[6:])
            self.assertEqual(compose.call_args.kwargs, {"capture": True})
            self.assertEqual(result["UNSUBSCRIBE_SECRET"], "fictional-unsubscribe")
            for name in ("ADMIN_EMAIL", "OIDC_PROVIDERS", "EMAIL_PROVIDER", "RESEND_FROM", "VAPID_PRIVATE_KEY",
                         "EPIC_MODE", "CHATGPT_UI_ORIGIN"):
                self.assertEqual(result[name], settings[name])
            self.assertNotIn("CLIENT_IP_HEADER", result)
            self.assertNotIn("TRUSTED_PROXY_HOPS", result)
            self.assertEqual((result["STAGING_RAILWAY_PAUSED"], result["RUN_MIGRATIONS_ON_STARTUP"]), ("1", "0"))
            (folder / ".env").write_text("")
            with patch("railway_staging_cutover.source.compose", return_value=json.dumps(settings).encode()):
                with self.assertRaisesRegex(RehearsalError, "unsubscribe"):
                    web_settings(folder)
            settings["OIDC_PROVIDERS"] = "private invalid JSON"
            with patch("railway_staging_cutover.source.compose", return_value=json.dumps(settings).encode()):
                with self.assertRaisesRegex(RehearsalError, "invalid Google sign-in configuration") as error:
                    web_settings(folder)
            self.assertNotIn("private invalid JSON", str(error.exception))

    def test_final_copy_anchors_frozen_backup_and_checks_deletions_after_restore(self):
        settings = {"account_id": "fixture", "bucket": "fixture"}
        cfg = {"endpoint": "https://example.net", "bucket": "fixture", "access_key": "fake", "secret_key": "fake"}
        document = {"format": 1, "environment": "staging", "secret_files": ["jwt_secret", "key_encryption_key"],
                    "staging_migration": {"version": 1, "state": "candidate", "excluded_tables": [], "snapshot": SNAPSHOT}}
        manifest = json.dumps(document).encode()
        connection = Mock()
        store = Mock()
        store._request.return_value = (None, io.BytesIO(manifest), connection)
        with (tempfile.TemporaryDirectory() as scratch,
              patch("railway_staging_cutover.storage", return_value=(settings, cfg)),
              patch("railway_staging_cutover.source_snapshot", return_value={**SNAPSHOT, "keys": ["fictional"]}),
              patch("railway_staging_cutover.backup.run") as backup_run,
              patch("railway_staging_cutover.Ledger.configured"),
              patch("railway_staging_cutover.backup.Store", return_value=store),
              patch("railway_staging_cutover.destination_id", return_value="destination"),
              patch("railway_staging_cutover.assert_deletions_covered") as ledger,
              patch("railway_staging_cutover.new_transport_identity", return_value=(Path("fictional"), "recipient")),
              patch("railway_staging_cutover.restore_stream", side_effect=lambda _, cmd: Path(cmd[-1]).write_bytes(b"encrypted")),
              patch("railway_staging_cutover.dispatch_snapshot") as dispatch):
            database, before = final_copy(Mock(), "worker", SHA, Path(scratch), {}, Path(scratch), EPOCH)
        self.assertEqual(backup_run.call_args.kwargs["frozen_staging_epoch"], EPOCH)
        self.assertEqual(ledger.call_count, 2)
        self.assertEqual(dispatch.call_args.kwargs["manifest"], manifest.decode())
        self.assertEqual(dispatch.call_args.kwargs["object_path"], f"rehearsal/{database}.age")
        self.assertEqual(before["database_sha256"], SNAPSHOT["database_sha256"])
        connection.close.assert_called_once()

    def test_final_copy_stops_when_deletion_records_cannot_be_verified(self):
        settings = {"account_id": "fixture", "bucket": "fixture"}
        cfg = {"endpoint": "https://example.net", "bucket": "fixture", "access_key": "fake", "secret_key": "fake"}
        document = {"format": 1, "environment": "staging", "secret_files": ["jwt_secret", "key_encryption_key"],
                    "staging_migration": {"version": 1, "state": "candidate", "excluded_tables": [], "snapshot": SNAPSHOT}}
        manifest = json.dumps(document).encode()
        for prior_checks, expected in (([], "before transfer"), ([None], "after transfer")):
            store = Mock()
            store._request.return_value = (None, io.BytesIO(manifest), Mock())
            with (self.subTest(step=expected), tempfile.TemporaryDirectory() as scratch,
                  patch("railway_staging_cutover.storage", return_value=(settings, cfg)),
                  patch("railway_staging_cutover.source_snapshot", return_value={**SNAPSHOT, "keys": ["fictional"]}),
                  patch("railway_staging_cutover.backup.run"), patch("railway_staging_cutover.Ledger.configured"),
                  patch("railway_staging_cutover.backup.Store", return_value=store),
                  patch("railway_staging_cutover.destination_id", return_value="destination"),
                  patch("railway_staging_cutover.assert_deletions_covered",
                        side_effect=[*prior_checks, Refusal("ledger_unverified"), None]),
                  patch("railway_staging_cutover.new_transport_identity", return_value=(Path("fictional"), "recipient")),
                  patch("railway_staging_cutover.restore_stream", side_effect=lambda _, cmd: Path(cmd[-1]).write_bytes(b"encrypted")),
                  patch("railway_staging_cutover.dispatch_snapshot") as dispatch):
                with self.assertRaisesRegex(RehearsalError, expected):
                    final_copy(Mock(), "worker", SHA, Path(scratch), {}, Path(scratch), EPOCH)
                self.assertEqual(dispatch.call_count, len(prior_checks))

    def test_deploy_waits_for_the_exact_provider_deployment_and_probe(self):
        deployment = "a" * 36
        other = "b" * 36
        polls = [{"serviceInstanceDeployV2": deployment}] + [
            {"serviceInstance": {"latestDeployment": {"id": value, "status": "SUCCESS"}}}
            for value in (other, deployment, deployment)
        ]
        graphql = Mock(side_effect=polls)
        probe = Mock(side_effect=(False, True))
        pause = Mock()
        deploy_service(graphql, WEB, SHA, probe, pause)
        self.assertEqual(graphql.call_args_list[0].args[1]["commitSha"], SHA)
        self.assertEqual(probe.call_count, 2)
        self.assertEqual(probe.call_args.args, (deployment,))
        self.assertEqual(pause.call_count, 2)

    def test_auxiliary_secrets_and_scheduler_are_isolated_to_dedicated_services(self):
        backup_settings = {"account_id": "fixture", "bucket": "fixture", "recipient": "fixture", "retention_days": 30}
        credentials = {"access_key": "fixture-key", "secret_key": "fixture-secret"}
        with (patch("railway_staging_cutover.require_service", return_value={"source": {"repo": REPOSITORY}}) as service,
              patch("railway_staging_cutover.storage", return_value=(backup_settings, credentials)),
              patch("railway_staging_cutover.Ledger.configured"),
              patch("railway_staging_cutover.configure_service") as configure,
              patch("railway_staging_cutover.set_worker_variables") as variables,
              patch("railway_staging_cutover.require_autodeploy_disabled"),
              patch("railway_staging_cutover.deploy_service") as deploy):
            settings = prepare_auxiliaries(Mock(), SHA, {
                "DATABASE_URL": "fixture", "OIDC_PROVIDERS": "private", "JWT_SECRET": "fictional-jwt",
                "KEY_ENCRYPTION_KEY": "fictional-kek", "UNSUBSCRIBE_SECRET": "fictional-unsubscribe",
            }, {"RECOVERY_LEDGER_EPOCH": EPOCH, "RECOVERY_LEDGER_SECRET_ACCESS_KEY": "private"}, "scratch")
        self.assertEqual(settings["RECOVERY_LEDGER_EPOCH"], EPOCH)
        self.assertEqual(service.call_args_list[1].kwargs, {"idle_cron": True})
        self.assertEqual(deploy.call_args.args[1:3], (LEDGER, SHA))
        ledger_set, cron_set, backup_set = [call.args[1:] for call in variables.call_args_list]
        self.assertEqual(ledger_set[0], LEDGER)
        self.assertEqual(ledger_set[1]["RECOVERY_LEDGER_SECRET_ACCESS_KEY"], "private")
        self.assertEqual(ledger_set[1]["PORT"], "8080")
        self.assertEqual(cron_set[0], CRON)
        self.assertEqual(cron_set[1]["RAILWAY_STAGING_JOBS_ENABLED"], "0")
        self.assertNotIn("RECOVERY_LEDGER_SECRET_ACCESS_KEY", cron_set[1])
        self.assertNotIn("OIDC_PROVIDERS", cron_set[1])
        self.assertEqual(backup_set[0], BACKUP)
        self.assertEqual(backup_set[1]["PGDATABASE"], "scratch")
        self.assertEqual(backup_set[1]["RAILWAY_STAGING_BACKUP_ENABLED"], "0")
        self.assertEqual(backup_set[1]["BACKUP_SECRET_ACCESS_KEY"], "fixture-secret")
        self.assertEqual(backup_set[1]["RAILWAY_STAGING_BACKUP_TOKEN"], ledger_set[1]["RAILWAY_STAGING_BACKUP_TOKEN"])
        self.assertNotIn("RAILWAY_STAGING_BACKUP_TOKEN", settings)
        self.assertNotIn("RAILWAY_STAGING_BACKUP_TOKEN", cron_set[1])
        self.assertNotIn("BACKUP_SECRET_ACCESS_KEY", ledger_set[1])
        self.assertIn("python -m scheduled_jobs", configure.call_args_list[1].kwargs["startCommand"])
        self.assertNotIn("cronSchedule", configure.call_args_list[2].kwargs)

    def test_prepare_does_not_send_any_credentials_to_auxiliaries_with_an_unexpected_source(self):
        approved = {"source": {"repo": REPOSITORY}}
        with (patch("railway_staging_cutover.require_service", side_effect=[approved, approved, {"source": {"repo": "unrelated/repo"}}]),
              patch("railway_staging_cutover.require_autodeploy_disabled"),
              patch("railway_staging_cutover.storage", return_value=({}, {})),
              patch("railway_staging_cutover.configure_service") as configure,
              patch("railway_staging_cutover.set_worker_variables") as variables):
            with self.assertRaisesRegex(RehearsalError, "unexpected source"):
                prepare_auxiliaries(Mock(), SHA, {}, {}, "scratch")
        configure.assert_not_called()
        variables.assert_not_called()

    def test_preflight_offsite_backup_requires_the_exact_deployment_receipt(self):
        deployment = "d" * 36
        graphql = Mock(side_effect=[
            {"deploymentLogs": [{"message": "Railway staging R2 backup anchored: yesterday."}]},
            {"deploymentLogs": [{"message": f"Railway staging R2 backup anchored: {BACKUP_RUN}."}]},
        ])

        def deploy(_graphql, service, commit, ready):
            self.assertEqual((service, commit), (BACKUP, SHA))
            self.assertFalse(ready(deployment))
            self.assertTrue(ready(deployment))

        with (patch("railway_staging_cutover.set_worker_variables") as variables,
              patch("railway_staging_cutover.deploy_service", side_effect=deploy)):
            self.assertEqual(verify_railway_backup(graphql, SHA), BACKUP_RUN)
        self.assertEqual([call.args[1] for call in graphql.call_args_list], [{"id": deployment}] * 2)
        self.assertEqual([call.args[-1] for call in variables.call_args_list],
                         [{"RAILWAY_STAGING_BACKUP_ENABLED": "1"}, {"RAILWAY_STAGING_BACKUP_ENABLED": "0"}])
