"""Fictional production runtime handoff; no network or live credentials."""
import importlib.util
import json
import os
import runpy
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "ops" / "railway_production_settings.py"
SPEC = importlib.util.spec_from_file_location("production_settings", SOURCE)
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)


class HandoffTest(unittest.TestCase):
    def run_transfer(self, *, wrong_scope=False, active_jobs=False, auto_deploy=False, wrong_name=False,
                     wrong_repository=False):
        mutations = []
        runtime = {k: "fictional-" + k for k in m.RUNTIME}
        backup = {k: "fictional-" + k for k in m.BACKUP_CONFIGURATION}
        backup.update(BACKUP_ACCESS_KEY_ID="fictional-source-id", BACKUP_SECRET_ACCESS_KEY="fictional-source-key")
        names = {m.WEB: "web", m.JOBS: "production-scheduled-jobs", m.BACKUP: "production-r2-backups"}

        def graphql(query, params, _step):
            if "projectToken" in query:
                return {"projectToken": {"projectId": m.PROJECT, "environmentId": "wrong" if wrong_scope else m.ENVIRONMENT}}
            if "service(id:" in query:
                service = params["id"]
                return {"service": {"id": service, "name": "wrong" if wrong_name else names[service]},
                        "serviceInstance": {"source": {"repo": "other/repo" if wrong_repository else m.REPOSITORY,
                                                       "image": None},
                                            "cronSchedule": "* * * * *" if active_jobs and service == m.JOBS else None,
                                            "healthcheckPath": "/api/health",
                                            "preDeployCommand": ["python -m railway_production_migrate"]}}
            if "AutoDeployStatus" in query:
                return {"serviceInstanceAutoDeployStatus": {"enabled": auto_deploy}}
            assert "variableCollectionUpsert" in query
            mutations.append(params["input"])
            return {"variableCollectionUpsert": True}
        if wrong_scope or active_jobs or auto_deploy is not False or wrong_name or wrong_repository:
            with self.assertRaises(m.TransferError):
                m.transfer(graphql, runtime, backup)
        else:
            m.transfer(graphql, runtime, backup)
        return mutations

    def test_prepare_only(self):
        web, jobs, backup = self.run_transfer()
        for item, target in zip((web, jobs, backup), (m.WEB, m.JOBS, m.BACKUP), strict=True):
            self.assertEqual(item["serviceId"], target)
            self.assertTrue(item["skipDeploys"])
            self.assertFalse(item["replace"])
            self.assertNotIn("DATABASE_URL", item["variables"])
            self.assertNotIn("PGDATABASE", item["variables"])
        self.assertEqual(web["variables"]["RAILWAY_PRODUCTION_CANDIDATE_PAUSED"], "1")
        self.assertEqual(web["variables"]["RAILWAY_PRODUCTION_WRITES_ENABLED"], "0")
        self.assertEqual(jobs["variables"]["RAILWAY_PRODUCTION_JOBS_ENABLED"], "0")
        self.assertEqual(backup["variables"]["RAILWAY_PRODUCTION_BACKUP_ENABLED"], "0")
        for item in (web, jobs, backup):
            self.assertNotIn("BACKUP_ACCESS_KEY_ID", item["variables"])
            self.assertNotIn("BACKUP_SECRET_ACCESS_KEY", item["variables"])
        self.assertEqual(backup["variables"]["BACKUP_BUCKET"], "fictional-BACKUP_BUCKET")
        self.assertNotIn("OIDC_PROVIDERS", jobs["variables"])
        self.assertNotIn("OIDC_PROVIDERS", backup["variables"])

    def test_workflow_preparation_is_owner_gated_and_exclusive(self):
        workflow = Path(__file__).resolve().parents[2] / ".github/workflows/deploy.yml"
        jobs = yaml.safe_load(workflow.read_text())["jobs"]
        prep = jobs["railway-production-runtime-preparation"]
        self.assertEqual(prep["environment"], "production")
        for check in ("refs/heads/main", "github.actor == 'rahulshahepic'",
                      "github.triggering_actor == 'rahulshahepic'",
                      "inputs.prepare_production_railway"):
            self.assertIn(check, prep["if"])
        for job in ("caddy-validate", "test-deploy-commit", "deploy", "railway-staging-cutover"):
            self.assertIn("!inputs.prepare_production_railway", jobs[job]["if"])

    def test_failclosed_scope(self):
        self.assertEqual(self.run_transfer(wrong_scope=True), [])

    def test_failclosed_active_jobs(self):
        self.assertEqual(self.run_transfer(active_jobs=True), [])

    def test_refuses_wrong_target_or_automatic_deploys(self):
        for options in ({"auto_deploy": True}, {"auto_deploy": None}, {"wrong_name": True}, {"wrong_repository": True}):
            with self.subTest(**options):
                self.assertEqual(self.run_transfer(**options), [])

    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.runtime = {
            "APP_ENV": "production", "DOMAIN": m.DOMAIN, "ADMIN_EMAIL": "owner@example.test",
            "OIDC_PROVIDERS": json.dumps([{"name": "google", "client_id": "fictional-id", "client_secret": "fictional"}]),
            "JWT_SECRET": "j" * 32, "KEY_ENCRYPTION_KEY": "a" * 64, "RECOVERY_LEDGER_EPOCH": "b" * 32,
        }
        secrets = self.root / ".secrets"
        secrets.mkdir()
        for name in ("JWT_SECRET", "KEY_ENCRYPTION_KEY"):
            (secrets / name.lower()).write_text(self.runtime[name] + "\n")
        (secrets / "unsubscribe_secret").write_text("different-unused-value-in-a-file\n")

    def read_source(self, **changes):
        source = {**self.runtime, **changes}
        with (
            patch.dict(os.environ, {m.TOKEN_NAME: "fictional-project-token"}),
            patch.object(m.subprocess, "run", return_value=SimpleNamespace(stdout=json.dumps(source))) as run,
        ):
            try:
                return m.source_settings(self.root)
            finally:
                self.assertNotIn(m.TOKEN_NAME, run.call_args.kwargs["env"])
                self.assertIn("UNSUBSCRIBE_SECRET", run.call_args.args[0])

    def test_source_uses_the_effective_unsubscribe_key(self):
        from scaffold import email_sender

        signing_module = SimpleNamespace(JWT_SECRET=self.runtime["JWT_SECRET"])
        with patch.dict(sys.modules, {"scaffold.auth": signing_module}):
            for effective in ("", "fictional-dedicated-key"):
                with self.subTest(uses_dedicated_key=bool(effective)):
                    transferred = self.read_source(UNSUBSCRIBE_SECRET=effective) if effective else self.read_source()
                    self.assertEqual(transferred["APP_URL"], "https://" + m.DOMAIN)
                    self.assertEqual(transferred["DOMAIN"], m.DOMAIN)
                    self.assertEqual(transferred["UNSUBSCRIBE_SECRET"], effective)
                    with patch.dict(os.environ, {"UNSUBSCRIBE_SECRET": effective}):
                        token = email_sender.generate_unsubscribe_token("user@example.test", "notify")
                    with patch.dict(os.environ, {"UNSUBSCRIBE_SECRET": transferred["UNSUBSCRIBE_SECRET"]}):
                        self.assertTrue(email_sender.verify_unsubscribe_token(token, "user@example.test", "notify"))

    def test_source_refuses_wrong_environment_domain_and_persisted_keys(self):
        for changes in (
            {"APP_ENV": "staging"}, {"DOMAIN": "other.example.test"},
            {"JWT_SECRET": "k" * 32}, {"KEY_ENCRYPTION_KEY": "c" * 64},
        ):
            with self.subTest(field=next(iter(changes))), self.assertRaises(m.TransferError):
                self.read_source(**changes)

    def test_backup_uses_admin_saved_settings_and_never_copies_storage_credentials(self):
        from services import backup_protocol

        envfile = self.root / "backup.env"
        envfile.write_text(
            "BACKUP_R2_ACCOUNT_ID=" + "d" * 32 + "\nBACKUP_BUCKET=fictional-default\n"
            "BACKUP_ACCESS_KEY_ID=fictional-source-id\nBACKUP_SECRET_ACCESS_KEY=fictional-source-key\n"
        )
        envfile.chmod(0o600)
        (self.root / "settings.json").write_text(json.dumps({
            "version": 1, "environment": "production", "account_id": "e" * 32,
            "bucket": "fictional-saved", "enabled": True, "recipient": "age1" + "q" * 58, "retention_days": 17,
        }))
        with (
            patch.object(m, "BACKUP_ENV_FILE", envfile),
            patch.object(backup_protocol, "CONFIG_DIR", self.root),
            patch.object(sys, "path", [str(ROOT / "ops"), *sys.path]),
        ):
            configuration = m.backup_settings()
            self.assertEqual(configuration["BACKUP_BUCKET"], "fictional-saved")
            self.assertEqual(configuration["BACKUP_R2_ACCOUNT_ID"], "e" * 32)
            self.assertEqual(configuration["BACKUP_RETENTION_DAYS"], "17")
            self.assertEqual(set(configuration), set(m.BACKUP_CONFIGURATION))
            envfile.chmod(0o640)
            with self.assertRaises(m.TransferError):
                m.backup_settings()

    def test_entry_point_redacts_exceptions(self):
        with (
            patch.dict(sys.modules, {"railway_staging_rehearsal": SimpleNamespace(railway=lambda *_: None)}),
            patch.dict(os.environ, {m.TOKEN_NAME: "fictional-private-token"}),
            patch.object(Path, "cwd", return_value=Path("/opt/epic-stocks")),
            patch("subprocess.run", side_effect=OSError("fictional-private-source-details")),
            self.assertRaises(SystemExit) as failure,
        ):
            runpy.run_path(str(SOURCE), run_name="__main__")
        self.assertEqual(
            str(failure.exception),
            "Production runtime handoff failed; no source or DNS changes were requested.",
        )


if __name__ == "__main__":
    unittest.main()
