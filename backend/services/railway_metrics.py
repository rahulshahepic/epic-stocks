"""Railway telemetry, collected by the private scheduled worker, never the web app."""
import json
import math
import os
import re
from datetime import datetime, timedelta, timezone

from scaffold.models import ErrorLog, SystemSettings
from services.diagnostics import identity
from services.diagnostic_sources import _json
from sqlalchemy import text, func

API = "https://backboard.railway.com/graphql/v2"
WINDOWS = (24, 72, 168, 720)
MAX_POINTS = 96
MAX_SERVICES = 24
MAX_BYTES = 512_000
PREFIX = "diagnostics:railway:metrics:"
STATUS_KEY = PREFIX + "status"
# Exact enrollment prevents a credential copied onto the web or old VPS from
# being used there. IDs describe the existing isolated Railway environments.
ENVIRONMENTS = {
    "staging": ("75826cc1-c4ec-48d6-823a-328195cdd422", "63ab966c-ebbd-4d19-b695-c76642c7059b", "03f57be4-e895-4d6d-bb8e-c62863638e75"),
    "production": ("073aed40-7c2d-4dd8-808e-54735da1ac26", "3598448d-b8a5-4644-b7c5-7678393cc6c9", "f09fb94e-5d28-4a5f-875f-46e598479ec0"),
}
QUERY = """query Metrics($environmentId: String!, $query: String!, $start: DateTime!, $end: DateTime!, $step: Int!) {
  railqlQuery(environmentId: $environmentId, query: $query, startDate: $start, endDate: $end, stepSeconds: $step) {
    ... on RailqlSeriesResult { unit stepSeconds timestamps series { labels { key value display } values } }
  }
}"""
SIGNALS = {
    "cpu_cores": "metric railway.cpu.time | sum by service | rate",
    "memory_bytes": "metric railway.memory.usage | sum by service",
    "volume_bytes": "metric railway.volume.usage | sum by service",
}
REPLICAS = "metric railway.memory.usage | sum by service, replica"
INVENTORY_QUERY = """query Inventory($id: String!) { environment(id: $id) { id serviceInstances { edges { node {
    service { id name } latestDeployment { status }
} } } } }"""
DEPLOYMENT_STATES = {"SUCCESS", "FAILED", "CRASHED", "SLEEPING", "REMOVED", "REMOVING", "SKIPPED",
                     "QUEUED", "INITIALIZING", "BUILDING", "DEPLOYING", "WAITING", "NEEDS_APPROVAL"}


def _inventory(token, environment_id):
    result = _json("POST", API, max_bytes=MAX_BYTES,
                   headers={"Authorization": f"Bearer {token}"}, json={"query": INVENTORY_QUERY, "variables": {"id": environment_id}})
    if result.get("errors"):
        raise ValueError("Railway service inventory unavailable")
    environment = result["data"]["environment"]
    edges = environment["serviceInstances"]["edges"]
    if environment["id"] != environment_id or not isinstance(edges, list) or len(edges) > MAX_SERVICES:
        raise ValueError("Invalid Railway inventory")
    inventory = {}
    for edge in edges:
        node = edge["node"]
        service = node["service"]
        service_id, name = service["id"], service["name"]
        if not re.fullmatch(r"[a-f0-9-]{36}", service_id) or not re.fullmatch(r"[A-Za-z0-9 _.-]{1,100}", name):
            raise ValueError("Invalid service name or id")
        status = (node.get("latestDeployment") or {}).get("status")
        inventory[service_id] = {"name": name, "deployment_status": status if status in DEPLOYMENT_STATES else None}
    return inventory



def _number(value):
    if value is None:
        return None
    if type(value) not in (float, int) or not math.isfinite(value) or value < 0 or value > 10**16:
        raise ValueError("Invalid metric value")
    return value


def _series(payload, start, end, *, limit=MAX_POINTS + 2):
    timestamps = payload["timestamps"]
    step = payload["stepSeconds"]
    series = payload["series"]
    if (not isinstance(timestamps, list) or len(timestamps) > limit or type(step) is not int or step <= 0
            or any(type(t) is not int or not start.timestamp() - step <= t <= end.timestamp() for t in timestamps)
            or timestamps != sorted(set(timestamps)) or not isinstance(series, list) or len(series) > MAX_SERVICES * 8):
        raise ValueError("Invalid metric range")
    for item in series:
        labels = {label["key"]: label for label in item["labels"]}
        service = labels["service"]
        service_id = service["value"]
        name = service.get("display") or service_id
        replica = labels.get("replica", {}).get("value")
        if (not isinstance(service_id, str) or not re.fullmatch(r"[a-f0-9-]{36}", service_id)
                or not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9 _.-]{1,100}", name)
                or (replica is not None and (not isinstance(replica, str) or not re.fullmatch(r"[a-f0-9-]{36}", replica)))
                or not isinstance(item["values"], list) or len(item["values"]) != len(timestamps)):
            raise ValueError("Invalid metric series")
        yield service_id, name, replica, [(t, _number(v)) for t, v in zip(timestamps, item["values"], strict=True) if t >= start.timestamp()]


def _fetch(token, environment_id, query, start, end, step):
    result = _json("POST", API, max_bytes=MAX_BYTES,
                   headers={"Authorization": f"Bearer {token}"}, json={"query": QUERY, "variables": {
                       "environmentId": environment_id, "query": query, "start": start.isoformat(),
                       "end": end.isoformat(), "step": step,
                   }})
    if result.get("errors"):
        raise ValueError("Railway metrics unavailable")
    return result["data"]["railqlQuery"]


def _window(token, environment_id, hours, now):
    step = hours * 3600 // MAX_POINTS
    # Align to the previous complete bucket; the in-progress bucket would
    # understate CPU rates and mislabel partial history as a current reading.
    end = datetime.fromtimestamp(int(now.timestamp()) // step * step, timezone.utc)
    start = end - timedelta(hours=hours)
    services = {}
    for field, query in SIGNALS.items():
        for service_id, name, _, points in _series(_fetch(token, environment_id, query, start, end, step), start, end):
            service = services.setdefault(service_id, {"id": service_id, "name": name, "points": {}})
            for t, value in points:
                if t >= end.timestamp():
                    continue
                point = service["points"].setdefault(t, {"timestamp": datetime.fromtimestamp(t, timezone.utc).isoformat()})
                point[field] = value
    if len(services) > MAX_SERVICES:
        raise ValueError("Too many services")
    for service in services.values():
        service["points"] = [point for _, point in sorted(service["points"].items())][-MAX_POINTS:]
    return sorted(services.values(), key=lambda s: (s["name"].lower(), s["id"]))


def is_worker():
    expected = ENVIRONMENTS.get(os.getenv("APP_ENV", ""))
    return expected is not None and tuple(os.getenv(k) for k in ("RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID", "RAILWAY_SERVICE_ID")) == expected


def record_status(db, reason, now=None):
    if not is_worker() or reason not in {"not_configured", "authorization_required", "provider_error", "available"}:
        return
    now = now or datetime.now(timezone.utc)
    value = json.dumps({"environment_id": os.getenv("RAILWAY_ENVIRONMENT_ID"), "reason": reason, "timestamp": now.isoformat()})
    row = db.get(SystemSettings, STATUS_KEY)
    if row is None:
        db.add(SystemSettings(key=STATUS_KEY, value=value))
    else:
        row.value = value
    db.commit()


def collect(db, now=None):
    """Only the enrolled private jobs worker may read Railway's API."""
    now = now or datetime.now(timezone.utc)
    env = os.getenv("APP_ENV", "")
    enrollment = ENVIRONMENTS.get(env)
    if not is_worker():
        return
    from services.railway_metrics_auth import access_token
    token, reason = access_token(db)
    if not token:
        record_status(db, reason, now)
        return
    inventory = _inventory(token, enrollment[1])
    # Fresh telemetry is collected independently of the selected history window.
    end = datetime.fromtimestamp(int(now.timestamp()) // 900 * 900, timezone.utc)
    start = end - timedelta(hours=1)
    replica_counts = {}
    for service_id, _, replica, points in _series(_fetch(token, enrollment[1], REPLICAS, start, end, 900), start, end):
        if replica and any(v is not None and end.timestamp() - 1800 <= t < end.timestamp() for t, v in points):
            replica_counts.setdefault(service_id, set()).add(replica)
    snapshots = {}
    for hours in WINDOWS:
        observed = {s["id"]: s for s in _window(token, enrollment[1], hours, now)}
        services = [{"id": service_id, **info, "points": observed.get(service_id, {}).get("points", [])}
                    for service_id, info in sorted(inventory.items(), key=lambda item: (item[1]["name"].lower(), item[0]))]
        if hours == 24:
            current = {s["id"]: {
                "reporting_replicas": len(replica_counts.get(s["id"], set())) if s["id"] in replica_counts else None,
                **{key: next((p[key] for p in reversed(s["points"]) if p.get(key) is not None and p["timestamp"] >= (end - timedelta(minutes=30)).isoformat()), None) for key in SIGNALS},
            } for s in services}
        for service in services:
            service["current"] = current.get(service["id"])
        payload = json.dumps({"environment": env, "environment_id": enrollment[1], "collected_at_utc": now.isoformat(), "services": services}, allow_nan=False)
        if len(payload.encode()) > MAX_BYTES:
            raise ValueError("Railway snapshot too large")
        snapshots[PREFIX + str(hours)] = payload
    for key, payload in snapshots.items():
        row = db.get(SystemSettings, key)
        if row is None:
            db.add(SystemSettings(key=key, value=payload))
        else:
            row.value = payload
    record_status(db, "available", now)


def read(db, hours, now=None):
    """Shared HTTP and MCP view. No provider requests or credentials in the web process."""
    now = now or datetime.now(timezone.utc)
    hours = max(1, min(hours, 720))
    # These app-owned readings do not depend on access to Railway's API.
    database_size = None
    if db.get_bind().dialect.name == "postgresql":
        try:
            with db.begin_nested():
                database_size = db.execute(text("SELECT pg_database_size(current_database())")).scalar()
        except Exception:
            pass
    result = {**identity(), "source": "railway_metrics", "state": "unavailable", "collected_at_utc": None,
              "window_hours": hours, "services": [], "max_samples": MAX_POINTS,
              "db_size_bytes": database_size, "error_log_count": db.query(func.count(ErrorLog.id)).scalar() or 0}
    env = result["environment"]
    enrollment = ENVIRONMENTS.get(env)
    if enrollment is None or os.getenv("RAILWAY_ENVIRONMENT_ID") != enrollment[1]:
        return result
    status = db.get(SystemSettings, STATUS_KEY)
    if status and len(status.value) < 512:
        try:
            info = json.loads(status.value)
            if info.get("environment_id") == enrollment[1] and info.get("reason") in {"not_configured", "authorization_required", "provider_error"}:
                result["reason"] = info["reason"]
        except (ValueError, AttributeError):
            pass
    window = next(w for w in WINDOWS if w >= hours)
    row = db.get(SystemSettings, PREFIX + str(window))
    if row is None or len(row.value.encode()) > MAX_BYTES:
        return result
    try:
        data = json.loads(row.value)
        if data["environment"] != env or data["environment_id"] != enrollment[1]:
            return result
        collected = datetime.fromisoformat(data["collected_at_utc"])
        if collected.tzinfo is None or collected > now + timedelta(seconds=30):
            return result
        cutoff = now - timedelta(hours=hours)
        services = data["services"]
        if not isinstance(services, list) or len(services) > MAX_SERVICES:
            return result
        clean = []
        for service in services:
            service_id, name = service["id"], service["name"]
            if not re.fullmatch(r"[a-f0-9-]{36}", service_id) or not re.fullmatch(r"[A-Za-z0-9 _.-]{1,100}", name):
                return result
            points = service["points"]
            if not isinstance(points, list) or len(points) > MAX_POINTS:
                return result
            readings = []
            for point in points:
                stamp = datetime.fromisoformat(point["timestamp"])
                if stamp.tzinfo is None or stamp > collected:
                    return result
                if stamp >= cutoff:
                    readings.append({"timestamp": stamp.isoformat(), **{k: _number(point.get(k)) for k in SIGNALS}})
            current = service.get("current")
            if current is not None:
                count = current.get("reporting_replicas")
                if count is not None and (type(count) is not int or not 0 <= count <= MAX_SERVICES * 8):
                    return result
                current = {"reporting_replicas": count, **{k: _number(current.get(k)) for k in SIGNALS}}
            status = service.get("deployment_status")
            clean.append({"id": service_id, "name": name, "deployment_status": status if status in DEPLOYMENT_STATES else None,
                          "points": readings, "current": current})
        services = clean
        has_data = any(any(p.get(k) is not None for k in SIGNALS) for service in services for p in service["points"])
        state = ("stale" if now - collected > timedelta(minutes=35) or result.get("reason") else "available") if has_data else "unavailable"
        if state == "stale":
            for service in services:
                service["current"] = None
        return {**result, "state": state, "collected_at_utc": collected.isoformat(), "services": services}
    except (ValueError, KeyError, TypeError, AttributeError):
        return result
