"""Check the workflow dependencies without starting a real deployment."""
import unittest
from pathlib import Path

import yaml


WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"


def read_workflow(filename):
    # BaseLoader keeps the YAML 1.2 key "on" from being interpreted as a bool.
    return yaml.load((WORKFLOWS / filename).read_text(), Loader=yaml.BaseLoader)


class DeployWorkflowTests(unittest.TestCase):
    def test_key_format_checked_before_downtime(self):
        workflow = (WORKFLOWS / "deploy.yml").read_text()
        check = workflow.index("docker compose run --rm --no-deps app python -c 'import scaffold.crypto'")
        self.assertLess(workflow.index("docker compose build"), check)
        self.assertLess(check, workflow.index("docker compose down"))

    def test_push_and_manual_deploy_require_tests_before_environment_approval(self):
        workflow = read_workflow("deploy.yml")
        self.assertEqual(set(workflow["on"]["push"]["branches"]), {"staging", "main"})
        cleanup_input = workflow["on"]["workflow_dispatch"]["inputs"]["remove_staging_redis_legacy"]
        self.assertEqual(cleanup_input["type"], "boolean")
        self.assertEqual(cleanup_input["default"], "false")
        self.assertEqual(workflow["permissions"], {"contents": "read"})

        jobs = workflow["jobs"]
        evidence = jobs["staging-evidence"]
        self.assertEqual(evidence["if"], "github.event_name == 'push' && github.ref == 'refs/heads/main'")
        self.assertEqual(evidence["outputs"], {"reuse": "${{ steps.evidence.outputs.reuse }}"})
        tests = jobs["test-deploy-commit"]
        self.assertEqual(tests["uses"], "./.github/workflows/test.yml")
        self.assertEqual(tests["needs"], "staging-evidence")
        self.assertEqual(tests["if"], "${{ !cancelled() && needs.staging-evidence.outputs.reuse != 'true' }}")
        self.assertEqual(set(jobs["deploy"]["needs"]), {"caddy-validate", "staging-evidence", "test-deploy-commit"})
        self.assertEqual(
            " ".join(jobs["deploy"]["if"].split()),
            "${{ !cancelled() && needs.caddy-validate.result == 'success' && "
            "(github.event_name != 'workflow_dispatch' || !inputs.remove_staging_redis_legacy || "
            "github.ref == 'refs/heads/staging') && "
            "(needs.test-deploy-commit.result == 'success' || "
            "(needs.test-deploy-commit.result == 'skipped' && "
            "needs.staging-evidence.result == 'success' && "
            "needs.staging-evidence.outputs.reuse == 'true')) }}",
        )
        self.assertEqual(
            jobs["deploy"]["environment"],
            "${{ github.ref_name == 'main' && 'production' || 'staging' }}",
        )

    def test_reused_jobs_test_the_caller_checkout_and_keep_the_pr_check(self):
        workflow = read_workflow("test.yml")
        self.assertEqual(set(workflow["on"]), {"pull_request", "workflow_call"})
        jobs = workflow["jobs"]
        for job in ("backend", "frontend", "e2e", "e2e-compose", "caddy-validate"):
            with self.subTest(job=job):
                checkout = next(
                    step for step in jobs[job]["steps"]
                    if step.get("uses", "").startswith("actions/checkout@")
                )
                self.assertNotIn("ref", checkout.get("with", {}))
                self.assertNotIn("repository", checkout.get("with", {}))

        self.assertEqual(jobs["dependency-review"]["if"], "github.event_name == 'pull_request'")

    def test_pr_evidence_keeps_checks_and_runs_original_steps_on_fallback(self):
        workflow = read_workflow("test.yml")
        jobs = workflow["jobs"]
        self.assertEqual(
            " ".join(jobs["promotion-evidence"]["if"].split()),
            "${{ github.event_name == 'pull_request' && github.base_ref == 'main' && "
            "github.head_ref == 'staging' && github.event.pull_request.head.repo.full_name == github.repository }}",
        )
        for name in ("backend", "frontend", "e2e", "e2e-compose"):
            with self.subTest(job=name):
                job = jobs[name]
                self.assertEqual(job["needs"], "promotion-evidence")
                self.assertEqual(job["if"], "${{ !cancelled() }}")
                self.assertEqual(
                    job["env"]["REUSE_STAGING_TESTS"],
                    "${{ needs.promotion-evidence.result == 'success' && "
                    "needs.promotion-evidence.outputs.reuse == 'true' }}",
                )
                reused, *full_suite = job["steps"]
                self.assertEqual(reused["if"], "${{ env.REUSE_STAGING_TESTS == 'true' }}")
                self.assertTrue(full_suite)
                for step in full_suite:
                    self.assertIn("env.REUSE_STAGING_TESTS != 'true'", step["if"])
        self.assertNotIn("needs", jobs["dependency-review"])
        self.assertNotIn("needs", jobs["caddy-validate"])
        self.assertEqual(workflow["concurrency"]["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}")


class DeploymentRecordTests(unittest.TestCase):
    def test_staging_serializes_and_distinct_production_heads_can_await_approval(self):
        workflow = read_workflow("deploy.yml")
        self.assertNotIn("concurrency", workflow)
        deploy = workflow["jobs"]["deploy"]
        self.assertEqual(deploy["concurrency"], {
            "group": "epic-deploy-${{ github.ref_name == 'main' && github.sha || 'staging' }}",
            "queue": "max",
        })
        script = deploy["steps"][0]["with"]["script"]
        self.assertLess(script.index("flock -w"), script.index("git fetch origin"))
        self.assertLess(script.index("git rev-parse FETCH_HEAD"), script.index("docker network create"))

    def test_only_successful_branch_deployments_can_tag(self):
        jobs = read_workflow("deploy.yml")["jobs"]
        tag = jobs["record-deployment"]
        self.assertEqual(tag["needs"], "deploy")
        self.assertEqual(tag["if"], "${{ !cancelled() && needs.deploy.result == 'success' && github.ref_type == 'branch' }}")
        self.assertEqual(tag["permissions"], {"contents": "write"})
        for name, job in jobs.items():
            if name != "record-deployment":
                self.assertNotEqual(job.get("permissions", {}).get("contents"), "write")
        self.assertEqual(len(tag["steps"]), 1)
        self.assertNotIn("environment", tag)

    def test_create_readback_retry_and_failures(self):
        import os
        import subprocess

        step = read_workflow("deploy.yml")["jobs"]["record-deployment"]["steps"][0]
        self.assertEqual(step["env"]["GH_TOKEN"], "${{ github.token }}")
        mock = """
        gh() {
          echo "$@" >&2
          if [[ "$3" == POST ]]; then
            return "$POST_STATUS"
          fi
          echo "$READ_SHA"
          return "$GET_STATUS"
        }
        """
        sha = "a" * 40
        for branch, target in [("main", "production"), ("staging", "staging"), ("feature/test", "staging")]:
            for post, get, observed, ok in [
                (0, 0, sha, True), (1, 0, sha, True), (1, 0, "b" * 40, False),
                (0, 0, "b" * 40, False), (1, 1, "", False), (0, 1, sha, False),
            ]:
                with self.subTest(branch=branch, post=post, get=get, observed=observed):
                    env = dict(os.environ, GITHUB_REPOSITORY="example/demo", GITHUB_SHA=sha,
                               GITHUB_REF_NAME=branch, GITHUB_RUN_ID="123", POST_STATUS=str(post),
                               GET_STATUS=str(get), READ_SHA=observed)
                    result = subprocess.run(["bash", "-ec", mock + step["run"]], env=env,
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode == 0, ok, result.stderr)
                    tag = f"tags/deployed/{target}/123"
                    self.assertEqual(result.stderr.splitlines()[:2], [
                        f"api --method POST repos/example/demo/git/refs -f ref=refs/{tag} -f sha={sha}",
                        f"api repos/example/demo/git/ref/{tag} --jq .object.sha",
                    ])


if __name__ == "__main__":
    unittest.main()
