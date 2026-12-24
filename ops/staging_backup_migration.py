"""Read-only evidence for moving an exact staging R2 backup, not disaster recovery.

The manifest contains aggregate fingerprints and counts only. Signing and data
keys are checked for source stability in memory; neither keys nor their hashes
are published. The normal backup remains valid if the optional probe fails.
"""
import hashlib
import json
import re
import subprocess
from pathlib import Path

from railway_staging_rehearsal import FINGERPRINT_SQL


EXCLUDED_TABLES = (
    "sensitive_reports", "sensitive_report_documents", "product_usage_days",
    "email_announcements", "email_announcement_recipients",
)
OAUTH_TABLES = ("oauth_clients", "oauth_grants", "oauth_retired_refreshes", "oauth_auth_codes")
REQUIRED_TABLES = {*OAUTH_TABLES, "users", "system_settings", "oauth_redirect_hosts"}
KEY_FILES = ("jwt_secret", "key_encryption_key")
HEX64 = re.compile(r"[0-9a-f]{64}")
COUNT_SQL = "SELECT json_build_object(" + ", ".join(
    f"'{table}', (SELECT count(*) FROM public.{table})"
    for table in (*EXCLUDED_TABLES, *OAUTH_TABLES)
) + ")::text;"
SNAPSHOT_SQL = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n" + FINGERPRINT_SQL + COUNT_SQL + "\nCOMMIT;"


class MigrationRefusal(ValueError):
    pass


def parse_snapshot(output):
    """Parse psql's bounded aggregate evidence, not individual records."""
    rows = [json.loads(line) for line in output.splitlines() if line]
    if len(rows) < 2:
        raise MigrationRefusal("Missing staging database evidence.")
    fingerprints, counts = rows[:-1], rows[-1]
    if (not isinstance(counts, dict) or set(counts) != set(EXCLUDED_TABLES + OAUTH_TABLES)
            or any(type(n) is not int or n < 0 for n in counts.values())):
        raise MigrationRefusal("Invalid staging database counts.")
    tables = set()
    for entry in fingerprints:
        if not isinstance(entry, list) or len(entry) not in (3, 9):
            raise MigrationRefusal("Invalid staging database fingerprint.")
        if not all(isinstance(value, str) for value in entry[:2]):
            raise MigrationRefusal("Invalid staging database fingerprint.")
        if len(entry) == 3:
            if not isinstance(entry[2], str) or not HEX64.fullmatch(entry[2]):
                raise MigrationRefusal("Invalid staging table fingerprint.")
            if entry[0] == "public":
                tables.add(entry[1])
    if not REQUIRED_TABLES.issubset(tables) or not set(EXCLUDED_TABLES).issubset(tables):
        raise MigrationRefusal("Required staging tables are missing.")
    encoded = json.dumps(fingerprints, separators=(",", ":"), ensure_ascii=True).encode()
    return {
        "database_sha256": hashlib.sha256(encoded).hexdigest(),
        "excluded_rows": {name: counts[name] for name in EXCLUDED_TABLES},
        "oauth_rows": {name: counts[name] for name in OAUTH_TABLES},
    }


def source_snapshot(deploy_path):
    """Read the canonical staging Compose service; never log its output."""
    try:
        path = Path(deploy_path)
        configuration = (path / ".env").read_text().splitlines()
        if "APP_ENV=staging" not in configuration or "DOMAIN=staging.epic-stocks.com" not in configuration:
            return None
        result = subprocess.run(
            ["docker", "compose", "--project-directory", str(path), "exec", "-T", "db",
             "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "vesting", "-c", SNAPSHOT_SQL],
            capture_output=True, stdin=subprocess.DEVNULL, timeout=120, check=True,
        )
        state = parse_snapshot(result.stdout)
        keys = []
        for name in KEY_FILES:
            secret = path / ".secrets" / name
            if secret.is_symlink() or not secret.is_file() or not 32 <= secret.stat().st_size <= 4096:
                return {**state, "keys": None}
            contents = secret.read_bytes().strip()
            if len(contents) < 32 or (name == "key_encryption_key" and
                                      not re.fullmatch(rb"[0-9a-fA-F]{64}", contents)):
                return {**state, "keys": None}
            keys.append(hashlib.sha256(contents).digest())
        return {**state, "keys": keys}
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def assess(before, after, secret_names, *, anchored):
    """Return private manifest evidence; a failed probe cannot certify migration."""
    result = {"version": 1, "state": "probe_unavailable", "excluded_tables": []}
    if before is None or after is None:
        return result
    result["excluded_tables"] = sorted(
        name for name in EXCLUDED_TABLES if before["excluded_rows"][name] or after["excluded_rows"][name]
    )
    if result["excluded_tables"]:
        result["state"] = "excluded_data"
    elif before != after:
        result["state"] = "source_changed"
    elif before["keys"] is None or not set(KEY_FILES).issubset(secret_names):
        result["state"] = "keys_missing"
    elif not anchored:
        result["state"] = "ledger_unverified"
    else:
        result.update(state="candidate", snapshot={k: after[k] for k in (
            "database_sha256", "excluded_rows", "oauth_rows",
        )})
    return result


def backup_snapshot(manifest):
    """Read expected evidence from a manifest the caller has authenticated."""
    evidence = manifest.get("staging_migration") if isinstance(manifest, dict) else None
    if (not isinstance(evidence, dict) or manifest.get("environment") != "staging"
            or type(manifest.get("format")) is not int or manifest["format"] != 1
            or type(evidence.get("version")) is not int or evidence["version"] != 1
            or evidence.get("state") != "candidate" or evidence.get("excluded_tables") != []
            or not isinstance(manifest.get("secret_files"), list)
            or not all(isinstance(name, str) for name in manifest["secret_files"])
            or not set(KEY_FILES).issubset(manifest["secret_files"])):
        raise MigrationRefusal("The backup is not a current staging migration candidate.")
    expected = evidence.get("snapshot")
    if (not isinstance(expected, dict) or set(expected) != {"database_sha256", "excluded_rows", "oauth_rows"}
            or not isinstance(expected["database_sha256"], str) or not HEX64.fullmatch(expected["database_sha256"])
            or not isinstance(expected["excluded_rows"], dict)
            or set(expected["excluded_rows"]) != set(EXCLUDED_TABLES)
            or any(type(n) is not int or n != 0 for n in expected["excluded_rows"].values())
            or not isinstance(expected["oauth_rows"], dict) or set(expected["oauth_rows"]) != set(OAUTH_TABLES)
            or any(type(n) is not int or n < 0 for n in expected["oauth_rows"].values())):
        raise MigrationRefusal("The backup migration evidence is invalid.")
    return expected


def verify_backup_parity(manifest, restored):
    """Check an isolated restore before any recovery-specific mutations.

    The caller must independently authenticate the selected manifest against
    the deletion ledger, verify the archive and keys, and later recheck the
    frozen source. Passing this check is not permission to open traffic.
    """
    if (not isinstance(restored, dict) or backup_snapshot(manifest) != restored
            or any(not isinstance(restored.get(field), dict)
                   or any(type(n) is not int for n in restored[field].values())
                   for field in ("excluded_rows", "oauth_rows"))):
        raise MigrationRefusal("The restored staging database does not match the backup evidence.")
