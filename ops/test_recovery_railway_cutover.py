"""Staging-only cutover and interruption regression tests."""
import os
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from railway_staging_cutover import (
    CANONICAL, CRON, JOURNAL, LEDGER, WEB, RehearsalError, cutover,
    deploy_service, final_copy, prepare_auxiliaries, web_settings,
)
from recovery_worker import atomic_json
from services.backup_protocol import read_json
from staging_backup_migration import EXCLUDED_TABLES, OAUTH_TABLES


SHA = "a" * 40
EPOCH = "b" * 32
NEXT_SHA = "c" * 40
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
        self.addCleanup(patch.stopall)
        self.freeze = patch("railway_staging_cutover.source.maintenance").start()
        patch("railway_staging_cutover.source.require_open_site").start()
        patch("railway_staging_cutover.source.compose", return_value=EPOCH.encode()).start()
        patch("railway_staging_cutover.command").start()
        patch("railway_staging_cutover.railway_config", return_value=("worker", "staging-token", self.folder)).start()
        self.source_commit = patch("railway_staging_cutover.backup._commit", return_value=SHA).start()
        self.scope = patch("railway_staging_cutover.verify_worker").start()
        patch("railway_staging_cutover.require_service", return_value={}).start()
        self.health = patch("railway_staging_cutover.health", return_value=False).start()
        self.target = patch("railway_staging_cutover.set_worker_variables").start()
        self.deploy = patch("railway_staging_cutover.deploy_web").start()
        self.aux_deploy = patch("railway_staging_cutover.deploy_service").start()
        self.configure = patch("railway_staging_cutover.configure_service").start()

    def invoke(self, phase, commit=SHA):
        return cutover(commit, phase, {"RECOVERY_LEDGER_EPOCH": EPOCH}, self.folder, self.hold)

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
        self.assertEqual(read_json(self.journal), {"phase": "prepared", "commit": SHA, "database": "scratch"})
        self.assertEqual(self.target.call_args.args[1:], (WEB, {**settings, **ledger}))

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
        self.source_commit.return_value = NEXT_SHA
        self.invoke("activate", NEXT_SHA)
        self.assertEqual(read_json(self.journal)["phase"], "live")
        self.assertTrue(self.hold.exists())
        self.assertEqual(self.deploy.call_args.args[-1], SHA)
        self.assertEqual(self.aux_deploy.call_args.args[1:3], (CRON, SHA))
        self.assertEqual(self.configure.call_args.kwargs, {"cronSchedule": "*/15 * * * *"})


class StagingCutoverPartsTests(unittest.TestCase):
    def test_web_carries_original_settings_and_refuses_missing_unsubscribe_key(self):
        with tempfile.TemporaryDirectory() as scratch:
            folder = Path(scratch)
            secrets_dir = folder / ".secrets"
            secrets_dir.mkdir()
            (secrets_dir / "jwt_secret").write_text("fictional-jwt")
            (secrets_dir / "key_encryption_key").write_text("fictional-kek")
            settings = {"APP_ENV": "staging", "DOMAIN": "staging.epic-stocks.com", "ADMIN_EMAIL": "ops@example.net",
                        "OIDC_PROVIDERS": '[{"name":"google","client_secret":"fixture"}]',
                        "UNSUBSCRIBE_SECRET": "fictional-unsubscribe", "EMAIL_PROVIDER": "fixture",
                        "VAPID_PRIVATE_KEY": "fictional-vapid", "EPIC_MODE": "true",
                        "CHATGPT_UI_ORIGIN": "https://chatgpt.com", "CLIENT_IP_HEADER": "CF-Connecting-IP",
                        "TRUSTED_PROXY_HOPS": "2"}
            (folder / ".env").write_text("\n".join(f"{k}={v}" for k, v in settings.items()))
            result = web_settings(folder, "verified_snapshot")
            for name in ("ADMIN_EMAIL", "OIDC_PROVIDERS", "UNSUBSCRIBE_SECRET", "EMAIL_PROVIDER", "VAPID_PRIVATE_KEY",
                         "EPIC_MODE", "CHATGPT_UI_ORIGIN"):
                self.assertEqual(result[name], settings[name])
            self.assertNotIn("CLIENT_IP_HEADER", result)
            self.assertNotIn("TRUSTED_PROXY_HOPS", result)
            self.assertEqual(result["JWT_SECRET"], "fictional-jwt")
            self.assertEqual(result["KEY_ENCRYPTION_KEY"], "fictional-kek")
            self.assertEqual(result["DATABASE_URL"].rsplit("/", 1)[-1], "verified_snapshot")
            self.assertEqual((result["STAGING_RAILWAY_PAUSED"], result["RUN_MIGRATIONS_ON_STARTUP"]), ("1", "0"))
            del settings["UNSUBSCRIBE_SECRET"]
            (folder / ".env").write_text("\n".join(f"{k}={v}" for k, v in settings.items()))
            with self.assertRaisesRegex(RehearsalError, "unsubscribe"):
                web_settings(folder, "verified_snapshot")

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
        self.assertEqual(pause.call_count, 2)

    def test_auxiliary_secrets_and_scheduler_are_isolated_to_dedicated_services(self):
        with (patch("railway_staging_cutover.require_service", return_value={}) as service,
              patch("railway_staging_cutover.Ledger.configured"),
              patch("railway_staging_cutover.configure_service") as configure,
              patch("railway_staging_cutover.set_worker_variables") as variables,
              patch("railway_staging_cutover.connect_service"),
              patch("railway_staging_cutover.deploy_service") as deploy):
            settings = prepare_auxiliaries(Mock(), SHA, {"DATABASE_URL": "fixture", "OIDC_PROVIDERS": "private"},
                                           {"RECOVERY_LEDGER_EPOCH": EPOCH, "RECOVERY_LEDGER_SECRET_ACCESS_KEY": "private"})
        self.assertEqual(settings["RECOVERY_LEDGER_EPOCH"], EPOCH)
        self.assertEqual(service.call_args_list[1].kwargs, {"idle_cron": True})
        self.assertEqual(deploy.call_args.args[1:3], (LEDGER, SHA))
        ledger_set, cron_set = [call.args[1:] for call in variables.call_args_list]
        self.assertEqual(ledger_set[0], LEDGER)
        self.assertEqual(ledger_set[1]["RECOVERY_LEDGER_SECRET_ACCESS_KEY"], "private")
        self.assertEqual(cron_set[0], CRON)
        self.assertEqual(cron_set[1]["RAILWAY_STAGING_JOBS_ENABLED"], "0")
        self.assertNotIn("RECOVERY_LEDGER_SECRET_ACCESS_KEY", cron_set[1])
        self.assertNotIn("OIDC_PROVIDERS", cron_set[1])
        self.assertIn("python -m scheduled_jobs", configure.call_args.kwargs["startCommand"])
        self.assertNotIn("cronSchedule", configure.call_args.kwargs)
