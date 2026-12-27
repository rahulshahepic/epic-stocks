"""Host-only isolated backup test worker; never changes the running application.

No plaintext identity, decrypted backup, KEK or arbitrary process output is
published. Only fixed, authenticated browser-sealed requests are accepted.
This worker has no live-cutover operation.
"""
import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import tarfile
import io
import fcntl
import http.client
import xml.etree.ElementTree as ET
import tempfile
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import backup_database as backup
from services.backup_protocol import (CONFIG_DIR, EMPTY_SETTINGS, destination_id, read_json, safe_inventory,
                                      validate_settings)
from services.recovery_protocol import (CHALLENGE_TTL, REQUEST, VERSION, HEX_32, Refusal,
                                        RAILWAY_RESTORE_REQUEST, RAILWAY_RESTORE_STATUS, fixture_destination,
                                        safe_challenge, safe_job, safe_railway_restore_status, validate_request)

STATE_DIR = Path("/var/lib/epic-stocks-recovery")
LOCK = "worker.lock"
PENDING = "pending"
JOURNAL = "cutover"
PUBLIC_STATUS = Path("/var/lib/epic-stocks-diagnostics/recovery.json")
MAX_ARCHIVE = 2 * 1024**3
MAX_SECRET = 1024 * 1024
AGE_IDENTITY = re.compile(rb"AGE-SECRET-KEY-1[0-9A-Z]{58}")


def now():
    return datetime.now(timezone.utc)


def atomic_json(path, value, mode=0o600):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temp, mode)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def command(args, *, input=None, capture=False, timeout=120):
    """Never let command output or arguments reach the worker journal."""
    try:
        return subprocess.run(args, input=input, check=True, timeout=timeout,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).stdout
    except (OSError, subprocess.SubprocessError):
        raise Refusal("candidate_failed") from None


def rsa_label(request):
    fields = [request[field] for field in ("environment", "run_id", "destination_id", "challenge_id")]
    if request.get("mode") in {"recover", "railway"}:
        fields.append(request["mode"])
    if request.get("source") == "fixture":
        fields.append("fixture")
    return "|".join(fields).encode("ascii")


def new_challenge(private, clock):
    private.unlink(missing_ok=True)
    command(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt",
             "rsa_keygen_bits:2048", "-out", str(private)])
    private.chmod(0o600)
    public = command(["openssl", "pkey", "-in", str(private), "-pubout", "-outform", "DER"],
                     capture=True)
    result = {"id": uuid.uuid4().hex, "public_key": base64.b64encode(public).decode("ascii"),
              "expires_at": (clock + CHALLENGE_TTL).isoformat()}
    if not safe_challenge(result, clock):
        raise Refusal("unavailable")
    return result


def open_identity(private, request):
    try:
        raw = command(["openssl", "pkeyutl", "-decrypt", "-inkey", str(private),
                       "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256",
                       "-pkeyopt", "rsa_mgf1_md:sha256",
                       "-pkeyopt", "rsa_oaep_label:" + rsa_label(request).hex()],
                      input=base64.b64decode(request["sealed_identity"]), capture=True)
        if not AGE_IDENTITY.fullmatch(raw):
            raise Refusal("key_failed")
        return raw + b"\n"
    except Refusal:
        raise Refusal("key_failed") from None
    finally:
        # A challenge is single-use even if decryption fails.
        private.unlink(missing_ok=True)


def storage(environment, controls, env):
    """Use the same fixed configuration and credentials as the host backup job."""
    try:
        configured = validate_settings(read_json(controls / "settings.json"), environment)
        cfg = backup.config(env, configured)
    except FileNotFoundError:
        cfg = backup.config(env)
        configured = validate_settings({"version": 1, "environment": environment, **EMPTY_SETTINGS,
             "enabled": cfg is not None, "account_id": env.get("BACKUP_R2_ACCOUNT_ID", ""),
             "bucket": env.get("BACKUP_BUCKET", ""), "recipient": env.get("BACKUP_AGE_RECIPIENT", ""),
             "retention_days": cfg["retention_days"] if cfg else 30}, environment)
    if not cfg or not configured["enabled"]:
        raise Refusal("unavailable")
    return configured, cfg


class RecoveryStore(backup.Store):
    def download(self, key, dest):
        limit = MAX_ARCHIVE if key.endswith("/database.dump.age") else MAX_SECRET
        return super().download(key, dest, max_bytes=limit)


class FixtureStore(RecoveryStore):
    """Fixed namespace shared by the trusted staging publisher and test worker."""

    def __init__(self, cfg, settings):
        if settings["environment"] != "staging":
            raise Refusal("invalid_request")
        super().__init__(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
        self.prefix = "recovery-fixtures/" + fixture_destination(settings) + "/"

    def _key(self, key):
        if not re.fullmatch(r"staging/[0-9]{8}T[0-9]{6}Z/(manifest\.json|database\.dump\.age|secrets\.tar\.age)", key):
            raise Refusal("invalid_request")
        return self.prefix + key

    def list(self, prefix):
        if prefix != "staging/":
            raise Refusal("invalid_request")
        full = self.prefix + prefix
        return [key.removeprefix(self.prefix) for key in super().list(full) if key.startswith(full)]

    def download(self, key, dest):
        return super().download(self._key(key), dest)

    def put_file(self, key, path, sha256):
        return super().put_file(self._key(key), path, sha256)

    def put_bytes(self, key, data):
        return super().put_bytes(self._key(key), data)

    def delete(self, key):
        return super().delete(self._key(key))


def fixture_inventory(environment, controls, env, clock, previous):
    if environment != "staging":
        return None
    try:
        settings, cfg = storage(environment, controls, env)
        target = fixture_destination(settings)
        if (previous and previous["destination_id"] == target
                and clock - datetime.fromisoformat(previous["observed_at_utc"]) < timedelta(minutes=5)):
            return previous
        runs = backup.complete_runs(FixtureStore(cfg, settings), environment)
        return {"destination_id": target, "observed_at_utc": clock.isoformat(), "runs": runs[:1],
                "truncated": False}
    except (Refusal, backup.BackupError, OSError, ValueError, ET.ParseError, http.client.HTTPException):
        return None


def recovered_secrets(bundle, identity, names):
    # The encrypted archive contains a tightly bounded set of small files.
    # Never extract paths from a tar archive or persist decrypted contents.
    try:
        with subprocess.Popen(["age", "-d", "-i", "-", str(bundle / "secrets.tar.age")],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as proc:
            proc.stdin.write(identity)
            proc.stdin.close()
            plaintext = proc.stdout.read(MAX_SECRET + 1)
            if len(plaintext) > MAX_SECRET:
                proc.kill()
                raise Refusal("key_failed")
            if proc.wait(timeout=60) != 0:
                raise Refusal("key_failed")
        with tarfile.open(fileobj=io.BytesIO(plaintext), mode="r:") as archive:
            secrets = {}
            for name in names:
                members = [member for member in archive.getmembers() if member.name == name]
                if len(members) != 1 or not members[0].isfile() or not 32 <= members[0].size <= 4096:
                    raise Refusal("key_failed")
                secrets[name] = archive.extractfile(members[0]).read()
            return secrets
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError):
        raise Refusal("key_failed") from None


def recovered_key(bundle, identity):
    key = recovered_secrets(bundle, identity, ["key_encryption_key"])["key_encryption_key"]
    if not re.fullmatch(rb"[0-9a-fA-F]{64}", key):
        raise Refusal("key_failed")
    return key


def names(job_id):
    if not HEX_32.fullmatch(job_id):
        raise ValueError("Invalid isolated job ID")
    return "epic-recovery-" + job_id + "-db", "epic-recovery-" + job_id + "-net"


def cleanup(job_id):
    database, network = names(job_id)
    # Only unique job-owned names; never a live Compose container or network.
    for args in (["docker", "rm", "-f", "-v", database + "-check"],
                 ["docker", "rm", "-f", "-v", database], ["docker", "network", "rm", network]):
        try:
            command(args)
        except Refusal:
            pass


def isolated_test(bundle, identity, job_id, report, *, prepare=None):
    """Restore only into a new, un-published internal network and disposable DB.

    Explicitly use the currently deployed immutable application image to open
    the recovered master and user keys, without starting the application or
    connecting to its live volumes, DB, Redis, SMTP, or scheduler.
    """
    if shutil.disk_usage(bundle).free < MAX_ARCHIVE:
        raise Refusal("unavailable")
    key = recovered_key(bundle, identity)
    database, network = names(job_id)
    image = command(["docker", "inspect", "--format", "{{.Image}}", "epic-stocks-app"],
                    capture=True).decode("ascii").strip()
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise Refusal("candidate_failed")
    keep = False
    try:
        command(["docker", "network", "create", "--internal", network])
        command(["docker", "run", "--detach", "--rm", "--pull", "never", "--name", database,
                 "--network", network, "--network-alias", "candidate", "--memory", "512m",
                 "--cpus", "1", "--pids-limit", "128", "--security-opt", "no-new-privileges",
                 "--tmpfs", "/var/lib/postgresql/data:rw,nosuid,nodev,noexec,size=256m",
                 "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "postgres:16-alpine"])
        for _ in range(60):
            try:
                command(["docker", "exec", "--user", "postgres", database, "pg_isready",
                         "-U", "postgres"], timeout=5)
                break
            except Refusal:
                time.sleep(1)
        else:
            raise Refusal("candidate_failed")
        report("restoring")
        decrypt = subprocess.Popen(["age", "-d", "-i", "-", str(bundle / "database.dump.age")],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL)
        try:
            decrypt.stdin.write(identity)
            decrypt.stdin.close()
            subprocess.run(["docker", "exec", "-i", "--user", "postgres", database,
                            "pg_restore", "-U", "postgres", "-d", "postgres", "--no-owner",
                            "--single-transaction", "--exit-on-error"], stdin=decrypt.stdout,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=900)
            if decrypt.wait(timeout=60) != 0:
                raise Refusal("key_failed")
        except (OSError, subprocess.SubprocessError):
            raise Refusal("candidate_failed") from None
        finally:
            decrypt.stdout.close()
            if decrypt.poll() is None:
                decrypt.kill()
                decrypt.wait()
        report("verifying")
        verify_candidate(job_id, image, key, prepare["ledger"] if prepare else None)
        if prepare:
            pending = prepare["directory"]
            pending.mkdir(mode=0o700)
            atomic_json(pending / "request.json", {**prepare["coordinates"], "image": image})
            atomic_bytes(pending / "manifest", prepare["manifest"])
            atomic_bytes(pending / "key", key)
            keep = True
    finally:
        if not keep:
            cleanup(job_id)


def atomic_bytes(path, value):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        dir_fd = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def verify_candidate(job_id, image, key, ledger=None):
    database, network = names(job_id)
    # The secret and ledger go through stdin, with no live service attached.
    command(["docker", "run", "--rm", "-i", "--pull", "never", "--name", database + "-check",
             "--network", network, "--memory", "512m", "--cpus", "1", "--pids-limit", "128",
             "--security-opt", "no-new-privileges",
             "-e", "DATABASE_URL=postgresql://postgres@candidate:5432/postgres",
             "--entrypoint", "python", image, "-m", "recovery_candidate",
             *(["--apply-ledger"] if ledger is not None else [])],
            input=key if ledger is None else key + b"\n" + ledger, timeout=900)


def perform(request, identity, controls, env, scratch, report):
    fixture = request.get("source") == "fixture"
    if fixture and (request["environment"] != "staging" or request.get("mode", "test") != "test"):
        raise Refusal("invalid_request")
    settings, cfg = storage(request["environment"], controls, env)
    target = fixture_destination(settings) if fixture else destination_id(settings)
    if request["destination_id"] != target:
        raise Refusal("destination_changed")
    if shutil.disk_usage(scratch).free < MAX_ARCHIVE * 2:
        raise Refusal("unavailable")
    store = (FixtureStore(cfg, settings) if fixture else
             RecoveryStore(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"]))
    try:
        if request["run_id"] not in backup.complete_runs(store, request["environment"]):
            raise Refusal("archive_failed")
        bundle = scratch / "encrypted"
        backup.fetch(store, request["environment"], request["run_id"], bundle)
    except (backup.BackupError, OSError, ValueError):
        raise Refusal("archive_failed") from None
    preparation = None
    if request.get("mode") == "recover":
        from recovery_ledger import Ledger
        try:
            manifest = (bundle / "manifest.json").read_bytes()
            ledger = Ledger.configured(request["environment"], {**env,
                "BACKUP_R2_ACCOUNT_ID": settings.get("account_id", ""), "BACKUP_BUCKET": settings["bucket"]})
            entries = ledger.verified_entries(request["run_id"], request["destination_id"], manifest)
        except (backup.BackupError, OSError, ValueError):
            raise Refusal("ledger_unverified") from None
        coordinates = {name: request[name] for name in ("challenge_id", "run_id", "environment", "destination_id")}
        preparation = {"directory": scratch.parent / PENDING, "coordinates": coordinates,
                       "ledger": entries, "manifest": manifest}
    isolated_test(bundle, identity, request["challenge_id"], report, prepare=preparation)


def railway_restore_mailbox(controls, env):
    from railway_restore_mailbox import Mailbox

    settings, config = storage("production", controls, env)
    return destination_id(settings), Mailbox.configured(config, env)


def check_railway_restore_mailbox(controls, env, clock):
    """Read and validate the status object without sending a restore request."""
    if not env.get("RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET"):
        return "relay disabled"
    try:
        target, mailbox = railway_restore_mailbox(controls, env)
    except (Refusal, backup.BackupError, OSError, ValueError):
        return "host settings or credentials unavailable"
    try:
        payload = mailbox.status()
    except Refusal:
        return "mailbox status authentication or format check failed"
    except (backup.BackupError, OSError, ValueError, http.client.HTTPException):
        return "mailbox read failed"
    if payload is None:
        return "mailbox status missing"
    if payload.get("destination_id") != target:
        return "backup destination mismatch"
    current = safe_railway_restore_status(payload, target, clock())
    if current is None:
        return "mailbox status stale or invalid"
    return "challenge ready" if current["challenge"] else "no current challenge"


def relay_railway_restore(controls, public, env, clock):
    """Run on the Hetzner host. The web app never receives mailbox credentials."""
    target, mailbox = railway_restore_mailbox(controls, env)
    current = safe_railway_restore_status(mailbox.status(), target, clock())
    if current is None:
        public.unlink(missing_ok=True)
        return
    try:
        request = validate_request(read_json(controls / RAILWAY_RESTORE_REQUEST), "production",
                                   allow_production_railway=True)
    except (OSError, ValueError):
        request = None
    challenge = current["challenge"]
    job = current["job"]
    if (request and request.get("mode") == "railway" and request["destination_id"] == target
            and (not job or request["challenge_id"] != job["id"])):
        if challenge and request["challenge_id"] == challenge["id"]:
            mailbox.send(request)
            current["challenge"] = None
            state, error = "queued", None
        elif challenge:
            # The worker has rotated the key and cannot accept this submission.
            state, error = "failed", "expired"
        else:
            # A busy worker may publish the matching result on the next poll.
            atomic_json(public, current, 0o644)
            return
        current["job"] = {"id": request["challenge_id"], "run_id": request["run_id"],
                          "destination_id": target, "mode": "railway", "state": state,
                          "updated_at": clock().isoformat(), "error": error}
    atomic_json(public, current, 0o644)


def process(environment, controls=CONFIG_DIR, directory=STATE_DIR, public=PUBLIC_STATUS,
            env=os.environ, clock=now, action=perform):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if environment == "production" and env.get("RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET"):
        try:
            relay_railway_restore(controls, public.parent / RAILWAY_RESTORE_STATUS, env, clock)
        except (Refusal, backup.BackupError, OSError, ValueError, http.client.HTTPException):
            # A mailbox outage must not interrupt the existing recovery worker.
            (public.parent / RAILWAY_RESTORE_STATUS).unlink(missing_ok=True)
    state_path, private = directory / "state.json", directory / "challenge.pem"
    try:
        saved = read_json(state_path)
    except FileNotFoundError:
        saved = {}
    if (directory / JOURNAL).exists():
        # The protected workflow resumes interrupted cutovers before doing anything else.
        return
    challenge = saved.get("challenge")
    job = safe_job(saved.get("job"))
    publication_lock = threading.Lock()

    try:
        from recovery_ledger import Ledger
        Ledger.configured(environment, env)
        recover_available = True
    except (backup.BackupError, OSError, ValueError):
        recover_available = False

    railway_available = False
    if environment == "staging" and recover_available and env.get("RAILWAY_STAGING_DEPLOY_TOKEN"):
        from railway_backup_handoff import railway_config

        try:
            railway_config(env)
            railway_available = bool(shutil.which("age-keygen"))
        except Refusal:
            pass

    inventory = fixture_inventory(environment, controls, env, clock(), safe_inventory(saved.get("fixture_inventory")))

    def publish():
        with publication_lock:
            state = {"version": VERSION, "environment": environment, "challenge": challenge,
                     "job": job, "collected_at": clock().isoformat()}
            state["recover_available"] = recover_available
            state["railway_available"] = railway_available
            state["fixture_inventory"] = inventory
            atomic_json(state_path, state)
            atomic_json(public, state, 0o644)

    if job and job["state"] == "awaiting_approval":
        if clock() - datetime.fromisoformat(job["updated_at"]) < timedelta(minutes=30):
            publish()
            return
        cleanup(job["id"])
        shutil.rmtree(directory / PENDING, ignore_errors=True)
        job.update(state="failed", error="expired", updated_at=clock().isoformat())
    if job and job["state"] not in {"succeeded", "failed", "recovered", "rolled_back", "railway_verified"}:
        cleanup(job["id"])
        shutil.rmtree(directory / PENDING, ignore_errors=True)
        job.update(state="failed", error="interrupted", updated_at=clock().isoformat())
        challenge = None
        private.unlink(missing_ok=True)
    try:
        request = validate_request(read_json(controls / REQUEST), environment)
    except (OSError, ValueError):
        request = None
    if (request and challenge and request["challenge_id"] == challenge.get("id")
            and (not job or job["id"] != request["challenge_id"])):
        mode = request.get("mode", "test")
        job = {"id": request["challenge_id"], "run_id": request["run_id"],
               "destination_id": request["destination_id"], "state": "checking",
               "mode": mode,
               **({"source": "fixture"} if request.get("source") == "fixture" else {}),
               "error": None, "updated_at": clock().isoformat()}
        valid = safe_challenge(challenge, clock()) and private.is_file()
        challenge = None
        publish()
        try:
            if not valid:
                raise Refusal("expired")
            if mode == "railway" and not railway_available:
                raise Refusal("unavailable")
            identity = open_identity(private, request)

            def report(state):
                job.update(state=state, updated_at=clock().isoformat())
                publish()

            stopped = threading.Event()

            def heartbeat():
                while not stopped.wait(30):
                    try:
                        publish()
                    except OSError:
                        return

            thread = threading.Thread(target=heartbeat, daemon=True)
            thread.start()
            try:
                with tempfile.TemporaryDirectory(prefix="test-", dir=directory) as temp:
                    if mode == "railway":
                        from railway_backup_handoff import restore_railway_backup
                        restore_railway_backup(request, identity, controls, env, Path(temp), report)
                    else:
                        action(request, identity, controls, env, Path(temp), report)
            finally:
                stopped.set()
                thread.join()
            state = {"recover": "awaiting_approval", "railway": "railway_verified"}.get(mode, "succeeded")
            job.update(state=state, error=None, updated_at=clock().isoformat())
        except Refusal as exc:
            job.update(state="failed", error=exc.code, updated_at=clock().isoformat())
        except Exception:
            # No exception strings: libraries can embed file names or secrets.
            job.update(state="failed", error="candidate_failed", updated_at=clock().isoformat())
        finally:
            private.unlink(missing_ok=True)
            publish()
    elif request and (not job or job["id"] != request["challenge_id"]):
        # A timer rotation can race a browser that saw the previous challenge.
        # Report refusal for that exact submission, rather than leaving the
        # browser waiting indefinitely. Do not consume the current challenge.
        job = {"id": request["challenge_id"], "run_id": request["run_id"],
               "destination_id": request["destination_id"], "state": "failed",
               "mode": request.get("mode", "test"),
               "error": "expired", "updated_at": clock().isoformat()}
    if not safe_challenge(challenge, clock()) or not private.is_file():
        challenge = new_challenge(private, clock())
    publish()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--environment", choices=("staging", "production"), required=True)
    parser.add_argument("--check-railway-mailbox", action="store_true")
    args = parser.parse_args()
    if args.check_railway_mailbox:
        if args.environment != "production":
            parser.error("The Railway mailbox check requires production configuration")
        outcome = check_railway_restore_mailbox(CONFIG_DIR, os.environ, now)
        print("Railway restore handoff: " + outcome)
        raise SystemExit(outcome not in {"challenge ready", "relay disabled"})
    with (STATE_DIR / LOCK).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        process(args.environment)
