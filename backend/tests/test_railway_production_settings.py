"""Fictional production runtime handoff; no network or live credentials."""
import importlib.util
from pathlib import Path
import unittest

import yaml

SPEC = importlib.util.spec_from_file_location(
    "production_settings", Path(__file__).resolve().parents[2] / "ops" / "railway_production_settings.py")
# backend/tests -> repository root
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)


class HandoffTest(unittest.TestCase):
    def run_transfer(self, *, wrong_scope=False, active_jobs=False):
        mutations = []
        runtime = {k: "fictional-" + k for k in (*m.RUNTIME, "UNSUBSCRIBE_SECRET")}
        backup = {"BACKUP_ACCESS_KEY_ID": "fictional", "BACKUP_SECRET_ACCESS_KEY": "fictional"}
        names = {m.WEB: "web", m.JOBS: "production-scheduled-jobs", m.BACKUP: "production-r2-backups"}

        def graphql(query, params, step):
            if "projectToken" in query:
                return {"projectToken": {"projectId": m.PROJECT, "environmentId": "wrong" if wrong_scope else m.ENVIRONMENT}}
            if "service(id:" in query:
                service = params["id"]
                return {"service": {"id": service, "name": names[service]},
                        "serviceInstance": {"source": {"repo": m.REPOSITORY, "image": None},
                                            "cronSchedule": "* * * * *" if active_jobs and service == m.JOBS else None,
                                            "healthcheckPath": "/api/health",
                                            "preDeployCommand": ["python -m railway_production_migrate"]}}
            if "AutoDeployStatus" in query:
                return {"serviceInstanceAutoDeployStatus": {"enabled": False}}
            assert "variableCollectionUpsert" in query
            mutations.append(params["input"])
            return {"variableCollectionUpsert": True}
        if wrong_scope or active_jobs:
            with self.assertRaises(m.TransferError):
                m.transfer(graphql, runtime, backup)
        else:
            m.transfer(graphql, runtime, backup)
        return mutations

    def test_prepare_only(self):
        web, jobs, backup = self.run_transfer()
        for item, target in zip((web, jobs, backup), (m.WEB, m.JOBS, m.BACKUP)):
            self.assertEqual(item["serviceId"], target)
            self.assertTrue(item["skipDeploys"])
            self.assertFalse(item["replace"])
            self.assertNotIn("DATABASE_URL", item["variables"])
            self.assertNotIn("PGDATABASE", item["variables"])
        self.assertEqual(web["variables"]["RAILWAY_PRODUCTION_CANDIDATE_PAUSED"], "1")
        self.assertEqual(web["variables"]["RAILWAY_PRODUCTION_WRITES_ENABLED"], "0")
        self.assertEqual(jobs["variables"]["RAILWAY_PRODUCTION_JOBS_ENABLED"], "0")
        self.assertEqual(backup["variables"]["RAILWAY_PRODUCTION_BACKUP_ENABLED"], "0")
        for item in (web, jobs):
            self.assertNotIn("BACKUP_SECRET_ACCESS_KEY", item["variables"])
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


if __name__ == "__main__":
    unittest.main()
