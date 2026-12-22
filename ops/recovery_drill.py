"""Exercise recovery on a disposable GitHub-hosted runner, never on a VPS.

The PR run uses a private temporary filesystem store. The trusted staging
push additionally exercises real R2 in a run-specific drills/ namespace.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tarfile
import tempfile
import time
from unittest.mock import patch

import backup_database as backup

BUCKET = "epic-stocks-backup-staging"
SURVIVOR = "recovery-survivor@example.invalid"
DELETED = "recovery-deleted@example.invalid"
ROLLBACK_MARKER = "recovery-rollback-marker@example.invalid"
SECRET_NAMES = ("BACKUP_ACCESS_KEY_ID", "BACKUP_SECRET_ACCESS_KEY", "BACKUP_R2_ACCOUNT_ID")
SHA = re.compile(r"[a-f0-9]{40}")
SAFE_KEY = re.compile(r"[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*")


class LockedFixtureStore:
    """Uncredentialed simulation of R2 conditional writes and immutable objects."""
    def __init__(self):
        self.objects = {}
        self.locked = True

    def list(self, prefix):
        return sorted(name for name in self.objects if name.startswith(prefix))

    def _request(self, method, key, *, body=b"", extra=None):
        from types import SimpleNamespace
        connection = SimpleNamespace(close=lambda: None)
        if method == "GET":
            if key not in self.objects:
                raise backup.BackupError("GET failed: HTTP 404")
            return None, io.BytesIO(self.objects[key]), connection
        if method != "PUT" or extra != {"if-none-match": "*"}:
            raise ValueError("Unexpected ledger request")
        if key in self.objects:
            from recovery_ledger import LOCKED
            raise backup.BackupError(LOCKED if self.locked else "PUT failed: HTTP 412")
        self.objects[key] = body
        return None, None, connection


def exercise_cutover(scratch, bundle, identity, run_id, ledger_bytes, backup_key):
    import uuid
    from recovery_ledger import Ledger
    import recovery_cutover as cut
    import recovery_worker as worker
    from services.backup_protocol import destination_id

    settings = {"environment": "staging", "bucket": "fictional"}
    destination = destination_id(settings)
    manifest = (bundle / "manifest.json").read_bytes()
    ledger = Ledger(LockedFixtureStore(), "staging/fictional/")
    ledger.anchor(run_id, destination, manifest)
    for entry in json.loads(ledger_bytes)["entries"]:
        ledger.record(entry)
    verified = ledger.verified_entries(run_id, destination, manifest)
    root = scratch / "cutover-state"
    root.mkdir()
    deploy = scratch / "deploy-state"
    (deploy / ".secrets").mkdir(parents=True)
    (deploy / ".env").write_text("FIXTURE=1\n")
    original_key = os.environ["KEY_ENCRYPTION_KEY"].encode()
    original_jwt = os.environ["JWT_SECRET"].encode()
    expected_backup_key = backup_key.encode()
    if original_key == expected_backup_key:
        raise ValueError("Cutover requires distinct live and backup fixture keys")
    (deploy / ".secrets/key_encryption_key").write_bytes(original_key)
    (deploy / ".secrets/jwt_secret").write_bytes(original_jwt)
    image = worker.command(["docker", "inspect", "--format", "{{.Image}}", "epic-stocks-app"],
                           capture=True).decode().strip()
    public = scratch / "cutover-status.json"
    # This account exists only in the disposable live scratch database and
    # was created after the backup. A rollback must retain it; recovery must not.
    exercise_user(ROLLBACK_MARKER)
    assert_users("vesting", [SURVIVOR, ROLLBACK_MARKER])

    def stop():
        compose("stop", "app")

    # These are the only host operations substituted. The database copy,
    # renames, health check, state journal and credential writes are real.
    with patch.object(cut, "maintenance"), patch.object(cut, "require_open_site"), \
         patch.object(cut, "pause_services", side_effect=stop), \
         patch.object(cut.Ledger, "configured", return_value=ledger), \
         patch.object(worker, "storage", return_value=(settings, {})), \
         patch.object(cut, "finish", side_effect=lambda directory, journal, job: (
             shutil.rmtree(directory / worker.PENDING), worker.cleanup(job), shutil.rmtree(journal)
         )):
        for should_fail in (True, False):
            job = uuid.uuid4().hex
            coords = {"challenge_id": job, "environment": "staging", "run_id": run_id, "destination_id": destination}
            worker.isolated_test(bundle, identity, job, lambda _: None,
                                 prepare={"directory": root / worker.PENDING, "coordinates": coords,
                                          "manifest": manifest, "ledger": verified})
            worker.atomic_json(root / "state.json", {"environment": "staging", "version": 1,
                "job": {"id": job, "run_id": run_id, "destination_id": destination, "mode": "recover",
                        "state": "awaiting_approval", "error": None, "updated_at": worker.now().isoformat()}})
            real_restart = cut.restart_app
            attempts = 0
            candidate_key_verified = False

            def restart():
                nonlocal attempts, candidate_key_verified
                attempts += 1
                if attempts == 1:
                    candidate_key_verified = (deploy / ".secrets/key_encryption_key").read_bytes() == expected_backup_key
                if should_fail and attempts == 1:
                    raise worker.Refusal("candidate_failed")
                os.environ["KEY_ENCRYPTION_KEY"] = (deploy / ".secrets/key_encryption_key").read_text()
                os.environ["JWT_SECRET"] = (deploy / ".secrets/jwt_secret").read_text()
                real_restart()
                if worker.command(["docker", "inspect", "--format", "{{.Image}}", "epic-stocks-app"],
                                  capture=True).decode().strip() != image:
                    raise ValueError("Unexpected recovered image")

            try:
                with patch.object(cut, "restart_app", side_effect=restart):
                    cut.cutover("staging", job, deploy, directory=root, public=public, config={})
            except worker.Refusal:
                if not should_fail:
                    raise
            finally:
                worker.cleanup(job)
            if not candidate_key_verified:
                raise ValueError("Candidate did not install the backup fixture key")
            expected = "rolled_back" if should_fail else "recovered"
            if read_status(public)["job"]["state"] != expected:
                raise ValueError("Unexpected cutover result")
            assert_users("vesting", [SURVIVOR, ROLLBACK_MARKER] if should_fail else [SURVIVOR])
            exercise_user(SURVIVOR)
            if should_fail:
                exercise_user(ROLLBACK_MARKER)
                if ((deploy / ".secrets/jwt_secret").read_bytes() != original_jwt
                        or (deploy / ".secrets/key_encryption_key").read_bytes() != original_key):
                    raise ValueError("Rollback did not restore the previous credentials")
            elif (deploy / ".secrets/key_encryption_key").read_bytes() != expected_backup_key:
                raise ValueError("Recovery did not retain the backup fixture key")
    summary(guarded_cutover="passed", forced_cutover_failure="rolled back and app verified",
            rollback_marker="post-backup fictional account retained on rollback and absent after recovery",
            fixture_keys="distinct live and backup keys; candidate, rollback and recovery verified")


def read_status(path):
    return json.loads(path.read_bytes())


def checked_key(key):
    if not SAFE_KEY.fullmatch(key) or any(p in (".", "..") for p in key.split("/")):
        raise ValueError("Invalid drill object key")
    return key


class DrillStore:
    """Restrict every real storage operation to one disposable run."""
    def __init__(self, inner, run_id):
        if not re.fullmatch(r"\d+-\d+", run_id):
            raise ValueError("Expected an Actions run ID and attempt")
        self.inner = inner
        self.prefix = f"drills/{run_id}/"

    def key(self, key):
        return self.prefix + checked_key(key)

    def put_file(self, key, path, digest):
        self.inner.put_file(self.key(key), path, digest)

    def put_bytes(self, key, data):
        self.inner.put_bytes(self.key(key), data)

    def download(self, key, dest):
        self.inner.download(self.key(key), dest)

    def list(self, prefix):
        if prefix and not re.fullmatch(r"[a-zA-Z0-9_-]+/", prefix):
            raise ValueError("Invalid drill listing prefix")
        full = self.prefix + prefix
        keys = self.inner.list(full)
        if any(not key.startswith(full) for key in keys):
            raise ValueError("Storage returned an object outside the drill")
        return [checked_key(key[len(self.prefix):]) for key in keys]

    def delete(self, key):
        self.inner.delete(self.key(key))

    def cleanup(self):
        for key in sorted(self.list(""), key=lambda k: not k.endswith("/manifest.json")):
            self.delete(key)


class LocalStore:
    """Filesystem equivalent for uncredentialed PR runs; R2 is tested separately."""
    def __init__(self, root):
        self.root = root

    def path(self, key):
        return self.root / checked_key(key)

    def put_bytes(self, key, data):
        path = self.path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def put_file(self, key, path, digest):
        if backup.sha256_file(path) != digest:
            raise ValueError("Upload digest mismatch")
        self.put_bytes(key, path.read_bytes())

    def list(self, prefix):
        return [p.relative_to(self.root).as_posix() for p in self.root.rglob("*")
                if p.is_file() and p.relative_to(self.root).as_posix().startswith(prefix)]

    def download(self, key, dest):
        shutil.copyfile(self.path(key), dest)

    def delete(self, key):
        self.path(key).unlink()


def validate_runner(env, mode):
    if env.get("GITHUB_ACTIONS") != "true" or env.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise ValueError("Recovery drill requires a disposable GitHub-hosted runner")
    if mode == "r2" and (env.get("GITHUB_REF") != "refs/heads/staging"
                         or env.get("GITHUB_EVENT_NAME") != "push"):
        raise ValueError("R2 drill only runs on a trusted staging push")
    for name in ("GITHUB_SHA", "RECOVERY_PREVIOUS_SHA"):
        if not SHA.fullmatch(env.get(name, "")):
            raise ValueError(f"{name} must identify an exact commit")


def run(*args, cwd=None, input=None, capture=False):
    result = subprocess.run(args, cwd=cwd, input=input, text=True, check=True,
                            stdout=subprocess.PIPE if capture else None)
    return result.stdout.strip() if capture else None


def revision(output):
    matches = re.findall(r"^([a-zA-Z0-9_]+) \(head\)$", output, re.MULTILINE)
    if len(matches) != 1:
        raise ValueError("Expected one Alembic head")
    return matches[0]


def compose(*args, capture=False, input=None):
    return run("docker", "compose", *args, capture=capture, input=input)


def database_revision():
    return compose("exec", "-T", "db", "psql", "-U", "postgres", "-d", "vesting",
                   "-Atc", "SELECT version_num FROM alembic_version;", capture=True)


def assert_users(database, expected):
    result = compose("exec", "-T", "db", "psql", "-U", "postgres", "-d", database,
                     "-Atc", "SELECT email FROM users ORDER BY email;", capture=True)
    if set(result.splitlines()) != set(expected):
        raise ValueError("Unexpected account set in scratch database")


def exercise_user(email):
    # Run the repository's local E2E fixture entry point inside the loopback-only
    # container. No session cookies or response bodies are written to logs.
    script = """
import http.cookiejar, json, urllib.request
email = %r
jar = http.cookiejar.CookieJar()
client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
req = urllib.request.Request('http://127.0.0.1:8000/api/auth/test-login',
    data=json.dumps({'email': email, 'name': 'Recovery drill'}).encode(),
    headers={'Content-Type': 'application/json'})
with client.open(req, timeout=20) as r:
    assert r.status == 200
with client.open('http://127.0.0.1:8000/api/me', timeout=20) as r:
    assert r.status == 200
    assert json.load(r)['email'] == email
""" % email
    compose("exec", "-T", "app", "python", "-", input=script)


def delete_fixture():
    script = """
import database
from scaffold.models import User
from scaffold.user_deletion import delete_user
db = database.SessionLocal()
try:
    user = db.query(User).filter(User.email == %r).one()
    delete_user(db, user.id)
    db.commit()
finally:
    db.close()
""" % DELETED
    compose("exec", "-T", "app", "python", "-", input=script)


def restore_database(key, archive):
    compose("exec", "-T", "db", "createdb", "-U", "postgres", "restore_test")
    with subprocess.Popen(["age", "-d", "-i", str(key), str(archive)],
                          stdout=subprocess.PIPE) as decrypt:
        try:
            subprocess.run(["docker", "compose", "exec", "-T", "db", "pg_restore",
                            "-U", "postgres", "-d", "restore_test", "--no-owner",
                            "--single-transaction", "--exit-on-error"],
                           stdin=decrypt.stdout, check=True)
        finally:
            decrypt.stdout.close()
        if decrypt.wait() != 0:
            raise ValueError("Backup decryption failed")


def summary(**fields):
    # Never include keys, host data, or raw account records.
    print(json.dumps(fields, sort_keys=True), flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as output:
            output.write("\n\n" + "\n".join(f"- **{k}:** {v}" for k, v in fields.items()) + "\n")


def publish_fixture(repo, scratch, credentials, recipient, bucket=""):
    """Publish only the hosted runner's fictional database. The operator keeps the identity offline."""
    from recovery_worker import FixtureStore
    from services.backup_protocol import validate_settings
    if not recipient:
        summary(deployed_fixture="Skipped: configure the staging BACKUP_AGE_RECIPIENT public key")
        return
    settings = validate_settings({
        "version": 1, "environment": "staging", "enabled": True,
        "account_id": credentials["BACKUP_R2_ACCOUNT_ID"], "bucket": bucket or BUCKET,
        "recipient": recipient, "retention_days": 7,
    }, "staging")
    env = {**credentials, "BACKUP_BUCKET": settings["bucket"], "BACKUP_AGE_RECIPIENT": recipient,
           "BACKUP_RETENTION_DAYS": "7"}
    cfg = backup.config(env, settings)
    store = FixtureStore(cfg, settings)
    assert_users("vesting", [SURVIVOR])
    clock = datetime.now(timezone.utc)
    stamp = clock.strftime(backup.STAMP_FORMAT)
    path = scratch / "fixture-backup-status.json"
    with patch.object(backup, "Store", return_value=store):
        backup.run("staging", repo, status_path=path, env=env, now=clock)
    status = read_status(path)
    if (status["last_result"] != "success" or status["prune_error"]
            or stamp not in backup.complete_runs(store, "staging")):
        raise ValueError("Staging fictional backup publication failed")
    backup.fetch(store, "staging", stamp, scratch / "published-fixture-readback")
    summary(deployed_fixture=stamp, fixture_note="Fictional data only; staging Test restore card")


def drill(mode):
    validate_runner(os.environ, mode)
    repo = Path.cwd()
    current = os.environ["GITHUB_SHA"]
    previous = os.environ["RECOVERY_PREVIOUS_SHA"]
    if current == previous or run("git", "rev-parse", "HEAD", capture=True) != current:
        raise ValueError("Expected distinct, exact checked-out commits")
    run("git", "merge-base", "--is-ancestor", previous, current)
    if run("git", "diff", "--name-only", previous, current, "--", "backend/alembic", capture=True):
        raise ValueError("Schema-changing rollback requires a separately reviewed downgrade target")
    if (repo / ".env").exists() or (repo / ".secrets").exists():
        raise ValueError("Refusing a checkout with existing configuration")
    if run("docker", "ps", "-aq", "--filter", "name=epic-stocks-app", capture=True):
        raise ValueError("Refusing a Docker daemon with an existing application")

    fixture_recipient = os.environ.pop("RECOVERY_FIXTURE_AGE_RECIPIENT", "")
    fixture_bucket = os.environ.pop("RECOVERY_FIXTURE_BUCKET", "")
    storage = {name: os.environ.pop(name, "") for name in SECRET_NAMES}
    if mode == "r2":
        if not re.fullmatch(r"[a-f0-9]{32}", storage["BACKUP_R2_ACCOUNT_ID"]):
            raise ValueError("Staging R2 account ID is missing")
        if not all(storage.values()):
            raise ValueError("Staging R2 credentials are missing")
    elif any(storage.values()):
        raise ValueError("PR drill must not receive storage credentials")

    with tempfile.TemporaryDirectory(prefix="epic-stocks-recovery-") as temp:
        scratch = Path(temp)
        key = scratch / "restore-key"
        run("age-keygen", "-o", str(key), capture=True)
        recipient = run("age-keygen", "-y", str(key), capture=True)
        # The age recipient is public; do not pass the identity into containers.
        endpoint = ("https://" + storage["BACKUP_R2_ACCOUNT_ID"] + ".r2.cloudflarestorage.com"
                    if mode == "r2" else "http://127.0.0.1")
        credentials = {
            "BACKUP_BUCKET": BUCKET, "BACKUP_S3_ENDPOINT": endpoint,
            "BACKUP_ACCESS_KEY_ID": storage["BACKUP_ACCESS_KEY_ID"] or "fixture",
            "BACKUP_SECRET_ACCESS_KEY": storage["BACKUP_SECRET_ACCESS_KEY"] or "fixture",
            "BACKUP_AGE_RECIPIENT": recipient,
            "BACKUP_R2_ACCOUNT_ID": storage["BACKUP_R2_ACCOUNT_ID"],
        }
        inner = (backup.Store(endpoint, BUCKET, credentials["BACKUP_ACCESS_KEY_ID"],
                              credentials["BACKUP_SECRET_ACCESS_KEY"])
                 if mode == "r2" else LocalStore(scratch / "objects"))
        store = DrillStore(inner, os.environ["GITHUB_RUN_ID"] + "-" + os.environ["GITHUB_RUN_ATTEMPT"])
        if store.list(""):
            raise ValueError("Drill namespace is not empty")

        # These values are generated for the container only; no repository or
        # deployment secrets are read. No ports are published to the host.
        os.environ.update({
            "COMPOSE_PROJECT_NAME": "recovery-drill", "APP_ENV": "development",
            "COMMIT_SHA": current, "KEY_ENCRYPTION_KEY": secrets.token_hex(32),
            "POSTGRES_PASSWORD": secrets.token_hex(24), "REDIS_PASSWORD": secrets.token_hex(24),
            "JWT_SECRET": secrets.token_hex(32), "DOMAIN": "", "OIDC_PROVIDERS": "[]",
            "RUN_MIGRATIONS_ON_STARTUP": "1", "SAMPLE_SYSTEM_METRICS": "0",
        })
        override = scratch / "drill-compose.yml"
        override.write_text("services:\n  app:\n    environment:\n      E2E_TEST: '1'\n")
        os.environ["COMPOSE_FILE"] = str(repo / "docker-compose.yml") + ":" + str(override)
        (repo / ".env").write_text(f"COMMIT_SHA={current}\n")
        (repo / ".secrets").mkdir(mode=0o700)
        (repo / ".secrets" / "jwt_secret").write_text("fictional-fixture")
        (repo / ".secrets" / "key_encryption_key").write_text(os.environ["KEY_ENCRYPTION_KEY"])
        previous_checkout = scratch / "previous"
        previous_image = "epic-stocks-rollback-target:" + previous
        network_created = False
        worktree_created = False
        try:
            run("git", "worktree", "add", "--detach", str(previous_checkout), previous)
            worktree_created = True
            run("docker", "build", "--tag", previous_image, str(previous_checkout))
            older = revision(run("docker", "run", "--rm", "--network", "none", "--entrypoint", "python",
                                 previous_image, "-m", "alembic", "-c", "/app/alembic.ini", "heads",
                                 capture=True))
            run("git", "worktree", "remove", str(previous_checkout))
            worktree_created = False
            run("docker", "network", "create", "proxy")
            network_created = True
            compose("up", "-d", "--build", "--wait", "--wait-timeout", "120")
            if database_revision() != older:
                raise ValueError("Newer database revision differs from approved code-only target")
            exercise_user(SURVIVOR)
            exercise_user(DELETED)
            assert_users("vesting", [SURVIVOR, DELETED])

            now = datetime.now(timezone.utc)
            stamp = now.strftime(backup.STAMP_FORMAT)
            status_path = scratch / "status.json"
            # Use the production backup and fetch functions exactly; only the
            # Store is scoped to this disposable namespace, including pruning.
            with patch.object(backup, "Store", return_value=store):
                backup.run("staging", repo, status_path=status_path, env=credentials, now=now)
            status = json.loads(status_path.read_text())
            if status["last_result"] != "success" or status["last_success_run"] != stamp or status["prune_error"]:
                raise ValueError("Backup run or inventory did not succeed")
            if backup.complete_runs(store, "staging") != [stamp]:
                raise ValueError("Scratch backup was not listed as a complete exact run")
            delete_fixture()
            assert_users("vesting", [SURVIVOR])
            # Only fictional markers: create an independently stored snapshot
            # after the deletion, separate from the earlier encrypted backup.
            ledger = compose("exec", "-T", "app", "python", "-c",
                             "from pathlib import Path; import os; "
                             "print((Path(os.environ['BACKUP_SETTINGS_DIR'])/'deleted-accounts.json').read_bytes().hex())",
                             capture=True)
            ledger_bytes = bytes.fromhex(ledger)
            from services.tombstone_protocol import validate_document
            if len(validate_document(json.loads(ledger_bytes))) != 1:
                raise ValueError("Expected one fictional deletion marker")
            ledger_digest = hashlib.sha256(ledger_bytes).hexdigest()
            ledger_key = "recovery-ledger/deleted-accounts.json"
            store.put_bytes(ledger_key, ledger_bytes)
            del ledger, ledger_bytes

            started = time.monotonic()
            if database_revision() != older:
                raise ValueError("Unexpected running revision")
            compose("stop", "app")
            run("git", "switch", "--detach", previous)
            os.environ.update(COMMIT_SHA=previous, RUN_MIGRATIONS_ON_STARTUP="0")
            if run("git", "rev-parse", "HEAD", capture=True) != previous:
                raise ValueError("Wrong rollback checkout")
            compose("up", "-d", "--build", "--wait", "--wait-timeout", "120")
            if compose("exec", "-T", "app", "printenv", "COMMIT_SHA", capture=True) != previous:
                raise ValueError("Wrong rollback build")
            compose("exec", "-T", "app", "curl", "-fsS", "http://localhost:8000/api/health", capture=True)
            if database_revision() != older:
                raise ValueError("Wrong rollback database revision")
            assert_users("vesting", [SURVIVOR])
            exercise_user(SURVIVOR)
            summary(rollback_seconds=round(time.monotonic() - started, 2), newer=current,
                    previous=previous, revision=older, rollback="passed (code-only, no downgrade)")

            # Return to the current release for testing the new recovery
            # controls; the rollback above deliberately exercised the OLD image.
            run("git", "switch", "--detach", current)
            os.environ.update(COMMIT_SHA=current, RUN_MIGRATIONS_ON_STARTUP="1")
            compose("up", "-d", "--build", "--wait", "--wait-timeout", "120")
            if compose("exec", "-T", "app", "printenv", "COMMIT_SHA", capture=True) != current:
                raise ValueError("Wrong recovery test build")
            exercise_user(SURVIVOR)

            bundle = scratch / "verified-restore"
            backup.fetch(store, "staging", stamp, bundle)
            manifest = json.loads((bundle / "manifest.json").read_text())
            if manifest["commit"] != current or manifest["kek_included"] is not True:
                raise ValueError("Manifest does not match the scratch backup")
            plaintext = subprocess.run(["age", "-d", "-i", str(key), str(bundle / "secrets.tar.age")],
                                       stdout=subprocess.PIPE, check=True).stdout
            with tarfile.open(fileobj=io.BytesIO(plaintext)) as archive:
                if archive.getnames() != ["jwt_secret", "key_encryption_key"] or archive.extractfile("jwt_secret").read() != b"fictional-fixture":
                    raise ValueError("Unexpected secret archive contents")
                recovered_kek = archive.extractfile("key_encryption_key").read().decode("ascii")
                if recovered_kek != os.environ["KEY_ENCRYPTION_KEY"]:
                    raise ValueError("Recovered database encryption key differs from the fixture")
            os.environ["KEY_ENCRYPTION_KEY"] = recovered_kek
            restore_database(key, bundle / "database.dump.age")
            assert_users("restore_test", [SURVIVOR, DELETED])
            # Run the documented restore-time CLI against the isolated restore,
            # never the live scratch DB; the external tombstone directory survives.
            os.environ["DATABASE_URL"] = "postgresql://postgres:" + os.environ["POSTGRES_PASSWORD"] + "@db:5432/restore_test"
            try:
                # Open the restored master key with the recovered KEK, then
                # decrypt a fictional account's wrapped key. This proves more
                # than PostgreSQL accepting the dump.
                compose("run", "--rm", "--no-deps", "-e", "DATABASE_URL",
                        "app", "python", "-c", """
import database
from scaffold.crypto import initialize_master_key, decrypt_user_key
from scaffold.models import User
db = database.SessionLocal()
try:
    initialize_master_key(db)
    user = db.query(User).filter(User.email == 'recovery-survivor@example.invalid').one()
    assert user.encrypted_key and len(decrypt_user_key(user.encrypted_key)) == 32
finally:
    db.close()
""")
                # A newly created scratch container simulates a lost host:
                # no original ledger is available in its candidate directory.
                candidate = ("run", "--rm", "--no-deps", "-T", "-e", "DATABASE_URL",
                             "-e", "BACKUP_SETTINGS_DIR=/tmp/candidate-tombstones", "app", "python")
                try:
                    compose(*candidate, "-m", "tombstone_reapply", "--expected-ledger-sha256", ledger_digest)
                except subprocess.CalledProcessError as exc:
                    if exc.returncode != 1:
                        raise
                else:
                    raise ValueError("Recovery accepted a missing deletion ledger")
                assert_users("restore_test", [SURVIVOR, DELETED])
                independent = scratch / "independent-ledger.json"
                store.download(ledger_key, independent)
                if hashlib.sha256(independent.read_bytes()).hexdigest() != ledger_digest:
                    raise ValueError("Independent fictional deletion ledger did not match")
                script = """
from pathlib import Path
import os, sys
from tombstone_reapply import main
folder = Path(os.environ['BACKUP_SETTINGS_DIR'])
folder.mkdir(mode=0o700)
(folder / 'deleted-accounts.json').write_bytes(bytes.fromhex(sys.stdin.read()))
sys.exit(main(sys.argv[1]))
"""
                compose(*candidate, "-c", script, ledger_digest, input=independent.read_bytes().hex())
            finally:
                os.environ.pop("DATABASE_URL", None)
            assert_users("restore_test", [SURVIVOR])
            assert_users("vesting", [SURVIVOR])
            # Run the actual Admin/MCP test worker's isolated candidate
            # implementation against the fictional bundle, not the live DB.
            from recovery_worker import isolated_test, AGE_IDENTITY
            import uuid
            fixture_identity = next(line for line in key.read_bytes().splitlines()
                                    if AGE_IDENTITY.fullmatch(line)) + b"\n"
            phases = []
            isolated_test(bundle, fixture_identity, uuid.uuid4().hex, phases.append)
            if phases != ["restoring", "verifying"]:
                raise ValueError("Unexpected isolated worker phases")
            assert_users("vesting", [SURVIVOR])
            summary(admin_recovery_worker="passed in disposable isolated candidate")
            # Start a fresh disposable live fixture under a different key.
            # The verified backup and independent ledger remain in scratch,
            # outside the Compose volumes. Never change a key on an existing DB.
            compose("down", "-v", "--remove-orphans")
            os.environ["KEY_ENCRYPTION_KEY"] = secrets.token_hex(32)
            if os.environ["KEY_ENCRYPTION_KEY"] == recovered_kek:
                raise ValueError("Expected distinct fixture keys")
            compose("up", "-d", "--wait", "--wait-timeout", "120")
            exercise_user(SURVIVOR)
            assert_users("vesting", [SURVIVOR])
            exercise_cutover(scratch, bundle, fixture_identity, stamp, independent.read_bytes(), recovered_kek)
            summary(backup_run=stamp, storage=mode, restore="passed", removed_restored_accounts=1,
                    secret_archive="verified; KEK recovered from encrypted archive",
                    lost_host_ledger="missing ledger refused; independent fictional copy verified")
            if mode == "r2":
                publish_fixture(repo, scratch, credentials, fixture_recipient, fixture_bucket)
        finally:
            try:
                store.cleanup()
            finally:
                if run("git", "rev-parse", "HEAD", capture=True) != current:
                    run("git", "switch", "--detach", current)
                if network_created:
                    compose("down", "-v", "--remove-orphans")
                    run("docker", "network", "rm", "proxy")
                if worktree_created:
                    run("git", "worktree", "remove", "--force", str(previous_checkout))
                (repo / ".env").unlink(missing_ok=True)
                shutil.rmtree(repo / ".secrets")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--storage", choices=("local", "r2"), required=True)
    drill(parser.parse_args().storage)
