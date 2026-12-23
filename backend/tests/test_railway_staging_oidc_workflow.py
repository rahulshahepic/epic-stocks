import json
import os
import subprocess
import unittest
from pathlib import Path

import yaml


WORKFLOW = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "railway-staging-oidc.yml"
PROJECT_ID = "75826cc1-c4ec-48d6-823a-328195cdd422"
ENVIRONMENT_ID = "63ab966c-ebbd-4d19-b695-c76642c7059b"
SERVICE_ID = "636871ae-f36d-48b4-8475-fcc1f498a227"
CLIENT_ID = "113544699348-l61u50geehdg6ln85gd4cuja99qsn8gh.apps.googleusercontent.com"
SECRET = "synthetic-secret-must-not-appear"
MISSING = object()


def read_workflow():
    return yaml.load(WORKFLOW.read_text(), Loader=yaml.BaseLoader)


def run_transfer(scenario="success", providers=None):
    step = read_workflow()["jobs"]["transfer"]["steps"][0]
    run = step["run"]
    script = run.split("<<'JS'\n", 1)[1].rsplit("\nJS", 1)[0]
    mock = r'''
const mockScenario = process.env.MOCK_SCENARIO;
const calls = [];
globalThis.fetch = async (url, options) => {
  const payload = JSON.parse(options.body);
  const kind = payload.query.includes('projectToken') ? 'scope' : 'mutation';
  const input = payload.variables?.input;
  calls.push({
    kind,
    url,
    method: options.method,
    redirect: options.redirect,
    contentType: options.headers['Content-Type'],
    tokenMatches: options.headers['Project-Access-Token'] === process.env.RAILWAY_PROJECT_TOKEN,
    projectId: input?.projectId,
    environmentId: input?.environmentId,
    serviceId: input?.serviceId,
    providerMatches: input?.variables?.OIDC_PROVIDERS === process.env.OIDC_PROVIDERS,
    replace: input?.replace,
    skipDeploys: input?.skipDeploys,
  });
  if (kind === 'scope') {
    const projectId = mockScenario === 'wrong-project' ? 'wrong' : '75826cc1-c4ec-48d6-823a-328195cdd422';
    const environmentId = mockScenario === 'wrong-environment' ? 'wrong' : '63ab966c-ebbd-4d19-b695-c76642c7059b';
    return {ok: true, json: async () => ({data: {projectToken: {projectId, environmentId}}})};
  }
  if (mockScenario === 'graphql-error') {
    return {ok: true, json: async () => ({errors: [{message: process.env.SYNTHETIC_SECRET}]})};
  }
  return {ok: true, json: async () => ({data: {variableCollectionUpsert: true}})};
};
process.on('exit', () => console.log('MOCK_CALLS=' + JSON.stringify(calls)));
'''
    if providers is None:
        providers = [{"name": "google", "client_id": CLIENT_ID, "client_secret": SECRET}]
    env = dict(
        os.environ,
        MOCK_SCENARIO=scenario,
        RAILWAY_PROJECT_TOKEN="synthetic-token",
        SYNTHETIC_SECRET=SECRET,
    )
    if providers is not MISSING:
        env["OIDC_PROVIDERS"] = json.dumps(providers)
    result = subprocess.run(
        ["node", "--input-type=module", "-e", mock + script],
        env=env,
        capture_output=True,
        text=True,
    )
    calls_line = next(line for line in result.stdout.splitlines() if line.startswith("MOCK_CALLS="))
    return result, json.loads(calls_line.removeprefix("MOCK_CALLS="))


class RailwayStagingOidcWorkflowTests(unittest.TestCase):
    def test_trigger_is_limited_to_staging_workflow_changes(self):
        workflow = read_workflow()
        self.assertEqual(workflow["on"], {
            "push": {
                "branches": ["staging"],
                "paths": [".github/workflows/railway-staging-oidc.yml"],
            },
        })
        job = workflow["jobs"]["transfer"]
        self.assertEqual(
            job["if"],
            "github.repository == 'rahulshahepic/epic-stocks' && github.ref == 'refs/heads/staging'",
        )
        self.assertEqual(job["environment"], "staging")

    def test_success_sends_only_the_expected_non_deploying_update(self):
        result, calls = run_transfer()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["kind"], "scope")
        mutation = calls[1]
        self.assertEqual(mutation, {
            "kind": "mutation",
            "url": "https://backboard.railway.com/graphql/v2",
            "method": "POST",
            "redirect": "error",
            "contentType": "application/json",
            "tokenMatches": True,
            "projectId": PROJECT_ID,
            "environmentId": ENVIRONMENT_ID,
            "serviceId": SERVICE_ID,
            "providerMatches": True,
            "replace": False,
            "skipDeploys": True,
        })

    def test_invalid_scope_or_google_configuration_never_mutates(self):
        cases = [
            ("wrong-project", None, 1),
            ("wrong-environment", None, 1),
            ("success", MISSING, 0),
            ("success", [], 0),
            ("success", "not-an-array", 0),
            ("success", [{"name": "google", "client_id": "wrong", "client_secret": SECRET}], 0),
            ("success", [{"name": "google", "client_id": CLIENT_ID, "client_secret": ""}], 0),
        ]
        for scenario, providers, expected_calls in cases:
            with self.subTest(scenario=scenario, providers=providers):
                result, calls = run_transfer(scenario, providers)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(len(calls), expected_calls)
                self.assertNotIn("mutation", [call["kind"] for call in calls])

    def test_graphql_error_fails_without_disclosing_secret(self):
        result, calls = run_transfer("graphql-error")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call["kind"] for call in calls], ["scope", "mutation"])
        self.assertNotIn(SECRET, result.stdout)
        self.assertNotIn(SECRET, result.stderr)


if __name__ == "__main__":
    unittest.main()
