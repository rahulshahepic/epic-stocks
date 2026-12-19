"""Find staging deployment evidence for a tree-preserving promotion."""

import json
import os
import subprocess
from pathlib import Path
from time import monotonic, sleep
from urllib.parse import urlencode
from urllib.request import Request, urlopen


REQUIRED_STAGING_JOBS = {
    "test-deploy-commit / backend",
    "test-deploy-commit / frontend",
    "test-deploy-commit / e2e",
    "test-deploy-commit / e2e-compose",
    "test-deploy-commit / caddy-validate",
    "caddy-validate",
    "deploy",
    "record-deployment",
}


class EvidencePending(Exception):
    """The matching staging push run is missing or has not finished yet."""

    def __init__(self, *, missing=False):
        super().__init__()
        self.missing = missing


def promotion_parent(before, commit, git):
    parents = git("show", "-s", "--format=%P", commit).split()
    if len(parents) != 2 or parents[0] != before:
        return None
    staging = parents[1]
    if git("rev-parse", f"{commit}^{{tree}}") != git("rev-parse", f"{staging}^{{tree}}"):
        return None
    return staging


def find_evidence(staging, repository, get, *, wait=False):
    query = urlencode({"branch": "staging", "event": "push", "head_sha": staging, "per_page": 1})
    runs = get(f"actions/workflows/deploy.yml/runs?{query}")["workflow_runs"]
    if not runs:
        if wait:
            raise EvidencePending(missing=True)
        return None

    run = runs[0]
    if (
        run["head_sha"] != staging
        or run["head_branch"] != "staging"
        or run["head_repository"]["full_name"] != repository
        or run["event"] != "push"
        or run["path"] != ".github/workflows/deploy.yml"
    ):
        return None
    if wait and run["status"] != "completed":
        raise EvidencePending
    if run["status"] != "completed" or run["conclusion"] != "success":
        return None

    run_id, attempt = int(run["id"]), int(run["run_attempt"])
    result = get(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
    jobs = result["jobs"]
    if result["total_count"] != len(jobs):
        return None
    successful = {
        job["name"] for job in jobs
        if job["status"] == "completed" and job["conclusion"] == "success"
    }
    if not REQUIRED_STAGING_JOBS <= successful:
        return None
    return run_id


def wait_for_evidence(staging, repository, get):
    started = monotonic()
    while True:
        try:
            return find_evidence(staging, repository, get, wait=True)
        except EvidencePending as pending:
            budget = 45 if pending.missing else 18 * 60
            remaining = started + budget - monotonic()
            if remaining <= 0:
                return None
            sleep(min(remaining, 15))


def git(*args):
    return subprocess.check_output(("git", *args), text=True).strip()


def main():
    env = os.environ
    repository = env["GITHUB_REPOSITORY"]

    def get(path):
        url = f"{env['GITHUB_API_URL']}/repos/{repository}/{path}"
        request = Request(url, headers={
            "Authorization": f"Bearer {env['GH_TOKEN']}",
            "Accept": "application/vnd.github+json",
        })
        with urlopen(request, timeout=10) as response:
            return json.load(response)

    evidence = None
    fallback = "the candidate was not a tree-preserving promotion"
    try:
        event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
        if env["GITHUB_EVENT_NAME"] == "pull_request":
            pr = event["pull_request"]
            if (
                pr["base"]["ref"] == "main"
                and pr["head"]["ref"] == "staging"
                and pr["head"]["repo"]["full_name"] == repository
                and promotion_parent(pr["base"]["sha"], env["GITHUB_SHA"], git) == pr["head"]["sha"]
            ):
                fallback = "matching staging Deploy evidence did not become available"
                evidence = wait_for_evidence(pr["head"]["sha"], repository, get)
        elif event.get("forced") is False and event.get("after") == env["GITHUB_SHA"]:
            staging = promotion_parent(event["before"], env["GITHUB_SHA"], git)
            if staging:
                fallback = "no successful staging Deploy with every required job was found"
                evidence = find_evidence(staging, repository, get)
            else:
                fallback = "the promotion parents or file tree did not match"
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
        fallback = f"staging evidence was unavailable ({type(exc).__name__})"

    if evidence:
        url = f"{env['GITHUB_SERVER_URL']}/{repository}/actions/runs/{evidence}"
        summary = f"Reusing [staging Deploy evidence]({url}) for the matching promotion tree."
    else:
        summary = f"Run the full test suite because {fallback}."
    print(summary)
    with open(env["GITHUB_STEP_SUMMARY"], "a") as output:
        print(summary, file=output)
    with open(env["GITHUB_OUTPUT"], "a") as output:
        print(f"reuse={'true' if evidence else 'false'}", file=output)


if __name__ == "__main__":
    main()
