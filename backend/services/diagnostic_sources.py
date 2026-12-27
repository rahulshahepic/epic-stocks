"""Bounded public deploy metadata and hostname-scoped Cloudflare summaries."""
from collections import Counter
import json
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone

import httpx

from .diagnostics import MAX_BYTES, build, identity, utc
from scaffold.errors import PublicValidationError

# GitHub repeats full repository metadata on every run (about 15 KB each), so 20
# runs exceed the shared diagnostic bound.
GITHUB_RUNS_MAX_BYTES = 1_048_576

_cache = {}
_lock = threading.Lock()


def _json(method, url, max_bytes=MAX_BYTES, **kwargs):
    # Fixed provider URLs only, no redirects and no arbitrary URLs from tool input.
    with httpx.stream(method, url, timeout=8, follow_redirects=False, **kwargs) as response:
        response.raise_for_status()
        raw = bytearray()
        for chunk in response.iter_bytes():
            raw.extend(chunk)
            if len(raw) > max_bytes:
                raise PublicValidationError("Diagnostic response too large")
        return json.loads(raw)


class _Rejected(ValueError):
    """The provider answered but refused the query (bad token scope, wrong zone)."""


def _reason(exc):
    if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in (401, 403):
        return "denied"
    if isinstance(exc, _Rejected):
        return "rejected"
    return "provider_error"


def _cached(key, source, action):
    # Cache failures too: a conversation must not hammer an unavailable provider.
    with _lock:
        now = time.monotonic()
        if key in _cache and now - _cache[key][0] < 120:
            return {**_cache[key][1], "checked_at_utc": identity()["checked_at_utc"], "cache_age_seconds": int(now - _cache[key][0])}
        result = {**identity(), "source": source, "state": "unavailable", "collected_at_utc": None}
        try:
            result.update(action())
            result.update(state="available", collected_at_utc=datetime.now(timezone.utc).isoformat())
        except (httpx.HTTPError, ImportError, ValueError, KeyError, TypeError, IndexError) as exc:
            # Provider errors can contain credentials, URLs and raw messages; keep only a fixed code.
            result["reason"] = _reason(exc)
        if len(_cache) >= 8:
            _cache.clear()
        _cache[key] = (now, result)
        return result


def deployments():
    environment = identity()["environment"]
    branch = {"staging": "staging", "production": "main"}.get(environment)
    # Railway sets no DIAGNOSTICS_GITHUB_REPOSITORY but names its connected repository.
    repo = os.getenv("DIAGNOSTICS_GITHUB_REPOSITORY") or "/".join(
        os.getenv(key, "") for key in ("RAILWAY_GIT_REPO_OWNER", "RAILWAY_GIT_REPO_NAME"))
    if branch is None or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        return {**identity(), "source": "github_actions", "state": "unavailable", "collected_at_utc": None}

    def fetch():
        data = _json("GET", f"https://api.github.com/repos/{repo}/actions/workflows/deploy.yml/runs",
                     max_bytes=GITHUB_RUNS_MAX_BYTES,
                     params={"branch": branch, "per_page": 20}, headers={"Accept": "application/vnd.github+json"})
        rows = data["workflow_runs"]
        if not isinstance(rows, list) or len(rows) > 20:
            raise PublicValidationError("Invalid workflow response")
        records = []
        for row in rows:
            if row["head_branch"] != branch or row.get("event") not in {"push", "workflow_dispatch"}:
                continue
            status, conclusion = row["status"], row["conclusion"]
            if status not in {"queued", "in_progress", "completed", "waiting", "pending", "requested"}:
                raise PublicValidationError("Invalid workflow status")
            if conclusion not in {None, "success", "failure", "cancelled", "timed_out", "action_required", "neutral", "skipped", "stale", "startup_failure"}:
                raise PublicValidationError("Invalid workflow conclusion")
            run_id = row["id"]
            if type(run_id) is not int or run_id < 1:
                raise PublicValidationError("Invalid workflow id")
            records.append({"run_id": run_id, "commit": build(row["head_sha"]),
                            "status": status, "conclusion": conclusion,
                            "started_at_utc": utc(row.get("run_started_at") or row["created_at"]).isoformat(),
                            # Actions metadata exposes updated_at, not the deploy job's exact finish.
                            "last_updated_at_utc": utc(row["updated_at"]).isoformat(),
                            "url": f"https://github.com/{repo}/actions/runs/{run_id}"})
        running_build = identity()["api_build"]
        matched = next((r for r in records if r["commit"] == running_build and running_build and r["conclusion"] == "success"), None)
        return {"records": records, "branch": branch, "max_records": 20,
                "latest_failed_run": next((r for r in records if r["conclusion"] in {"failure", "timed_out", "startup_failure"}), None),
                "running_build_successful_run": matched,
                "coverage": "Latest 20 Deploy workflow runs for this branch; detailed job logs use the connected GitHub app",
                "record_limit_reached": data.get("total_count", len(rows)) > len(rows)}
    return _cached(("github", repo, branch, identity()["api_build"]), "github_actions", fetch)


_EDGE_QUERY = """query Diagnostics($zone: string!, $filter: FirewallEventsAdaptiveGroupsFilter_InputObject!) {
  viewer { zones(filter: {zoneTag: $zone}) {
    firewallEventsAdaptiveGroups(limit: 20, filter: $filter, orderBy: [count_DESC]) {
      count dimensions { action }
    }
  } }
}"""
_EDGE_SAMPLE_LIMIT = 1000
_EDGE_SAMPLE_QUERY = """query Diagnostics($zone: string!, $filter: FirewallEventsAdaptiveFilter_InputObject!) {
  viewer { zones(filter: {zoneTag: $zone}) {
    firewallEventsAdaptive(limit: %d, filter: $filter, orderBy: [datetime_DESC]) {
      action
    }
  } }
}""" % _EDGE_SAMPLE_LIMIT
_ACTIONS = {"allow", "block", "challenge", "jschallenge", "managed_challenge", "managedChallenge",
            "skip", "log", "bypass", "connectionClose", "connection_close", "forceConnectionClose"}


def _edge_rows(data, dataset, limit):
    if data.get("errors"):
        raise _Rejected("Cloudflare source unavailable")
    zones = data["data"]["viewer"]["zones"]
    if len(zones) != 1:
        raise _Rejected("Cloudflare zone unavailable")
    rows = zones[0][dataset]
    if not isinstance(rows, list) or len(rows) > limit:
        raise PublicValidationError("Invalid edge response")
    return rows


def edge_summary():
    zone, token, host = (os.getenv(key, "") for key in ("DIAGNOSTICS_CF_ZONE_ID", "DIAGNOSTICS_CF_API_TOKEN", "DOMAIN"))
    if not re.fullmatch(r"[a-f0-9]{32}", zone) or not token or not re.fullmatch(r"[A-Za-z0-9.-]{1,253}", host):
        return {**identity(), "source": "cloudflare_waf", "state": "unavailable", "collected_at_utc": None,
                "reason": "not_configured"}

    def fetch():
        end = datetime.now(timezone.utc) - timedelta(minutes=2)
        start = end - timedelta(minutes=30)
        variables = {"zone": zone, "filter": {
            "datetime_geq": start.isoformat(), "datetime_leq": end.isoformat(), "clientRequestHTTPHost": host}}

        def query(document):
            return _json("POST", "https://api.cloudflare.com/client/v4/graphql",
                         headers={"Authorization": f"Bearer {token}"},
                         json={"query": document, "variables": variables})

        data = query(_EDGE_QUERY)
        sampled_events = bool(data.get("errors"))
        if sampled_events:
            # Free zones can read the sampled events dataset. Request only the
            # action and aggregate locally so no event details leave the source.
            rows = _edge_rows(query(_EDGE_SAMPLE_QUERY), "firewallEventsAdaptive", _EDGE_SAMPLE_LIMIT)
            actions = (row["action"] for row in rows)
            counts = Counter(action if action in _ACTIONS else "other" for action in actions)
            action_counts = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
            truncated = len(rows) == _EDGE_SAMPLE_LIMIT
        else:
            rows = _edge_rows(data, "firewallEventsAdaptiveGroups", 20)
            action_counts = [(row["dimensions"]["action"], row["count"]) for row in rows]
            truncated = len(rows) == 20

        records = []
        for action, count in action_counts:
            known_action = action in _ACTIONS or (sampled_events and action == "other")
            if not known_action or type(count) is not int or not 0 <= count <= 10**15:
                raise PublicValidationError("Invalid edge summary")
            records.append({"action": action, "count": count})
        coverage = "Sampled WAF events for this exact hostname; excludes IPs, cookies, URLs and raw requests. Empty counts do not prove a healthy origin."
        if sampled_events:
            coverage += f" Counts include up to {_EDGE_SAMPLE_LIMIT:,} of the newest sampled event actions."
        return {"window_start_utc": start.isoformat(), "window_end_utc": end.isoformat(),
                "records": records, "max_records": 20, "record_limit_reached": truncated,
                "coverage": coverage}
    # Include credential identity without storing its value in a returned payload.
    import hashlib
    return _cached(("cloudflare", zone, host, identity()["environment"], hashlib.sha256(token.encode()).digest()), "cloudflare_waf", fetch)
