import json
import shutil
import subprocess
import unittest
from pathlib import Path

import yaml


WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/railway-staging-oidc-preflight.yml"
CLIENT_ID = "113544699348-l61u50geehdg6ln85gd4cuja99qsn8gh.apps.googleusercontent.com"
SECRET = "synthetic-oauth-secret-must-not-appear"
TOKEN = "synthetic-railway-token-must-not-appear"
PROVIDERS = json.dumps([{"name": "google", "client_id": CLIENT_ID, "client_secret": SECRET}])
MOCK = r"""
const scenario = process.env.MOCK_SCENARIO;
const expectedToken = process.env.RAILWAY_PROJECT_TOKEN.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
globalThis.fetch = async (url, options) => {
  console.log('API call');
  if (url !== 'https://backboard.railway.com/graphql/v2' ||
      options.method !== 'POST' || options.redirect !== 'error' ||
      options.headers['Project-Access-Token'] !== expectedToken ||
      options.body.includes(process.env.SYNTHETIC_SECRET) ||
      JSON.parse(options.body).query !== 'query { projectToken { projectId environmentId } }') {
    console.log('Unexpected API request');
    throw new Error(process.env.SYNTHETIC_SECRET);
  }
  if (scenario === 'network') throw new Error(process.env.SYNTHETIC_SECRET);
  if (scenario === 'denied') return {ok: false, status: 403};
  if (scenario === 'http') return {ok: false, status: 503};
  return {
    ok: true,
    json: async () => {
      if (scenario === 'malformed-response') throw new Error(process.env.SYNTHETIC_SECRET);
      if (scenario === 'graphql') return {errors: [{message: process.env.SYNTHETIC_SECRET}]};
      if (scenario === 'no-scope') return {data: {projectToken: null}};
      return {data: {projectToken: {
        projectId: '75826cc1-c4ec-48d6-823a-328195cdd422',
        environmentId: scenario === 'wrong-scope' ? 'wrong' : '63ab966c-ebbd-4d19-b695-c76642c7059b',
      }}};
    },
  };
};
"""


def read_workflow():
    return yaml.load(WORKFLOW.read_text(), Loader=yaml.BaseLoader)


def run_preflight(scenario, providers, token):
    run = read_workflow()["jobs"]["preflight"]["steps"][0]["run"]
    script = run.split("<<'JS'\n", 1)[1].rsplit("\nJS", 1)[0]
    result = subprocess.run(
        [shutil.which("node"), "--input-type=module", "-e", MOCK + script],
        env={
            "MOCK_SCENARIO": scenario,
            "OIDC_PROVIDERS": providers,
            "RAILWAY_PROJECT_TOKEN": token,
            "SYNTHETIC_SECRET": SECRET,
        },
        capture_output=True,
        text=True,
        timeout=5,
    )
    return result


class RailwayStagingOidcPreflightTests(unittest.TestCase):
    def test_preflight_runs_only_on_staging(self):
        workflow = read_workflow()
        assert workflow["on"] == {
            "push": {
                "branches": ["staging"],
                "paths": [".github/workflows/railway-staging-oidc-preflight.yml"],
            },
        }
        assert workflow["permissions"] == {}
        job = workflow["jobs"]["preflight"]
        assert job["if"] == "github.repository == 'rahulshahepic/epic-stocks' && github.ref == 'refs/heads/staging'"
        assert job["environment"] == "staging"
        assert len(job["steps"]) == 1

    def test_preflight_reports_only_safe_diagnostics(self):
        cases = [
            ("success", PROVIDERS, TOKEN, 1, "Google configuration and Railway staging token scope passed."),
            ("success", PROVIDERS, "", 0, "Missing Railway project token."),
            ("success", PROVIDERS, "   ", 0, "Missing Railway project token."),
            ("success", PROVIDERS, TOKEN + "\n", 1,
             "Google configuration and Railway staging token scope passed."),
            ("success", PROVIDERS, TOKEN + "\ninside", 0,
             "Railway project token contains unsupported characters."),
            ("success", PROVIDERS, TOKEN + "\N{RIGHT SINGLE QUOTATION MARK}", 0,
             "Railway project token contains unsupported characters."),
            ("success", PROVIDERS, "\N{ZERO WIDTH NO-BREAK SPACE}" + TOKEN, 0,
             "Railway project token contains unsupported characters."),
            ("success", "", TOKEN, 0, "Missing Google sign-in configuration."),
            ("success", "{", TOKEN, 0, "Google sign-in configuration is not valid JSON."),
            ("success", "null", TOKEN, 0, "Sign-in configuration is not a provider array."),
            ("success", "[null]", TOKEN, 0, "Google provider is missing."),
            ("success", PROVIDERS.replace(CLIENT_ID, "another-client"), TOKEN, 0,
             "Google client ID does not match the expected staging client."),
            ("success", PROVIDERS.replace(SECRET, " "), TOKEN, 0,
             "The matching Google provider has no client secret."),
            ("network", PROVIDERS, TOKEN, 1, "Railway token lookup could not reach the API."),
            ("denied", PROVIDERS, TOKEN, 1, "Railway denied the token lookup at the HTTP layer."),
            ("http", PROVIDERS, TOKEN, 1, "Railway token lookup returned an HTTP error."),
            ("malformed-response", PROVIDERS, TOKEN, 1, "Railway token lookup returned invalid JSON."),
            ("graphql", PROVIDERS, TOKEN, 1, "Railway rejected the GraphQL token lookup."),
            ("no-scope", PROVIDERS, TOKEN, 1, "Railway token lookup returned no scope."),
            ("wrong-scope", PROVIDERS, TOKEN, 1,
             "Railway project token is scoped to a different project or environment."),
        ]
        for scenario, providers, token, calls, expected in cases:
            with self.subTest(expected=expected):
                result = run_preflight(scenario, providers, token)
                success = expected.endswith("passed.")
                assert result.returncode == (0 if success else 1)
                assert result.stdout.splitlines() == ["API call"] * calls + ([expected] if success else [])
                assert result.stderr.splitlines() == ([] if success else [expected])
