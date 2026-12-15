"""Check the workflow dependencies without starting a real deployment."""
import unittest
from pathlib import Path

import yaml


WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"


def read_workflow(filename):
    # BaseLoader keeps the YAML 1.2 key "on" from being interpreted as a bool.
    return yaml.load((WORKFLOWS / filename).read_text(), Loader=yaml.BaseLoader)


class DeployWorkflowTests(unittest.TestCase):
    def test_push_and_manual_deploy_require_tests_before_environment_approval(self):
        workflow = read_workflow("deploy.yml")
        self.assertEqual(set(workflow["on"]["push"]["branches"]), {"staging", "main"})
        self.assertIn("workflow_dispatch", workflow["on"])
        self.assertEqual(workflow["permissions"], {"contents": "read"})

        jobs = workflow["jobs"]
        self.assertEqual(jobs.get("test-deploy-commit"), {"uses": "./.github/workflows/test.yml"})
        self.assertEqual(set(jobs["deploy"]["needs"]), {"caddy-validate", "test-deploy-commit"})
        self.assertNotIn("if", jobs["deploy"])  # GitHub's default is success().
        self.assertEqual(
            jobs["deploy"]["environment"],
            "${{ github.ref_name == 'main' && 'production' || 'staging' }}",
        )

    def test_reused_jobs_test_the_caller_checkout_and_keep_the_pr_check(self):
        workflow = read_workflow("test.yml")
        self.assertEqual(set(workflow["on"]), {"pull_request", "workflow_call"})
        jobs = workflow["jobs"]
        for job in ("backend", "frontend", "e2e", "caddy-validate"):
            with self.subTest(job=job):
                self.assertNotIn("if", jobs[job])
                checkout = next(
                    step for step in jobs[job]["steps"]
                    if step.get("uses", "").startswith("actions/checkout@")
                )
                self.assertNotIn("ref", checkout.get("with", {}))
                self.assertNotIn("repository", checkout.get("with", {}))

        self.assertEqual(jobs["dependency-review"]["if"], "github.event_name == 'pull_request'")


if __name__ == "__main__":
    unittest.main()
