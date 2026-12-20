"""Deploy-only Redis cache cleanup and bounded, read-only legacy inventory.

Never prune Docker volumes or read snapshot contents. Only remove a confirmed
anonymous /data volume captured from this Compose service before compose down.
Detached anonymous volumes have no reliable historic owner: count recognizable
legacy persistence artifacts without deleting them unless an explicitly authorized
legacy remediation mode is selected.
"""
import argparse
import json
import os
import re
import stat
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ANONYMOUS = re.compile(r"[a-f0-9]{64}")
CONTAINER = re.compile(r"[a-f0-9]{12,64}")
SNAPSHOT = re.compile(r"(?:dump\.rdb|appendonly\.aof|temp-\d+\.rdb|appendonlydir)")
MAX_VOLUMES = 512  # Captured removal authority, unchanged.
MAX_INVENTORY_VOLUMES = 16_384
MAX_INVENTORY_SECONDS = 30
MAX_ENTRIES = 512
STATUS = Path("/var/lib/epic-stocks-diagnostics/redis-cache.json")
REDIS_CONFIG_CHECK = (
    "import os, redis; "
    "r=redis.Redis.from_url(os.environ['REDIS_URL'], decode_responses=True, socket_timeout=3); "
    "print('true' if r.config_get('save').get('save') == '' and "
    "r.config_get('appendonly').get('appendonly') == 'no' else 'false')"
)


class AuditError(Exception):
    pass


def docker(*args):
    try:
        return subprocess.run(["docker", *args], check=True, capture_output=True,
                              text=True, timeout=20).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        # The command output can include host metadata or arguments. Never log it.
        raise AuditError("Docker operation unavailable") from None


def redis_mounts():
    ids = docker("compose", "ps", "--all", "--quiet", "redis").splitlines()
    if len(ids) > 1 or any(not CONTAINER.fullmatch(cid) for cid in ids):
        raise AuditError("Unexpected Redis service identity")
    if not ids:
        return [], False
    raw = docker("inspect", "--format", "{{json .Mounts}}|{{json .HostConfig.Tmpfs}}", ids[0])
    mounts, tmpfs = map(json.loads, raw.split("|", 1))
    data = [m for m in mounts if m.get("Destination") == "/data"]
    persistent = [m for m in data if m.get("Type") != "tmpfs"]
    if any(m.get("Type") != "volume" or not ANONYMOUS.fullmatch(m.get("Name", ""))
           or m.get("Driver") != "local" for m in persistent):
        raise AuditError("Redis data is not an expected anonymous local volume")
    ephemeral = not persistent and (
        any(m.get("Type") == "tmpfs" for m in data) or "/data" in (tmpfs or {})
    )
    return [m["Name"] for m in persistent], ephemeral


def snapshot_size(directory):
    """Logical bytes of standard Redis persistence artifacts; metadata only."""
    total = 0
    found = False
    with os.scandir(directory) as entries:
        for index, entry in enumerate(entries):
            if index >= MAX_ENTRIES:
                raise AuditError("Directory inventory bound exceeded")
            if not SNAPSHOT.fullmatch(entry.name):
                continue
            found = True
            info = entry.stat(follow_symlinks=False)
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
            elif entry.name == "appendonlydir" and stat.S_ISDIR(info.st_mode):
                with os.scandir(entry.path) as children:
                    for child_index, child in enumerate(children):
                        if child_index >= MAX_ENTRIES:
                            raise AuditError("AOF inventory bound exceeded")
                        info = child.stat(follow_symlinks=False)
                        if not stat.S_ISREG(info.st_mode):
                            raise AuditError("Unexpected AOF artifact type")
                        total += info.st_size
            else:
                raise AuditError("Unexpected Redis artifact type")
    return found, total


def inventory(candidates=None):
    """Inventory detached anonymous local volumes without exposing identifiers."""
    try:
        raw = docker("volume", "ls", "--quiet", "--filter", "dangling=true", "--filter", "driver=local")
    except AuditError:
        return {"inventory_failure": "volume_list_unavailable"}
    names = sorted({name for name in raw.splitlines() if ANONYMOUS.fullmatch(name)})
    if len(names) > MAX_INVENTORY_VOLUMES:
        return {"inventory_failure": "volume_limit_exceeded"}
    if not names:
        return {"detached_anonymous_volumes_checked": 0, "unattributed_legacy_candidate_volumes": 0,
                "unattributed_legacy_snapshot_bytes": 0, "uninspectable_volumes": 0}
    try:
        root = Path(docker("info", "--format", "{{.DockerRootDir}}"))
        if not root.is_absolute():
            return {"inventory_failure": "docker_root_unavailable"}
        root = root.resolve(strict=True)
        if not root.is_dir():
            return {"inventory_failure": "docker_root_unavailable"}
    except (AuditError, OSError, ValueError, RuntimeError):
        return {"inventory_failure": "docker_root_unavailable"}
    # Bound the local metadata walk separately from Docker command timeouts.
    deadline = time.monotonic() + MAX_INVENTORY_SECONDS
    count = size = unknown = 0
    for name in names:
        if time.monotonic() >= deadline:
            return {"inventory_failure": "inventory_time_limit_exceeded"}
        # Only inspect the conventional local Docker-managed path. Never
        # follow a volume's vendor-supplied/bind mount path.
        directory = root / "volumes" / name / "_data"
        try:
            if directory.resolve(strict=True) != directory:
                raise AuditError("Unexpected volume path")
            found, logical_size = snapshot_size(directory)
            if found:
                if candidates is not None:
                    candidates[name] = directory
                count += 1
                size += logical_size
        except (OSError, AuditError):
            unknown += 1
    if time.monotonic() >= deadline:
        return {"inventory_failure": "inventory_time_limit_exceeded"}
    return {"detached_anonymous_volumes_checked": len(names),
            "unattributed_legacy_candidate_volumes": count,
            "unattributed_legacy_snapshot_bytes": size,
            "uninspectable_volumes": unknown}


def pending(path):
    try:
        names = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    if not isinstance(names, list) or len(names) > MAX_VOLUMES or any(
            not isinstance(name, str) or not ANONYMOUS.fullmatch(name) for name in names):
        raise AuditError("Invalid captured volume identity")
    return sorted(set(names))


def capture(path):
    names, _ = redis_mounts()
    combined = sorted(set(pending(path)) | set(names))
    if len(combined) > MAX_VOLUMES:
        raise AuditError("Captured volume bound exceeded")
    write_status(combined, path, mode=0o600)


def remove_captured(path):
    """Only remove volumes recorded by capture; Docker rejects in-use volumes."""
    names = pending(path)
    local = set(docker("volume", "ls", "--quiet", "--filter", "driver=local").splitlines())
    detached = set(docker("volume", "ls", "--quiet", "--filter", "dangling=true",
                          "--filter", "driver=local").splitlines())
    removed = 0
    remaining = []
    for name in names:
        if name not in local:
            # A previous successful removal may precede an interrupted run.
            continue
        if name not in detached:
            remaining.append(name)
            continue
        try:
            docker("volume", "rm", name)
            removed += 1
        except AuditError:
            remaining.append(name)
    write_status(remaining, path, mode=0o600)
    return removed, len(remaining)


def remove_staging_legacy():
    candidates = {}
    before = inventory(candidates)
    if before.get("inventory_failure") or len(candidates) > 1024:
        return 0, 1
    removed = failed = 0
    deadline = time.monotonic() + 90
    for name, directory in candidates.items():
        if time.monotonic() >= deadline:
            failed += 1
            break
        try:
            (volume,) = json.loads(docker("volume", "inspect", name))
            if (volume["Name"] != name or volume["Driver"] != "local"
                    or volume.get("Options") or volume["Mountpoint"] != str(directory)
                    or directory.resolve(strict=True) != directory):
                raise AuditError("Unexpected volume metadata")
            with os.scandir(directory) as entries:
                first = next(entries, None)
                if (first is None or first.name != "dump.rdb"
                        or not first.is_file(follow_symlinks=False)
                        or next(entries, None) is not None):
                    raise AuditError("Volume is not a single Redis snapshot")
            # Docker refuses in-use volumes. Never use force.
            docker("volume", "rm", name)
            removed += 1
        except (AuditError, OSError, ValueError, TypeError, KeyError, RuntimeError):
            failed += 1
    return removed, failed


def production_snapshot_identity(name, directory):
    """Recheck a single candidate using metadata only; no contents are read."""
    (volume,) = json.loads(docker("volume", "inspect", name))
    labels = volume.get("Labels") or {}
    if (volume["Name"] != name or volume["Driver"] != "local"
            or volume.get("Options") or volume["Mountpoint"] != str(directory)
            or directory.resolve(strict=True) != directory
            or set(labels) - {"com.docker.volume.anonymous"}):
        raise AuditError("Unexpected volume metadata")
    with os.scandir(directory) as entries:
        first = next(entries, None)
        if first is None or first.name != "dump.rdb" or next(entries, None) is not None:
            raise AuditError("Volume is not a single Redis snapshot")
        info = first.stat(follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise AuditError("Unexpected Redis snapshot type")
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)


def remove_production_legacy(expected):
    """Only an owner-approved dedicated-host inventory can enter this path.

    Preflight the entire candidate set before removing any unowned legacy
    snapshot. Then recheck each identity and detachment immediately before
    removal. The runtime guards and owner-only workflow apply independently.
    """
    candidates = {}
    before = inventory(candidates)
    count, logical_bytes = expected
    if (before.get("inventory_failure") or before.get("uninspectable_volumes") != 0
            or before.get("unattributed_legacy_candidate_volumes") != count
            or before.get("unattributed_legacy_snapshot_bytes") != logical_bytes
            or len(candidates) != count):
        return 0, 1
    deadline = time.monotonic() + 90
    identities = {}
    try:
        for name, directory in candidates.items():
            if time.monotonic() >= deadline:
                raise AuditError("Legacy removal time bound exceeded")
            identities[name] = production_snapshot_identity(name, directory)
        if sum(identity[2] for identity in identities.values()) != logical_bytes:
            raise AuditError("Legacy byte inventory changed")
    except (AuditError, OSError, ValueError, TypeError, KeyError, RuntimeError):
        return 0, 1
    removed = 0
    failed = 0
    for name, directory in candidates.items():
        try:
            if time.monotonic() >= deadline:
                raise AuditError("Legacy removal time bound exceeded")
            detached = set(docker("volume", "ls", "--quiet", "--filter", "dangling=true",
                                  "--filter", "driver=local").splitlines())
            if name not in detached or production_snapshot_identity(name, directory) != identities[name]:
                raise AuditError("Legacy snapshot changed or attached")
            docker("volume", "rm", name)
            removed += 1
        except (AuditError, OSError, ValueError, TypeError, KeyError, RuntimeError):
            failed += 1
            break
    return removed, failed


def assess(path, environment, commit, *, staging_legacy=False, production_legacy=None):
    if staging_legacy and environment != "staging":
        raise AuditError("Legacy removal requires staging")
    if production_legacy is not None:
        if (environment != "production" or staging_legacy
                or not 1 <= production_legacy[0] <= 1024 or production_legacy[1] < 0):
            raise AuditError("Production legacy removal requires an approved bounded production inventory")
    started = time.monotonic()
    result = {"environment": environment, "api_build": commit,
              "verified_at_utc": None, "active_persistent_volume_bytes": None,
              "state": "attention_required", "active_data_tmpfs": False,
              "runtime_persistence_disabled": False,
              "removed_captured_cache_volumes": None, "cleanup_failures": None,
              "detached_anonymous_volumes_checked": None,
              "unattributed_legacy_candidate_volumes": None,
              "unattributed_legacy_snapshot_bytes": None, "uninspectable_volumes": None,
              "inventory_failure": None}
    try:
        # Verify the running replacement before removing any old mount.
        _, result["active_data_tmpfs"] = redis_mounts()
        result["runtime_persistence_disabled"] = docker(
            "compose", "exec", "-T", "app", "python", "-c", REDIS_CONFIG_CHECK) == "true"
        if result["active_data_tmpfs"] and result["runtime_persistence_disabled"]:
            result["active_persistent_volume_bytes"] = 0
            result["removed_captured_cache_volumes"], result["cleanup_failures"] = remove_captured(path)
            if staging_legacy:
                removed, failed = remove_staging_legacy()
                print(f"Staging Redis legacy removal: {removed} removed, {failed} skipped or failed")
                result["cleanup_failures"] += failed
            if production_legacy is not None:
                removed, failed = remove_production_legacy(production_legacy)
                print(f"Production Redis legacy removal: {removed} removed, {failed} skipped or failed")
                result["cleanup_failures"] += failed
            result.update(inventory())
            if all(result[key] == 0 for key in (
                "cleanup_failures", "unattributed_legacy_candidate_volumes", "uninspectable_volumes"
            )):
                result["state"] = "verified"
    except (AuditError, OSError, ValueError, TypeError, KeyError):
        # A missing/failed source must not look like a successful zero-byte scan.
        pass
    result["verified_at_utc"] = datetime.now(timezone.utc).isoformat()
    result["elapsed_ms"] = max(0, round((time.monotonic() - started) * 1000))
    return result


def write_status(result, path, mode=0o644):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(result, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temp, mode)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("phase", choices=("capture", "verify"))
    parser.add_argument("capture_file", type=Path)
    parser.add_argument("--environment", choices=("staging", "production"))
    parser.add_argument("--commit")
    parser.add_argument("--remove-staging-legacy", action="store_true")
    parser.add_argument("--remove-production-legacy", nargs=2, type=int, metavar=("COUNT", "BYTES"))
    args = parser.parse_args()
    if args.remove_production_legacy is not None:
        count, logical_bytes = args.remove_production_legacy
        if (args.phase != "verify" or args.environment != "production" or args.remove_staging_legacy
                or not 1 <= count <= 1024 or logical_bytes < 0):
            parser.error("production legacy removal requires an approved bounded production inventory")
    if args.remove_staging_legacy and (args.phase != "verify" or args.environment != "staging"):
        parser.error("legacy removal requires staging verification")
    if args.phase == "capture":
        try:
            capture(args.capture_file)
        except (AuditError, OSError, ValueError, TypeError, KeyError):
            parser.exit(1, "Redis cache mount capture failed; no cleanup attempted.\n")
        return 0
    if not args.environment or not re.fullmatch(r"[a-f0-9]{40}", args.commit or ""):
        parser.error("verify needs the exact deployment environment and commit")
    result = assess(args.capture_file, args.environment, args.commit, staging_legacy=args.remove_staging_legacy,
                    production_legacy=args.remove_production_legacy)
    try:
        STATUS.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        write_status(result, STATUS)
    except OSError:
        # Do not report a successful verification when MCP cannot read the
        # new measurement (a same-build report may predate this invocation).
        result["state"] = "attention_required"
        print("Redis cache cleanup verification (unpublished): " + json.dumps(result, sort_keys=True))
        print("::error::Redis cache cleanup report publication failed; cleanup remains unverified.")
        return 1
    print("Redis cache cleanup verification: " + json.dumps(result, sort_keys=True))
    if result["state"] != "verified":
        print("::warning::Redis legacy cache cleanup remains unverified; see aggregate diagnostic counts.")
    # Runtime misconfiguration fails the deployment. An uncertain historic
    # orphan does not take a healthy new deployment offline; it stays tracked.
    if args.remove_production_legacy is not None and result["state"] != "verified":
        return 1
    return 0 if result["active_data_tmpfs"] and result["runtime_persistence_disabled"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
