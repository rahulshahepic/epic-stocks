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
        inputs = workflow["on"]["workflow_dispatch"]["inputs"]
        self.assertEqual(inputs["remove_production_redis_legacy"]["type"], "boolean")
        self.assertEqual(inputs["remove_production_redis_legacy"]["default"], "false")
        for name in ("production_legacy_count", "production_legacy_bytes"):
            self.assertEqual(inputs[name]["type"], "number")
            self.assertEqual(inputs[name]["default"], "0")
        self.assertEqual(workflow["permissions"], {"contents": "read"})

        jobs = workflow["jobs"]
        evidence = jobs["staging-evidence"]
        self.assertEqual(evidence["if"], "github.event_name == 'push' && github.ref == 'refs/heads/main'")
        self.assertEqual(evidence["outputs"], {"reuse": "${{ steps.evidence.outputs.reuse }}"})
        tests = jobs["test-deploy-commit"]
        self.assertEqual(tests["uses"], "./.github/workflows/test.yml")
        self.assertEqual(tests["needs"], "staging-evidence")
        self.assertEqual(tests["if"], "${{ !cancelled() && needs.staging-evidence.outputs.reuse != 'true' "
                         "&& !inputs.prepare_production_railway "
                         "&& (!inputs.railway_cutover_phase || inputs.railway_cutover_phase == 'none') "
                         "&& (!inputs.production_railway_cutover_phase || inputs.production_railway_cutover_phase == 'none') }}")
        self.assertEqual(jobs["caddy-validate"]["if"],
                         "${{ !inputs.prepare_production_railway && "
                         "(!inputs.railway_cutover_phase || inputs.railway_cutover_phase == 'none') "
                         "&& (!inputs.production_railway_cutover_phase || inputs.production_railway_cutover_phase == 'none') }}")
        queue = jobs["production-release-queue"]
        self.assertEqual(set(queue["needs"]), {"caddy-validate", "staging-evidence", "test-deploy-commit"})
        self.assertEqual(
            " ".join(queue["if"].split()),
            "${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' && "
            "needs.caddy-validate.result == 'success' && "
            "(needs.test-deploy-commit.result == 'success' || "
            "(needs.test-deploy-commit.result == 'skipped' && needs.staging-evidence.result == 'success' && "
            "needs.staging-evidence.outputs.reuse == 'true')) }}",
        )
        self.assertEqual(queue["permissions"], {"contents": "read", "actions": "write"})
        self.assertNotIn("environment", queue)
        self.assertNotIn("concurrency", queue)
        self.assertEqual(queue["outputs"], {"current": "${{ steps.queue.outputs.current }}"})
        self.assertEqual(queue["steps"][-1]["env"], {"GH_TOKEN": "${{ github.token }}"})
        self.assertEqual(queue["steps"][-1]["run"], "node scripts/supersede_production_releases.mjs")
        for key, job in jobs.items():
            if key != "production-release-queue":
                self.assertNotEqual(job.get("permissions", {}).get("actions"), "write")
        self.assertEqual(set(jobs["deploy"]["needs"]), {
            "caddy-validate", "staging-evidence", "test-deploy-commit", "production-release-queue",
        })
        self.assertEqual(
            " ".join(jobs["deploy"]["if"].split()),
            "${{ !cancelled() && !inputs.prepare_production_railway && needs.caddy-validate.result == 'success' && "
            "(github.event_name != 'push' || github.ref != 'refs/heads/main' || "
            "(needs.production-release-queue.result == 'success' && needs.production-release-queue.outputs.current == 'true')) && "
            "(!inputs.production_railway_cutover_phase || inputs.production_railway_cutover_phase == 'none') && "
            "(github.event_name != 'workflow_dispatch' || !inputs.railway_candidate || "
            "(github.ref == 'refs/heads/staging' && github.actor == 'rahulshahepic' && "
            "github.triggering_actor == 'rahulshahepic' && !inputs.remove_staging_redis_legacy && "
            "!inputs.remove_production_redis_legacy)) && "
            "(github.event_name != 'workflow_dispatch' || !inputs.remove_staging_redis_legacy || "
            "github.ref == 'refs/heads/staging') && "
            "(github.event_name != 'workflow_dispatch' || !inputs.remove_production_redis_legacy || "
            "(github.ref == 'refs/heads/main' && github.actor == 'rahulshahepic')) && "
            "(needs.test-deploy-commit.result == 'success' || "
            "(needs.test-deploy-commit.result == 'skipped' && "
            "needs.staging-evidence.result == 'success' && "
            "needs.staging-evidence.outputs.reuse == 'true')) }}",
        )
        self.assertEqual(
            jobs["deploy"]["environment"],
            "${{ github.ref_name == 'main' && 'production' || 'staging' }}",
        )

    def test_staging_routing_keeps_the_vps_and_scopes_railway_token(self):
        workflow = read_workflow("deploy.yml")
        self.assertEqual(
            workflow["on"]["workflow_dispatch"]["inputs"]["railway_candidate"],
            {"description": "Verify the Railway candidate without changing shared staging", "type": "boolean", "default": "false"},
        )
        steps = workflow["jobs"]["deploy"]["steps"]
        vps = next(step for step in steps if step.get("name") == "Deploy to VPS")
        railway = next(step for step in steps if step.get("name") == "Deploy the tested staging commit to Railway")
        production = next(step for step in steps if step.get("name") == "Deploy the approved production commit to Railway")
        self.assertEqual(production["if"], "github.ref == 'refs/heads/main'")
        self.assertLess(steps.index(vps), steps.index(railway))
        self.assertEqual(
            vps["if"],
            "github.ref == 'refs/heads/staging' && (steps.staging-route.outputs.target == 'hetzner' "
            "|| steps.staging-route.outputs.target == 'both')",
        )
        self.assertEqual(railway["if"], "github.ref == 'refs/heads/staging' && steps.staging-route.outputs.target != 'hetzner'")
        self.assertEqual(
            railway["env"]["RAILWAY_STAGING_DEPLOY_TOKEN"],
            "${{ secrets.RAILWAY_STAGING_DEPLOY_TOKEN || secrets.RAILWAY_STAGING_TRANSFER_TOKEN }}",
        )
        self.assertEqual(
            vps["env"]["RAILWAY_STAGING_DEPLOY_TOKEN"],
            "${{ github.ref == 'refs/heads/staging' && "
            "(secrets.RAILWAY_STAGING_DEPLOY_TOKEN || secrets.RAILWAY_STAGING_TRANSFER_TOKEN) || '' }}",
        )
        self.assertEqual(vps["env"]["RAILWAY_REHEARSAL_WORKER_ID"],
                         "${{ github.ref == 'refs/heads/staging' && vars.RAILWAY_REHEARSAL_WORKER_ID || '' }}")
        for step in steps:
            if step not in (railway, vps):
                self.assertNotIn("RAILWAY_STAGING_DEPLOY_TOKEN", repr(step))

    def test_production_legacy_selection_requires_manual_main_owner_opt_in(self):
        import os
        import subprocess
        step = next(step for step in read_workflow("deploy.yml")["jobs"]["deploy"]["steps"] if step.get("name") == "Deploy to VPS")
        script = step["with"]["script"]
        selection = script[script.index("legacy_args=()"):script.index("# Serialize changes to this checkout")]
        relay_values = {
            "RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET": "secrets",
            "RAILWAY_RESTORE_MAILBOX_ACCOUNT_ID": "vars",
            "RAILWAY_RESTORE_MAILBOX_BUCKET": "vars",
            "RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID": "secrets",
            "RAILWAY_RESTORE_MAILBOX_SECRET_ACCESS_KEY": "secrets",
        }
        self.assertEqual(set(step["with"]["envs"].split(",")), {
            "APPROVED_LEGACY_COUNT", "APPROVED_LEGACY_BYTES", "RAILWAY_STAGING_DEPLOY_TOKEN", "RAILWAY_REHEARSAL_WORKER_ID",
            *relay_values,
        })
        for name, source in relay_values.items():
            self.assertEqual(step["env"][name], "${{ github.ref == 'refs/heads/main' && " + source + "." + name + " || '' }}")
        from itertools import product
        for event, branch, actor, staging, production in product(
            ("push", "workflow_dispatch"), ("staging", "main"), ("rahulshahepic", "collaborator"),
            ("false", "true"), ("false", "true"),
        ):
            with self.subTest(event=event, branch=branch, actor=actor, staging=staging, production=production):
                replacements = {"github.event_name": event, "github.ref": "refs/heads/" + branch,
                                "github.actor": actor, "inputs.remove_staging_redis_legacy": staging,
                                "inputs.remove_production_redis_legacy": production}
                selected = selection
                for key, value in replacements.items():
                    selected = selected.replace("${{ " + key + " }}", value)
                result = subprocess.run(["bash", "-eu", "-c", selected + '\nprintf "%s\\n" "${legacy_args[@]}"'],
                                        env=dict(os.environ, APPROVED_LEGACY_COUNT="12", APPROVED_LEGACY_BYTES="34"),
                                        capture_output=True, text=True, check=True)
                expected = []
                if branch == "staging" and staging == "true":
                    expected = ["--remove-staging-legacy"]
                elif event == "workflow_dispatch" and branch == "main" and actor == "rahulshahepic" and production == "true":
                    expected = ["--remove-production-legacy", "12", "34"]
                self.assertEqual(result.stdout.split(), expected)

    def test_railway_mailbox_probe_only_runs_on_main_and_keeps_deploying_on_failure(self):
        import subprocess

        step = next(step for step in read_workflow("deploy.yml")["jobs"]["deploy"]["steps"]
                    if step.get("name") == "Deploy to VPS")
        script = step["with"]["script"]
        boundary = script.index("--check-railway-mailbox")
        start = script.rindex("\n\n", 0, boundary)
        check = script[start:script.index("\n\n", boundary)]
        for branch, exit_code in (("main", 0), ("main", 1), ("staging", 1)):
            with self.subTest(branch=branch, exit_code=exit_code):
                stub = 'systemd-run() { printf "%s\\n" "$@"; return ' + str(exit_code) + "; }\n"
                probe = check.replace("${{ github.ref }}", "refs/heads/" + branch)
                result = subprocess.run(["bash", "-eu", "-c", stub + probe + "\necho continued"],
                                        capture_output=True, text=True, check=True)
                output = result.stdout.splitlines()
                self.assertEqual(output[-1], "continued")
                self.assertEqual("--property=EnvironmentFile=/etc/epic-stocks/backup.env" in output,
                                 branch == "main")
                self.assertEqual("--check-railway-mailbox" in output, branch == "main")
                self.assertEqual(any(line.startswith("::warning::") for line in output),
                                 branch == "main" and exit_code == 1)

    def test_railway_move_dispatch_has_a_staging_only_gate_and_can_resume_old_commit(self):
        workflow = read_workflow("deploy.yml")
        phase = workflow["on"]["workflow_dispatch"]["inputs"]["railway_cutover_phase"]
        self.assertEqual(phase["default"], "none")
        self.assertEqual(phase["options"], ["none", "prepare", "activate", "repair", "abort"])
        job = workflow["jobs"]["railway-staging-cutover"]
        self.assertEqual(job["environment"], "staging")
        for clause in ("github.repository == 'rahulshahepic/epic-stocks'", "github.ref == 'refs/heads/staging'",
                       "github.event_name == 'workflow_dispatch'", "github.actor == 'rahulshahepic'",
                       "github.triggering_actor == 'rahulshahepic'"):
            self.assertIn(clause, job["if"])
        self.assertEqual(job["concurrency"], {"group": "epic-deploy-staging", "queue": "max"})
        verify, run = job["steps"]
        self.assertNotIn("if", verify)
        self.assertIn("git/ref/heads/staging", verify["run"])
        self.assertNotIn("if", run)
        script = run["with"]["script"]
        self.assertIn("flock -w 60", script)
        self.assertIn('test "$(git rev-parse FETCH_HEAD)" = "$CUTOVER_COMMIT"', script)
        self.assertIn('git archive "$CUTOVER_COMMIT" ops backend/services', script)
        self.assertIn('"$cutover_code/ops/railway_staging_cutover.py" "$CUTOVER_PHASE" "$CUTOVER_COMMIT"', script)
        self.assertNotIn("/usr/local/lib/epic-stocks/railway_staging_cutover.py", script)

    def test_production_move_uses_owner_gate_and_the_running_host_commit_to_resume(self):
        workflow = read_workflow("deploy.yml")
        job = workflow["jobs"]["railway-production-cutover"]
        self.assertEqual(job["environment"], "production")
        for clause in ("github.repository == 'rahulshahepic/epic-stocks'", "github.ref == 'refs/heads/main'",
                       "github.event_name == 'workflow_dispatch'", "github.actor == 'rahulshahepic'",
                       "github.triggering_actor == 'rahulshahepic'", "inputs.railway_cutover_phase == 'none'",
                       "!inputs.prepare_production_railway", "!inputs.remove_production_redis_legacy"):
            self.assertIn(clause, job["if"])
        script = job["steps"][0]["with"]["script"]
        self.assertLess(script.index("flock -w 60 9"), script.index("case"))
        self.assertIn('test "$(git rev-parse FETCH_HEAD)" = "$CUTOVER_COMMIT"', script)
        self.assertIn("CUTOVER_COMMIT=$(git rev-parse HEAD)", script)
        self.assertIn('git archive "$CUTOVER_COMMIT" ops backend/services backend/scaffold', script)

    def test_hold_blocks_staging_deploy_and_live_vps_standby_retains_barriers(self):
        import json
        import subprocess
        from tempfile import TemporaryDirectory

        steps = read_workflow("deploy.yml")["jobs"]["deploy"]["steps"]
        writer = next(step for step in steps if step.get("name") == "Deploy to VPS")["with"]["script"]
        guard = writer[writer.index("railway_standby=false"):writer.index("\n\n", writer.index("railway_standby=false"))]
        for branch, phase, held, expected in (
            ("staging", "", False, "false"), ("staging", "", True, None),
            ("staging", "preparing", False, None), ("staging", "prepared", True, None),
            ("staging", "activating", True, None), ("staging", "live", True, "true"),
            ("staging", "live", False, "true"), ("main", "prepared", True, "false"),
        ):
            with self.subTest(branch=branch, phase=phase, held=held), TemporaryDirectory() as temp:
                data = Path(temp)
                if phase:
                    (data / "railway-cutover.json").write_text(json.dumps({"phase": phase}))
                if held:
                    (data / "railway-source-hold").touch()
                selected = guard.replace("${{ github.ref }}", f"refs/heads/{branch}")
                selected = selected.replace("/var/lib/epic-stocks-recovery", str(data))
                result = subprocess.run(["bash", "-eu", "-c", selected + '\nprintf "%s" "$railway_standby"'],
                                        capture_output=True, text=True, check=False)
                self.assertEqual(result.returncode, 1 if expected is None else 0)
                if expected is not None:
                    self.assertEqual(result.stdout, expected)
        self.assertIn('if [ "$railway_standby" = false ]; then\n  systemctl enable epic-stocks-jobs.timer', writer)
        self.assertIn('if [ "$railway_standby" = true ]; then\n  systemctl stop epic-stocks-backup.timer', writer)
        self.assertIn('RAILWAY_STAGING_VPS_STANDBY="$railway_standby"', writer)
        self.assertIn('if [ "$railway_standby" = false ]; then\n  # Restore full site', writer)

    def test_retained_vps_backups_keep_their_existing_path_until_standby(self):
        import subprocess
        from tempfile import TemporaryDirectory

        installer = (WORKFLOWS.parents[1] / "ops" / "install_backup.sh").read_text()
        self.assertNotIn("awscli", installer)
        timers = installer[installer.index("systemctl enable --now epic-stocks-recovery.timer"):]
        for environment, held, standby in (("staging", False, False), ("staging", True, False),
                                             ("staging", False, True), ("production", True, True)):
            with self.subTest(environment=environment, held=held, standby=standby), TemporaryDirectory() as temp:
                hold = Path(temp) / "railway-source-hold"
                if held:
                    hold.touch()
                selected = timers.replace("/var/lib/epic-stocks-recovery/railway-source-hold", str(hold))
                selected = selected.replace("/var/lib/epic-stocks-backup/status.json", str(Path(temp) / "status.json"))
                prefix = (f'backup_env={environment}\nRAILWAY_STAGING_VPS_STANDBY={str(standby).lower()}\n'
                          'systemctl() { printf "%s\\n" "$*"; }\n')
                result = subprocess.run(["bash", "-eu", "-c", prefix + selected], capture_output=True, text=True, check=True)
                self.assertIn("enable --now epic-stocks-recovery.path", result.stdout)
                if environment == "staging" and (held or standby):
                    self.assertNotIn("epic-stocks-backup", result.stdout)
                else:
                    self.assertIn("enable --now epic-stocks-backup.timer", result.stdout)
                    self.assertIn("enable --now epic-stocks-backup.path", result.stdout)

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
    def test_deployments_serialize_by_environment_and_production_shares_the_cutover_queue(self):
        workflow = read_workflow("deploy.yml")
        self.assertNotIn("concurrency", workflow)
        deploy = workflow["jobs"]["deploy"]
        self.assertEqual(deploy["concurrency"], {
            "group": ("${{ github.ref_name == 'main' && 'epic-production-railway-cutover' "
                      "|| 'epic-deploy-staging' }}"),
            "queue": "max",
        })
        cutover = workflow["jobs"]["railway-production-cutover"]
        self.assertEqual(cutover["concurrency"], {"group": "epic-production-railway-cutover", "queue": "max"})
        script = next(step for step in deploy["steps"] if step.get("name") == "Deploy to VPS")["with"]["script"]
        self.assertLess(script.index("flock -w"), script.index("git fetch origin"))
        self.assertLess(script.index("git rev-parse FETCH_HEAD"), script.index("docker network create"))

    def test_production_cutover_blocks_ordinary_vps_deploy_inside_lock(self):
        import subprocess
        from tempfile import TemporaryDirectory

        deploy = read_workflow("deploy.yml")["jobs"]["deploy"]
        script = next(step for step in deploy["steps"] if step.get("name") == "Deploy to VPS")["with"]["script"]
        start = script.index("if [ '${{ github.ref }}' = refs/heads/main ] && {")
        end = script.index("railway_standby=false")
        self.assertLess(script.index("flock -w"), start)
        self.assertLess(end, script.index("git fetch origin"))
        guard = script[start:end]
        with TemporaryDirectory() as state_dir:
            guard = guard.replace("/var/lib/epic-stocks-recovery", state_dir)
            invocation = guard.replace("${{ github.ref }}", "refs/heads/main")
            self.assertEqual(subprocess.run(["bash", "-c", invocation], capture_output=True).returncode, 0)
            for marker in ("railway-production-source-hold", "railway-production-cutover.json"):
                with self.subTest(marker=marker):
                    path = Path(state_dir) / marker
                    path.touch()
                    result = subprocess.run(["bash", "-c", invocation], capture_output=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn(b"cannot restart", result.stdout)
                    staging = guard.replace("${{ github.ref }}", "refs/heads/staging")
                    self.assertEqual(subprocess.run(["bash", "-c", staging], capture_output=True).returncode, 0)
                    path.unlink()

    def test_source_writer_units_honor_production_hold(self):
        units = WORKFLOWS.parents[1] / "ops" / "systemd"
        for name in ("jobs", "backup", "recovery"):
            with self.subTest(name=name):
                unit = (units / f"epic-stocks-{name}.service").read_text()
                unit_settings = unit.split("[Service]", 1)[0]
                self.assertIn(
                    "\nConditionPathExists=!/var/lib/epic-stocks-recovery/railway-production-source-hold\n",
                    unit_settings,
                )

    def test_only_successful_branch_deployments_can_tag(self):
        jobs = read_workflow("deploy.yml")["jobs"]
        tag = jobs["record-deployment"]
        self.assertEqual(tag["needs"], "deploy")
        self.assertEqual(tag["if"], "${{ !cancelled() && needs.deploy.result == 'success' && github.ref_type == 'branch' && !inputs.railway_candidate }}")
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
