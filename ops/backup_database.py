"""Nightly encrypted off-site backup. Runs on the VPS host from systemd, never in the app.

Each run uploads one prefix to S3-compatible storage (Cloudflare R2 by default):
  <env>/<stamp>/database.dump.age  pg_dump -Fc, streamed straight into age
  <env>/<stamp>/secrets.tar.age    the deploy's .secrets/, including its KEK
  <env>/<stamp>/manifest.json      written last; a run without it is incomplete
Plaintext never touches disk. The offline age identity is sufficient to unlock
the full backup, including the KEK. Stdlib only, like collect_diagnostics.py.
"""
import argparse
import hashlib
import hmac
import http.client
import io
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))
from services.backup_protocol import (CONFIG_DIR, EMPTY_SETTINGS, INVENTORY_LIMIT, destination_id,
                                      read_json, revision, run_timestamp, validate_settings)
from staging_backup_migration import EXCLUDED_TABLES, assess, source_snapshot

STATUS_FILE = Path("/var/lib/epic-stocks-backup/status.json")
PRODUCTION_SOURCE_HOLD = Path("/var/lib/epic-stocks-recovery/railway-production-source-hold")
STAMP_FORMAT = "%Y%m%dT%H%M%SZ"
STAMP_RE = re.compile(r"^\d{8}T\d{6}Z$")
MIN_KEEP = 7
RECOVERY_KEY_FILE = "key_encryption_key"
CHUNK = 1 << 20
TIMEOUT = 120


class BackupError(Exception):
    pass


# ── S3 Signature V4, path-style ─────────────────────────────────────────────

def _sign(key, msg):
    return hmac.new(key, msg.encode(), hashlib.sha256).digest()


def _signature(secret_key, date, region, canonical):
    day = date[:8]
    scope = f"{day}/{region}/s3/aws4_request"
    message = "\n".join(["AWS4-HMAC-SHA256", date, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = _sign(_sign(_sign(_sign(("AWS4" + secret_key).encode(), day), region), "s3"), "aws4_request")
    return hmac.new(key, message.encode(), hashlib.sha256).hexdigest()


def _canonical_query(query):
    return "&".join(f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in sorted(query.items()))


def sign_headers(method, url, *, access_key, secret_key, payload_hash, now, region="auto", query=None, extra=None):
    parts = urlsplit(url)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    day = amz_date[:8]
    headers = {"host": parts.netloc, "x-amz-content-sha256": payload_hash, "x-amz-date": amz_date,
               **{k.lower(): v for k, v in (extra or {}).items()}}
    canonical_query = _canonical_query(query or {})
    signed = ";".join(sorted(headers))
    canonical = "\n".join([method, quote(parts.path or "/", safe="/-_.~"), canonical_query,
                           "".join(f"{k}:{headers[k].strip()}\n" for k in sorted(headers)), signed, payload_hash])
    scope = f"{day}/{region}/s3/aws4_request"
    signature = _signature(secret_key, amz_date, region, canonical)
    headers["authorization"] = (f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
                                f"SignedHeaders={signed}, Signature={signature}")
    return headers


class Store:
    def __init__(self, endpoint, bucket, access_key, secret_key, region="auto"):
        parts = urlsplit(endpoint)
        if parts.scheme not in ("https", "http") or not parts.netloc:
            raise BackupError("Invalid storage endpoint")
        self.scheme, self.netloc, self.bucket = parts.scheme, parts.netloc, bucket
        self.access_key, self.secret_key, self.region = access_key, secret_key, region

    def _request(self, method, key="", *, query=None, body=b"", payload_hash=None, length=None, extra=None):
        path = f"/{self.bucket}/{key}" if key else f"/{self.bucket}"
        url = f"{self.scheme}://{self.netloc}{quote(path, safe='/-_.~')}"
        payload_hash = payload_hash or hashlib.sha256(body if isinstance(body, bytes) else b"").hexdigest()
        headers = sign_headers(method, url, access_key=self.access_key, secret_key=self.secret_key,
                               payload_hash=payload_hash, now=datetime.now(timezone.utc),
                               region=self.region, query=query, extra=extra)
        if length is not None or method == "PUT":
            headers["content-length"] = str(length if length is not None else len(body))
        target = quote(path, safe="/-_.~")
        if query:
            target += "?" + "&".join(f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in sorted(query.items()))
        cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        conn = cls(self.netloc, timeout=TIMEOUT)
        try:
            conn.request(method, target, body=body, headers=headers)
            resp = conn.getresponse()
            data = resp.read() if method != "GET" or resp.status >= 300 else resp
            if resp.status >= 300:
                conn.close()
                code = re.search(rb"<Code>([A-Za-z]{1,64})</Code>", data or b"")
                raise BackupError(f"{method} failed: HTTP {resp.status}" + (f" {code.group(1).decode()}" if code else ""))
            return resp, data, conn
        except (OSError, http.client.HTTPException) as exc:
            conn.close()
            raise BackupError(f"{method} failed: {type(exc).__name__}") from None

    def put_file(self, key, path, sha256):
        size = path.stat().st_size
        with path.open("rb") as stream:
            _, _, conn = self._request("PUT", key, body=stream, payload_hash=sha256, length=size)
        conn.close()
        self.verify(key, size)

    def presign_rehearsal_get(self, key, *, now=None):
        """Issue one short-lived HTTPS GET for the encrypted rehearsal object."""
        if (self.scheme != "https" or not re.fullmatch(r"[0-9a-f]{32}\.r2\.cloudflarestorage\.com", self.netloc)
                or not re.fullmatch(r"rehearsal/epic_stocks_rehearsal_[0-9]{1,20}_[0-9]{1,5}\.age", key)):
            raise BackupError("Invalid staging rehearsal object")
        date = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
        query = _canonical_query({
            "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
            "X-Amz-Credential": f"{self.access_key}/{date[:8]}/{self.region}/s3/aws4_request",
            "X-Amz-Date": date, "X-Amz-Expires": "1200", "X-Amz-SignedHeaders": "host",
        })
        path = quote(f"/{self.bucket}/{key}", safe="/-_.~")
        canonical = "\n".join(["GET", path, query, f"host:{self.netloc}\n", "host", "UNSIGNED-PAYLOAD"])
        signature = _signature(self.secret_key, date, self.region, canonical)
        return f"https://{self.netloc}{path}?{query}&X-Amz-Signature={signature}"

    def put_bytes(self, key, data):
        _, _, conn = self._request("PUT", key, body=data)
        conn.close()
        self.verify(key, len(data))

    def verify(self, key, size):
        resp, _, conn = self._request("HEAD", key)
        conn.close()
        if resp.getheader("content-length") != str(size):
            raise BackupError("Uploaded object size mismatch")

    def list(self, prefix):
        keys, token = [], None
        while True:
            query = {"list-type": "2", "prefix": prefix}
            if token:
                query["continuation-token"] = token
            _, data, conn = self._request("GET", query=query)
            body = data.read()
            conn.close()
            root = ET.fromstring(body)
            ns = root.tag[: root.tag.index("}") + 1] if root.tag.startswith("{") else ""
            keys += [el.text for el in root.iter(f"{ns}Key")]
            if root.findtext(f"{ns}IsTruncated") != "true":
                return keys
            token = root.findtext(f"{ns}NextContinuationToken")

    def delete(self, key):
        _, _, conn = self._request("DELETE", key)
        conn.close()

    def download(self, key, dest, *, max_bytes=None):
        _, resp, conn = self._request("GET", key)
        try:
            with dest.open("wb") as out:
                total = 0
                while chunk := resp.read(CHUNK):
                    total += len(chunk)
                    if max_bytes is not None and total > max_bytes:
                        raise BackupError("Backup download exceeds the recovery size limit")
                    out.write(chunk)
        finally:
            conn.close()


# ── Backup run ──────────────────────────────────────────────────────────────

def config(env=os.environ, settings=None):
    if settings is not None:
        if not settings["enabled"]:
            return None
        env = {**env, "BACKUP_BUCKET": settings["bucket"], "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
               "BACKUP_AGE_RECIPIENT": settings["recipient"], "BACKUP_RETENTION_DAYS": str(settings["retention_days"])}
        # An Admin save can only select Cloudflare R2, never an arbitrary endpoint.
        env.pop("BACKUP_S3_ENDPOINT", None)
    required = ("BACKUP_BUCKET", "BACKUP_ACCESS_KEY_ID", "BACKUP_SECRET_ACCESS_KEY", "BACKUP_AGE_RECIPIENT")
    missing = [name for name in required if not env.get(name)]
    endpoint = env.get("BACKUP_S3_ENDPOINT") or (
        f"https://{env['BACKUP_R2_ACCOUNT_ID']}.r2.cloudflarestorage.com" if env.get("BACKUP_R2_ACCOUNT_ID") else "")
    if not endpoint:
        missing.append("BACKUP_R2_ACCOUNT_ID")
    if missing:
        return None
    if not re.fullmatch(r"age1[0-9a-z]{58}", env["BACKUP_AGE_RECIPIENT"]):
        raise BackupError("BACKUP_AGE_RECIPIENT is not an age public key")
    days = int(env.get("BACKUP_RETENTION_DAYS") or 30)
    if not 1 <= days <= 3650:
        raise BackupError("BACKUP_RETENTION_DAYS out of range")
    return {"endpoint": endpoint, "bucket": env["BACKUP_BUCKET"], "access_key": env["BACKUP_ACCESS_KEY_ID"],
            "secret_key": env["BACKUP_SECRET_ACCESS_KEY"], "recipient": env["BACKUP_AGE_RECIPIENT"],
            "retention_days": days}


def dump_command(deploy_path):
    return ["docker", "compose", "--project-directory", str(deploy_path), "exec", "-T", "db",
            "pg_dump", "-U", "postgres", "-Fc",
            *(f"--exclude-table-data=public.{table}" for table in EXCLUDED_TABLES), "vesting"]


def encrypted_dump(cmd, recipient, dest, *, dump_env=None):
    """pg_dump stdout -> age stdin -> dest. Returns plaintext size; checks the PGDMP header."""
    with dest.open("wb") as out:
        # Inherit stderr so age's setup/write errors reach the systemd journal.
        age = subprocess.Popen(["age", "-r", recipient], stdin=subprocess.PIPE, stdout=out)
        size, head = 0, b""
        try:
            dump = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=dump_env)
            try:
                while chunk := dump.stdout.read(CHUNK):
                    if len(head) < 5:
                        head += chunk[:5]
                    size += len(chunk)
                    age.stdin.write(chunk)
                age.stdin.close()
                dump_rc, age_rc = dump.wait(), age.wait()
            finally:
                # Stop a producer blocked on stdout before waiting for it.
                dump.stdout.close()
                if dump.poll() is None:
                    dump.kill()
                dump.wait()
        except BrokenPipeError:
            raise BackupError("age stopped accepting the database dump; see the journal") from None
        finally:
            if age.poll() is None:
                age.kill()
            try:
                age.stdin.close()
            except BrokenPipeError:
                pass
            age.wait()
    if dump_rc:
        raise BackupError(f"pg_dump exited {dump_rc}")
    if age_rc:
        raise BackupError(f"age exited {age_rc}")
    if not head.startswith(b"PGDMP"):
        raise BackupError("pg_dump output is not a custom-format archive")
    return size


def encrypted_secrets(secrets_dir, recipient):
    # A complete backup must include the database KEK. It is part of the
    # in-memory tar encrypted to the owner's offline age recipient.
    kek = secrets_dir / RECOVERY_KEY_FILE
    if kek.is_symlink() or not kek.is_file() or not kek.read_bytes().strip():
        raise BackupError("Missing or invalid database encryption key; backup cannot be self-contained")
    buf = io.BytesIO()
    names = []
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for path in sorted(secrets_dir.iterdir()):
            if path.is_file() and not path.is_symlink():
                tar.add(path, arcname=path.name)
                names.append(path.name)
    if RECOVERY_KEY_FILE not in names:
        raise BackupError("Database encryption key was not archived")
    result = subprocess.run(["age", "-r", recipient], input=buf.getvalue(), stdout=subprocess.PIPE, timeout=60)
    if result.returncode:
        raise BackupError(f"age exited {result.returncode}")
    return result.stdout, names


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def archive_directory(environment, source="vps"):
    if source == "vps" and environment in ("staging", "production"):
        return environment
    if source == "railway" and environment in ("staging", "production"):
        return f"{environment}/railway"
    raise BackupError("Invalid backup environment or source")


def complete_runs(store, environment, *, source="vps"):
    """List exact run IDs with all three expected objects, not mere manifests.

    Object presence is a catalogue, not proof of successful decryption or restore.
    Ignore unrelated prefixes and malformed calendar dates.
    """
    prefix = archive_directory(environment, source) + "/"
    required = {"manifest.json", "database.dump.age", "secrets.tar.age"}
    found = {}
    for key in store.list(prefix):
        parts = key.removeprefix(prefix).split("/")
        if key.startswith(prefix) and len(parts) == 2 and run_timestamp(parts[0]) and parts[1] in required:
            found.setdefault(parts[0], set()).add(parts[1])
    return sorted((run for run, names in found.items() if names == required), reverse=True)


def prune(store, environment, now, retention_days, *, source="vps"):
    """Delete complete runs past retention (always keeping the newest MIN_KEEP) and stale partial runs."""
    runs = {}
    prefix = archive_directory(environment, source) + "/"
    for key in store.list(prefix):
        parts = key.removeprefix(prefix).split("/")
        if key.startswith(prefix) and len(parts) == 2 and run_timestamp(parts[0]):
            runs.setdefault(parts[0], []).append(key)
    complete = sorted((s for s, keys in runs.items() if f"{prefix}{s}/manifest.json" in keys), reverse=True)
    deleted = 0
    retained = set(complete)
    for stamp, keys in runs.items():
        age = now - datetime.strptime(stamp, STAMP_FORMAT).replace(tzinfo=timezone.utc)
        if stamp in complete:
            expired = complete.index(stamp) >= MIN_KEEP and age > timedelta(days=retention_days)
        else:
            expired = age > timedelta(days=2)
        if expired:
            # Manifest first, so an interrupted prune leaves a partial run, never a "complete" one missing data.
            for key in sorted(keys, key=lambda k: not k.endswith("manifest.json")):
                store.delete(key)
            deleted += 1
            retained.discard(stamp)
    oldest = None
    if now.strftime(STAMP_FORMAT) in retained:
        oldest = datetime.strptime(min(retained), STAMP_FORMAT).replace(tzinfo=timezone.utc).isoformat()
    return deleted, oldest


def write_status(path, **fields):
    path.parent.mkdir(parents=True, exist_ok=True)
    previous = {}
    try:
        previous = json.loads(path.read_text())
        if not isinstance(previous, dict):
            previous = {}
    except (OSError, ValueError):
        pass
    status = {k: previous.get(k) for k in ("last_success_utc", "last_success_run", "database_plaintext_bytes",
                                         "database_encrypted_bytes", "secrets_encrypted_bytes", "last_success_duration_seconds",
                                         "backup_destination_id", "prune_error", "pruned_runs",
                                         "last_success_ledger_anchored", "last_success_migration_state",
                                         "last_success_migration_excluded_tables")}
    status.update(fields)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    with os.fdopen(fd, "w") as stream:
        json.dump(status, stream)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def run(environment, deploy_path, status_path=STATUS_FILE, env=os.environ, now=None, cmd=None, settings_path=None,
        *, frozen_staging_epoch=None, frozen_production_epoch=None):
    started = time.monotonic()
    now = now or datetime.now(timezone.utc)
    attempt = now.isoformat()
    settings, settings_revision = None, None
    credentials_configured = bool(env.get("BACKUP_ACCESS_KEY_ID") and env.get("BACKUP_SECRET_ACCESS_KEY"))
    try:
        if settings_path is not None:
            try:
                settings = validate_settings(read_json(settings_path), environment)
                settings_revision = revision(settings)
            except FileNotFoundError:
                pass
        cfg = config(env, settings)
        if frozen_production_epoch is not None:
            if (environment != "production" or frozen_staging_epoch is not None or cfg is None
                    or not re.fullmatch(r"[0-9a-f]{32}", frozen_production_epoch)
                    or env.get("RECOVERY_LEDGER_EPOCH") != frozen_production_epoch):
                raise BackupError("Frozen production backup requires an exact ledger epoch and configured storage.")
            try:
                mode = PRODUCTION_SOURCE_HOLD.lstat().st_mode
            except FileNotFoundError:
                raise BackupError("Frozen production backup requires the source hold.") from None
            if not stat.S_ISREG(mode) or mode & 0o077:
                raise BackupError("Frozen production backup requires a private source hold file.")
    except (BackupError, ValueError, OSError) as exc:
        write_status(status_path, environment=environment, configured=True, last_attempt_utc=attempt,
                     credentials_configured=credentials_configured,
                     last_result="failed", error=str(exc)[:120] if isinstance(exc, BackupError) else "Invalid backup settings")
        raise
    if settings is None:
        legacy = {"version": 1, "environment": environment, **EMPTY_SETTINGS,
                  "enabled": cfg is not None, "account_id": env.get("BACKUP_R2_ACCOUNT_ID", ""),
                  "bucket": env.get("BACKUP_BUCKET", ""), "recipient": env.get("BACKUP_AGE_RECIPIENT", ""),
                  "retention_days": cfg["retention_days"] if cfg else 30}
        try:
            settings = validate_settings(legacy, environment)
        except ValueError:
            settings = None
    context = {"environment": environment, "configured": cfg is not None, "credentials_configured": credentials_configured,
               "enabled": settings["enabled"] if settings else cfg is not None,
               "settings": settings, "settings_revision": settings_revision}
    if cfg is None:
        result = "disabled" if settings_revision and not settings["enabled"] else "unconfigured"
        write_status(status_path, **context, last_attempt_utc=attempt, last_result=result, error=None)
        print("Backup storage is not configured; nothing uploaded.", file=sys.stderr)
        return 0
    store = Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    stamp = now.strftime(STAMP_FORMAT)
    prefix = f"{environment}/{stamp}"
    write_status(status_path, **context, last_attempt_utc=attempt, last_result="running", error=None)
    try:
        with tempfile.TemporaryDirectory(prefix="epic-stocks-backup-") as tmp:
            os.chmod(tmp, 0o700)
            dump_path = Path(tmp) / "database.dump.age"
            ledger = None
            if env.get("RECOVERY_LEDGER_EPOCH") and settings is not None:
                from recovery_ledger import Ledger
                epoch = env["RECOVERY_LEDGER_EPOCH"]
                if frozen_production_epoch is not None:
                    # The protected coordinator checked the running app's epoch
                    # before draining its writers under the deploy and recovery locks.
                    covered = True
                elif environment == "staging" and frozen_staging_epoch is not None:
                    # The migration has verified the running app's ledger
                    # epoch before stopping it under the staging deploy lock.
                    covered = frozen_staging_epoch == epoch
                else:
                    coverage = subprocess.run(
                        ["docker", "compose", "--project-directory", str(deploy_path),
                         "exec", "-T", "app", "printenv", "RECOVERY_LEDGER_EPOCH"],
                        capture_output=True, check=False, timeout=15,
                    )
                    covered = coverage.returncode == 0 and coverage.stdout.decode().strip() == epoch
                if covered:
                    ledger = Ledger.configured(environment, {**env,
                        "BACKUP_R2_ACCOUNT_ID": settings["account_id"], "BACKUP_BUCKET": settings["bucket"]})
            if frozen_production_epoch is not None and ledger is None:
                raise BackupError("Frozen production backup requires the deletion ledger.")
            before = source_snapshot(deploy_path) if environment == "staging" and cmd is None else None
            plain_size = encrypted_dump(cmd or dump_command(deploy_path), cfg["recipient"], dump_path)
            dump_hash = sha256_file(dump_path)
            encrypted_size = dump_path.stat().st_size
            secrets_blob, secret_names = encrypted_secrets(Path(deploy_path) / ".secrets", cfg["recipient"])
            after = source_snapshot(deploy_path) if environment == "staging" and cmd is None else None
            store.put_file(f"{prefix}/database.dump.age", dump_path, dump_hash)
            store.put_bytes(f"{prefix}/secrets.tar.age", secrets_blob)
            manifest = {"environment": environment, "created_at_utc": attempt, "format": 1,
                        "commit": _commit(deploy_path), "database_plaintext_bytes": plain_size,
                        "database_encrypted_sha256": dump_hash,
                        "secrets_encrypted_sha256": hashlib.sha256(secrets_blob).hexdigest(),
                        "secret_files": secret_names, "kek_included": RECOVERY_KEY_FILE in secret_names}
            migration = None
            if environment == "staging":
                migration = assess(before, after, secret_names, anchored=ledger is not None)
                manifest["staging_migration"] = migration
            manifest_bytes = json.dumps(manifest, indent=2).encode()
            if ledger is not None:
                ledger.anchor(stamp, destination_id(settings), manifest_bytes)
            store.put_bytes(f"{prefix}/manifest.json", manifest_bytes)
    except (BackupError, OSError, ValueError, ET.ParseError, subprocess.SubprocessError) as exc:
        write_status(status_path, **context, last_attempt_utc=attempt, duration_seconds=round(time.monotonic() - started, 3),
                     last_result="failed", error=str(exc)[:120] if isinstance(exc, BackupError) else type(exc).__name__)
        raise
    deleted = oldest = prune_error = None
    try:
        deleted, oldest = prune(store, environment, now, cfg["retention_days"])
    except (BackupError, OSError, ValueError, ET.ParseError) as exc:
        prune_error = str(exc)[:120] if isinstance(exc, BackupError) else type(exc).__name__
        print(f"Backup uploaded; retention cleanup failed: {prune_error}", file=sys.stderr)
    # Read back the retained inventory after cleanup. Failure must not make a
    # successful upload appear failed, or publish a stale or incomplete list.
    inventory = None
    if settings is not None and not prune_error:
        try:
            retained = complete_runs(store, environment)
            if stamp in retained:
                inventory = {"observed_at_utc": now.isoformat(), "destination_id": destination_id(settings),
                             "runs": retained[:INVENTORY_LIMIT], "truncated": len(retained) > INVENTORY_LIMIT}
        except (BackupError, OSError, ValueError, ET.ParseError, http.client.HTTPException):
            pass
    duration = round(time.monotonic() - started, 3)
    write_status(status_path, **context, last_attempt_utc=attempt, last_result="success", last_success_utc=attempt,
                 last_run=stamp, last_success_run=stamp, error=None, database_plaintext_bytes=plain_size,
                 database_encrypted_bytes=encrypted_size, pruned_runs=deleted, prune_error=prune_error,
                 oldest_retained_utc=oldest, inventory=inventory,
                 secrets_encrypted_bytes=len(secrets_blob), duration_seconds=duration, last_success_duration_seconds=duration,
                 backup_destination_id=destination_id(settings) if settings else None,
                 last_success_ledger_anchored=ledger is not None,
                 last_success_migration_state=migration["state"] if migration else None,
                 last_success_migration_excluded_tables=migration["excluded_tables"] if migration else None)
    print(f"Uploaded {prefix} ({plain_size} database bytes); "
          + ("retention cleanup incomplete." if prune_error else f"pruned {deleted} old run(s)."))
    return 0


def _commit(deploy_path):
    try:
        for line in (Path(deploy_path) / ".env").read_text().splitlines():
            if line.startswith("COMMIT_SHA="):
                value = line.split("=", 1)[1].strip()
                return value if re.fullmatch(r"[a-f0-9]{7,40}", value) else None
    except OSError:
        pass
    return None


def fetch(store, environment, stamp, dest, *, source="vps"):
    """Publish the whole verified run in one same-filesystem rename."""
    directory = archive_directory(environment, source)
    if not run_timestamp(stamp):
        raise BackupError("Invalid backup run")
    if dest.is_symlink() or (dest.exists() and (not dest.is_dir() or any(dest.iterdir()))):
        raise BackupError("Choose a new or empty restore directory with --dest")
    dest.parent.mkdir(parents=True, exist_ok=True)
    prefix = f"{directory}/{stamp}"
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".backup-fetch-") as temp:
        bundle = Path(temp) / "restore"
        bundle.mkdir(mode=0o700)
        path = bundle / "manifest.json"
        store.download(f"{prefix}/manifest.json", path)
        try:
            manifest = read_json(path)
            created = datetime.fromisoformat(manifest["created_at_utc"])
        except (ValueError, KeyError, TypeError) as exc:
            raise BackupError("Invalid backup manifest") from exc
        if (type(manifest.get("format")) is not int or manifest["format"] != 1
                or manifest.get("environment") != environment
                or manifest.get("source", "vps") != source
                or (source == "railway" and manifest.get("postgres_major") != 18)
                or (environment == "production" and source == "railway"
                    and (not isinstance(manifest.get("ledger_epoch"), str)
                         or not re.fullmatch(r"[a-f0-9]{32}", manifest["ledger_epoch"])))
                or created.utcoffset() != timedelta(0) or created.strftime(STAMP_FORMAT) != stamp):
            raise BackupError("Backup manifest does not match the selected environment, run or format")
        for name, field in (("database.dump.age", "database_encrypted_sha256"),
                            ("secrets.tar.age", "secrets_encrypted_sha256")):
            store.download(f"{prefix}/{name}", bundle / name)
            if sha256_file(bundle / name) != manifest.get(field):
                raise BackupError(f"Downloaded {name} does not match its manifest")
        bundle.rename(dest)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    p_run = sub.add_parser("run", help="Dump, encrypt, upload and prune")
    p_run.add_argument("--environment", choices=("staging", "production"), required=True)
    p_run.add_argument("--deploy-path", type=Path, required=True)
    p_run.add_argument("--status-file", type=Path, default=STATUS_FILE)
    p_run.add_argument("--settings-file", type=Path, default=CONFIG_DIR / "settings.json")
    p_list = sub.add_parser("list", help="List complete runs (for restores; needs the BACKUP_* storage variables)")
    p_list.add_argument("--environment", choices=("staging", "production"), required=True)
    p_fetch = sub.add_parser("fetch", help="Download one run's encrypted files")
    p_fetch.add_argument("--environment", choices=("staging", "production"), required=True)
    p_fetch.add_argument("--run", default="latest")
    p_fetch.add_argument("--dest", type=Path, default=Path("restore"), help="New or empty directory (default: restore)")
    for restore in (p_list, p_fetch):
        restore.add_argument("--source", choices=("vps", "railway"), default="vps")
    args = parser.parse_args(argv)
    try:
        if args.command == "run":
            return run(args.environment, args.deploy_path, args.status_file, settings_path=args.settings_file)
        env = dict(os.environ)
        env.setdefault("BACKUP_AGE_RECIPIENT", "age1" + "q" * 58)  # listing and fetching never encrypt
        cfg = config(env)
        if cfg is None:
            raise BackupError("Set BACKUP_R2_ACCOUNT_ID, BACKUP_BUCKET, BACKUP_ACCESS_KEY_ID and BACKUP_SECRET_ACCESS_KEY")
        store = Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
        complete = complete_runs(store, args.environment, source=args.source)
        if args.command == "list":
            print("\n".join(complete) or "No complete backups.")
            return 0
        stamp = complete[0] if args.run == "latest" and complete else args.run
        if stamp not in complete:
            raise BackupError("No such complete backup run")
        try:
            fetch(store, args.environment, stamp, args.dest, source=args.source)
        except (OSError, http.client.HTTPException) as exc:
            raise BackupError("Could not download or publish the restore directory") from exc
        print(f"Fetched {archive_directory(args.environment, args.source)}/{stamp} into {args.dest}")
        return 0
    except BackupError as exc:
        print(f"Backup error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
