"""Safe diagnostic envelopes. No arbitrary message, path or context leaves a source."""
import json
import os
from services.deployment_identity import deployed_build
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from scaffold.models import SystemSettings
from scaffold.errors import PublicValidationError

MAX_BYTES = 262_144
MAX_EVENTS = 96
RETENTION_HOURS = 72
HOST_STALE_SECONDS = 180
SCHEDULER_HISTORY_KEY = "diagnostics:scheduler:history"
CODES = {
    "container_running": ("container", "info"),
    "container_unhealthy": ("container", "error"),
    "container_stopped": ("container", "error"),
    "container_restarted": ("container", "warning"),
    "container_oom": ("container", "error"),
    "container_unavailable": ("container", "warning"),
    "scheduler_failed": ("scheduler", "error"),
    "scheduler_recovered": ("scheduler", "info"),
    "scheduler_succeeded": ("scheduler", "info"),
    "scheduler_unavailable": ("scheduler", "warning"),
    "collector_gap": ("host", "warning"),
    "disk_pressure": ("host", "warning"),
    "disk_recovered": ("host", "info"),
    "backup_succeeded": ("backup", "info"),
    "backup_recovered": ("backup", "info"),
    "backup_failed": ("backup", "error"),
    "backup_overdue": ("backup", "error"),
    "backup_unconfigured": ("backup", "warning"),
    "backup_unavailable": ("backup", "warning"),
    "backup_disabled": ("backup", "info"),
    "backup_running": ("backup", "info"),
    "backup_retention_failed": ("backup_retention", "warning"),
    "backup_retention_ok": ("backup_retention", "info"),
    "backup_retention_unavailable": ("backup_retention", "warning"),
    **{f"{job}_{state}": ("scheduler", "error" if state == "failed" else "info")
       for job in ("maintenance", "notifications", "admin_digest", "runner")
       for state in ("failed", "recovered")},
}


def utc(value):
    if not isinstance(value, str) or len(value) > 40:
        raise PublicValidationError("Invalid diagnostic timestamp")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise PublicValidationError("Diagnostic timestamp must include timezone")
    return parsed.astimezone(timezone.utc)


def identity():
    return {"environment": os.getenv("APP_ENV", "production"),
            "api_build": build(deployed_build()),
            "checked_at_utc": datetime.now(timezone.utc).isoformat()}


def build(value):
    return value if isinstance(value, str) and re.fullmatch(r"[a-f0-9]{7,40}", value) else None


def event(code, *, now=None, api_build=None, reference=None):
    component, severity = CODES[code]
    return {"timestamp_utc": (now or datetime.now(timezone.utc)).isoformat(),
            "environment": os.getenv("APP_ENV", "production"), "api_build": build(api_build),
            "component": component, "severity": severity, "event_code": code,
            "reference": reference if isinstance(reference, str) and re.fullmatch(r"[a-f0-9]{8,40}", reference) else None}


def safe_events(rows, environment, now):
    if not isinstance(rows, list) or len(rows) > MAX_EVENTS:
        raise PublicValidationError("Invalid diagnostic history")
    output = []
    for row in rows:
        if not isinstance(row, dict) or row.get("event_code") not in CODES:
            raise PublicValidationError("Invalid diagnostic event")
        stamp = utc(row.get("timestamp_utc"))
        if row.get("environment") != environment:
            raise PublicValidationError("Diagnostic environment mismatch")
        if now - timedelta(hours=RETENTION_HOURS) <= stamp <= now + timedelta(seconds=30):
            clean = event(row["event_code"], now=stamp, api_build=row.get("api_build"), reference=row.get("reference"))
            clean["environment"] = environment
            output.append(clean)
    return sorted(output, key=lambda row: row["timestamp_utc"], reverse=True)


REDIS_CLEANUP_MAX_BYTES = 8192
REDIS_INVENTORY_FAILURES = frozenset({
    "volume_list_unavailable", "volume_limit_exceeded", "docker_root_unavailable",
    "inventory_time_limit_exceeded",
})
REDIS_COUNTS = (
    "active_persistent_volume_bytes", "removed_captured_cache_volumes",
    "cleanup_failures", "detached_anonymous_volumes_checked",
    "unattributed_legacy_candidate_volumes", "unattributed_legacy_snapshot_bytes",
    "uninspectable_volumes", "elapsed_ms",
)


def redis_cache_cleanup_status(path, environment, api_build, now):
    """Bounded last-deploy measurement from the host; no file or volume names."""
    unavailable = {"state": "unavailable"}
    try:
        with path.open("rb") as stream:
            raw = stream.read(REDIS_CLEANUP_MAX_BYTES + 1)
        if len(raw) > REDIS_CLEANUP_MAX_BYTES or not api_build:
            return unavailable
        data = json.loads(raw)
        if (data["environment"] != environment or data["api_build"] != api_build
                or data["state"] not in {"verified", "attention_required"}):
            return unavailable
        checked = utc(data["verified_at_utc"])
        if checked > now + timedelta(seconds=30):
            return unavailable
        clean = {"state": data["state"], "verified_at_utc": checked.isoformat(),
                 "api_build": api_build}
        for field in ("active_data_tmpfs", "runtime_persistence_disabled"):
            if type(data[field]) is not bool:
                return unavailable
            clean[field] = data[field]
        for field in REDIS_COUNTS:
            value = data[field]
            if value is not None and (type(value) is not int or not 0 <= value <= 2**63 - 1):
                return unavailable
            clean[field] = value
        failure = data.get("inventory_failure")
        if failure is not None and (
            not isinstance(failure, str) or failure not in REDIS_INVENTORY_FAILURES
            or clean["state"] != "attention_required"
            or any(clean[field] is not None for field in (
                "detached_anonymous_volumes_checked", "unattributed_legacy_candidate_volumes",
                "unattributed_legacy_snapshot_bytes", "uninspectable_volumes"))
        ):
            return unavailable
        clean["inventory_failure"] = failure
        if clean["state"] == "verified" and (
            not clean["active_data_tmpfs"] or not clean["runtime_persistence_disabled"]
            or any(clean[field] is None for field in REDIS_COUNTS)
            or any(clean[field] != 0 for field in (
                "active_persistent_volume_bytes", "cleanup_failures",
                "unattributed_legacy_candidate_volumes", "unattributed_legacy_snapshot_bytes",
                "uninspectable_volumes"))
        ):
            return unavailable
        return clean
    except (OSError, ValueError, KeyError, TypeError):
        return unavailable


def host_snapshot(limit=20):
    now = datetime.now(timezone.utc)
    result = {**identity(), "source": "vps_collector", "state": "unavailable",
              "collected_at_utc": None, "records": [], "retention_hours": RETENTION_HOURS,
              "coverage": "Container state transitions, scheduler service result, disk pressure, nightly off-site backup result and exact-build Redis cache cleanup verification; not raw logs"}
    host_file = Path(os.getenv("DIAGNOSTICS_HOST_FILE", "/run/epic-stocks-diagnostics/host.json"))
    result["redis_cache_cleanup"] = redis_cache_cleanup_status(
        host_file.with_name("redis-cache.json"), result["environment"], result["api_build"], now)
    try:
        with host_file.open("rb") as stream:
            raw = stream.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise PublicValidationError("Diagnostic snapshot too large")
        data = json.loads(raw)
        if data["environment"] != result["environment"]:
            raise PublicValidationError("Diagnostic environment mismatch")
        collected = utc(data["collected_at_utc"])
        age = (now - collected).total_seconds()
        if age < -30:
            raise PublicValidationError("Diagnostic clock mismatch")
        records = safe_events(data["events"], result["environment"], now)
        states = data.get("states", {})
        if not isinstance(states, dict) or any(value not in CODES or CODES[value][0] != {"disk": "host"}.get(component, component)
                                              for component, value in states.items()):
            raise PublicValidationError("Invalid collector state")
        result.update(state="stale" if age > HOST_STALE_SECONDS else "available",
                      collected_at_utc=collected.isoformat(), age_seconds=max(0, int(age)),
                      current_states=states, records=records[:limit], record_limit_reached=len(records) > limit,
                      history_started_at_utc=utc(data["history_started_at_utc"]).isoformat())
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return result


def record_scheduler(db, results, previous):
    now = datetime.now(timezone.utc)
    row = db.get(SystemSettings, SCHEDULER_HISTORY_KEY)
    try:
        rows = safe_events(json.loads(row.value), identity()["environment"], now) if row else []
    except (ValueError, TypeError):
        rows = []
    for job in set(results) | ({"runner"} if previous.get("runner") == "failed" else set()):
        status = results.get(job, "completed" if job == "runner" else "not_due")
        if job not in {"maintenance", "notifications", "admin_digest", "runner"}:
            continue
        state = "failed" if status == "failed" else "recovered" if status == "completed" and previous.get(job) == "failed" else None
        if state:
            rows.append(event(f"{job}_{state}", now=now, api_build=deployed_build()))
    value = json.dumps(sorted(rows, key=lambda r: r["timestamp_utc"])[-MAX_EVENTS:])
    if row is None:
        db.add(SystemSettings(key=SCHEDULER_HISTORY_KEY, value=value))
    else:
        row.value = value


def scheduler_history(db, limit=20):
    result = {**identity(), "source": "scheduled_jobs", "state": "unavailable",
              "records": [], "retention_hours": RETENTION_HOURS}
    row = db.get(SystemSettings, SCHEDULER_HISTORY_KEY)
    heartbeat = db.get(SystemSettings, "scheduled:runner:last_finished_at")
    if not row or not heartbeat:
        return result
    try:
        now = datetime.now(timezone.utc)
        age = (now - utc(heartbeat.value)).total_seconds()
        if age < -30:
            raise PublicValidationError("Diagnostic clock mismatch")
        records = safe_events(json.loads(row.value), result["environment"], now)
        result.update(state="stale" if age > 2100 else "available", age_seconds=max(0, int(age)),
                      collected_at_utc=utc(heartbeat.value).isoformat(), records=records[:limit],
                      record_limit_reached=len(records) > limit)
    except (ValueError, TypeError):
        pass
    return result
