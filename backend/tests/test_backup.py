"""Off-site backup: signing, the run against a fake S3 server, pruning, failure status and installer."""
import hashlib
import importlib.util
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tarfile
import textwrap
import threading
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

REPO = Path(__file__).resolve().parents[2]
NOW = datetime(2026, 11, 7, 3, 20, tzinfo=timezone.utc)
RECIPIENT = "age1" + "q" * 58


def load(name):
    spec = importlib.util.spec_from_file_location(name, REPO / f"ops/{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


backup = load("backup_database")


def test_account_day_usage_is_excluded_from_backup_data():
    cmd = backup.dump_command(Path('/srv/epic-stocks'))
    assert '--exclude-table-data=public.product_usage_days' in cmd
    assert '--exclude-table=public.product_usage_days' not in cmd
    assert '--exclude-table-data=public.email_announcements' in cmd
    assert '--exclude-table-data=public.email_announcement_recipients' in cmd


class FakeS3(BaseHTTPRequestHandler):
    objects: dict = {}
    log: list = []
    fail: set = set()

    def log_message(self, *args):
        pass

    def _key(self):
        return urlsplit(self.path).path.split("/", 2)[2] if self.path.count("/") >= 2 else ""

    def _reply(self, status, body=b"", headers=None):
        headers = {"Content-Length": str(len(body)), **(headers or {})}
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _authorized(self):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("AWS4-HMAC-SHA256 Credential=AKID/") or "Signature=" not in auth:
            self._reply(403, b"<Error><Code>AccessDenied</Code></Error>")
            return False
        if self.command in self.fail:
            self._reply(500, b"<Error><Code>InternalError</Code></Error>")
            return False
        return True

    def do_PUT(self):
        # Drain uploads before replying so the client sees the injected HTTP failure.
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if not self._authorized():
            return
        assert hashlib.sha256(body).hexdigest() == self.headers["x-amz-content-sha256"]
        self.objects[self._key()] = body
        self.log.append(("PUT", self._key()))
        self._reply(200)

    def do_HEAD(self):
        if not self._authorized():
            return
        key = self._key()
        if key not in self.objects:
            return self._reply(404)
        self._reply(200, headers={"Content-Length": str(len(self.objects[key]))})

    def do_GET(self):
        if not self._authorized():
            return
        query = parse_qs(urlsplit(self.path).query)
        if "list-type" in query:
            prefix = query.get("prefix", [""])[0]
            keys = sorted(k for k in self.objects if k.startswith(prefix))
            start = int(query.get("continuation-token", ["0"])[0])
            page, more = keys[start:start + 5], start + 5 < len(keys)
            body = ('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                    + "".join(f"<Contents><Key>{k}</Key></Contents>" for k in page)
                    + f"<IsTruncated>{'true' if more else 'false'}</IsTruncated>"
                    + (f"<NextContinuationToken>{start + 5}</NextContinuationToken>" if more else "")
                    + "</ListBucketResult>").encode()
            return self._reply(200, body)
        key = self._key()
        if key not in self.objects:
            return self._reply(404, b"<Error><Code>NoSuchKey</Code></Error>")
        self._reply(200, self.objects[key])

    def do_DELETE(self):
        if not self._authorized():
            return
        self.objects.pop(self._key(), None)
        self.log.append(("DELETE", self._key()))
        self._reply(204)


@pytest.fixture()
def s3():
    FakeS3.objects, FakeS3.log, FakeS3.fail = {}, [], set()
    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeS3)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


@pytest.fixture()
def host(tmp_path, s3, monkeypatch):
    """A deploy checkout with .secrets, a fake age (marks, doesn't encrypt) and storage env."""
    deploy = tmp_path / "deploy"
    (deploy / ".secrets").mkdir(parents=True)
    for name, value in {"jwt_secret": "jwt", "key_encryption_key": "THE-KEK", "vapid_private_key": "vapid"}.items():
        (deploy / ".secrets" / name).write_text(value)
    (deploy / ".env").write_text("APP_ENV=staging\nCOMMIT_SHA=" + "a" * 40 + "\n")
    bindir = tmp_path / "bin"
    bindir.mkdir()
    (bindir / "age").write_text(f"#!{sys.executable}\nimport sys\n"
                                "assert sys.argv[1:3] == ['-r', '" + RECIPIENT + "']\n"
                                "sys.stdout.buffer.write(b'FAKEAGE' + sys.stdin.buffer.read())\n")
    (bindir / "age").chmod(0o755)
    monkeypatch.setenv("PATH", f"{bindir}:{os.environ['PATH']}")
    env = {"BACKUP_S3_ENDPOINT": s3, "BACKUP_BUCKET": "bkt", "BACKUP_ACCESS_KEY_ID": "AKID",
           "BACKUP_SECRET_ACCESS_KEY": "TOP-SECRET-VALUE", "BACKUP_AGE_RECIPIENT": RECIPIENT}
    return deploy, env, tmp_path / "state" / "status.json"


def dump_cmd(payload='b"PGDMP" + b"x" * 300_000', code=0):
    return [sys.executable, "-c", f"import sys; sys.stdout.buffer.write({payload}); sys.exit({code})"]


def test_signature_matches_aws_published_example():
    headers = backup.sign_headers(
        "GET", "https://examplebucket.s3.amazonaws.com/test.txt",
        access_key="AKIAIOSFODNN7EXAMPLE", secret_key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        payload_hash=hashlib.sha256(b"").hexdigest(), now=datetime(2013, 5, 24), region="us-east-1",
        extra={"Range": "bytes=0-9"})
    assert headers["authorization"].endswith("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41")


def test_run_uploads_encrypted_dump_and_secrets_with_kek_manifest_last(host):
    deploy, env, status_path = host
    assert backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=dump_cmd()) == 0
    prefix = "staging/20261107T032000Z"
    puts = [key for method, key in FakeS3.log if method == "PUT"]
    assert puts == [f"{prefix}/database.dump.age", f"{prefix}/secrets.tar.age", f"{prefix}/manifest.json"]
    assert FakeS3.objects[f"{prefix}/database.dump.age"] == b"FAKEAGE" + b"PGDMP" + b"x" * 300_000
    secrets = FakeS3.objects[f"{prefix}/secrets.tar.age"]
    assert secrets.startswith(b"FAKEAGE")
    with tarfile.open(fileobj=io.BytesIO(secrets[7:])) as tar:
        assert sorted(tar.getnames()) == ["jwt_secret", "key_encryption_key", "vapid_private_key"]
        assert tar.extractfile("key_encryption_key").read() == b"THE-KEK"
    manifest = json.loads(FakeS3.objects[f"{prefix}/manifest.json"])
    assert manifest["kek_included"] is True and manifest["commit"] == "a" * 40
    assert "key_encryption_key" in manifest["secret_files"]
    assert manifest["database_encrypted_sha256"] == hashlib.sha256(FakeS3.objects[f"{prefix}/database.dump.age"]).hexdigest()
    assert b"THE-KEK" not in FakeS3.objects[f"{prefix}/manifest.json"]
    assert b"THE-KEK" not in status_path.read_bytes()
    status = json.loads(status_path.read_text())
    assert status["last_result"] == "success" and status["last_success_utc"] == NOW.isoformat()
    assert status["last_success_ledger_anchored"] is False
    assert oct(status_path.stat().st_mode & 0o777) == "0o644"
    assert "TOP-SECRET-VALUE" not in status_path.read_text() and "AKID" not in status_path.read_text()


def test_last_success_ledger_anchor_is_reported_only_after_verified_anchor(host, monkeypatch):
    from types import SimpleNamespace
    from services.backup_protocol import safe_status
    deploy, env, status_path = host
    env.update(BACKUP_R2_ACCOUNT_ID="a" * 32, RECOVERY_LEDGER_EPOCH="b" * 32)
    seen = []
    fail = False

    def anchor(run, destination, manifest):
        # The ledger's own tests verify lock and read-back behavior. This
        # checks that the upload path binds its result to the exact manifest.
        assert f"staging/{run}/manifest.json" not in FakeS3.objects
        seen.append((run, destination, manifest))
        if fail:
            raise backup.BackupError("fixture ledger refused")

    ledger = SimpleNamespace(anchor=anchor)
    monkeypatch.setitem(sys.modules, "recovery_ledger", SimpleNamespace(
        Ledger=SimpleNamespace(configured=lambda environment, config: ledger)))
    actual_run = backup.subprocess.run

    def command(args, *pos, **kwargs):
        if args[0] == "docker":
            return SimpleNamespace(returncode=0, stdout=env["RECOVERY_LEDGER_EPOCH"].encode())
        return actual_run(args, *pos, **kwargs)

    monkeypatch.setattr(backup.subprocess, "run", command)
    backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=dump_cmd())
    observed = safe_status(json.loads(status_path.read_text()), "staging")
    stamp = NOW.strftime(backup.STAMP_FORMAT)
    assert observed["last_success_run"] == stamp
    assert observed["last_success_ledger_anchored"] is True
    assert seen == [(stamp, observed["backup_destination_id"],
                     FakeS3.objects[f"staging/{stamp}/manifest.json"])]

    fail = True
    later = NOW + timedelta(days=1)
    with pytest.raises(backup.BackupError, match="fixture ledger refused"):
        backup.run("staging", deploy, status_path, env=env, now=later, cmd=dump_cmd())
    observed = safe_status(json.loads(status_path.read_text()), "staging")
    assert observed["last_result"] == "failed"
    assert observed["last_success_run"] == stamp
    assert observed["last_success_ledger_anchored"] is True
    assert f"staging/{later.strftime(backup.STAMP_FORMAT)}/manifest.json" not in FakeS3.objects

    env.pop("RECOVERY_LEDGER_EPOCH")
    backup.run("staging", deploy, status_path, env=env,
               now=later + timedelta(days=1), cmd=dump_cmd())
    observed = safe_status(json.loads(status_path.read_text()), "staging")
    assert observed["last_success_ledger_anchored"] is False


@pytest.mark.parametrize(("environment", "frozen_epoch", "anchored", "probe"), [
    ("staging", "b" * 32, True, False),
    ("staging", "c" * 32, False, False),
    ("production", "b" * 32, False, True),
])
def test_frozen_epoch_only_anchors_exact_staging_source(host, monkeypatch, environment, frozen_epoch, anchored, probe):
    from types import SimpleNamespace

    deploy, env, status_path = host
    env.update(BACKUP_R2_ACCOUNT_ID="a" * 32, RECOVERY_LEDGER_EPOCH="b" * 32)
    anchors, docker = [], []
    ledger = SimpleNamespace(anchor=lambda *values: anchors.append(values))
    monkeypatch.setitem(sys.modules, "recovery_ledger", SimpleNamespace(
        Ledger=SimpleNamespace(configured=lambda kind, config: ledger)))
    actual_run = backup.subprocess.run

    def command(args, *pos, **kwargs):
        if args[0] == "docker":
            docker.append(args)
            return SimpleNamespace(returncode=1, stdout=b"")
        return actual_run(args, *pos, **kwargs)

    monkeypatch.setattr(backup.subprocess, "run", command)
    backup.run(environment, deploy, status_path, env=env, now=NOW, cmd=dump_cmd(), frozen_staging_epoch=frozen_epoch)
    assert bool(anchors) is anchored
    assert bool(docker) is probe
    assert json.loads(status_path.read_text())["last_success_ledger_anchored"] is anchored


@pytest.mark.parametrize(("environment", "frozen_epoch", "hold_kind", "error"), [
    ("production", "b" * 32, "private", None),
    ("production", "c" * 32, "private", "exact ledger epoch"),
    ("staging", "b" * 32, "private", "exact ledger epoch"),
    ("production", "b" * 32, "missing", "requires the source hold"),
    ("production", "b" * 32, "symlink", "private source hold file"),
    ("production", "b" * 32, "public", "private source hold file"),
])
def test_frozen_production_backup_requires_hold_and_anchoring(
    host, monkeypatch, environment, frozen_epoch, hold_kind, error,
):
    from types import SimpleNamespace

    deploy, env, status_path = host
    env.update(BACKUP_R2_ACCOUNT_ID="a" * 32, RECOVERY_LEDGER_EPOCH="b" * 32)
    hold = deploy / "source-hold"
    monkeypatch.setattr(backup, "PRODUCTION_SOURCE_HOLD", hold)
    if hold_kind == "symlink":
        target = deploy / "other"
        target.touch(mode=0o600)
        hold.symlink_to(target)
    elif hold_kind != "missing":
        hold.touch(mode=0o600)
        if hold_kind == "public":
            hold.chmod(0o644)

    anchors = []
    ledger = SimpleNamespace(anchor=lambda *values: anchors.append(values))
    monkeypatch.setitem(sys.modules, "recovery_ledger", SimpleNamespace(
        Ledger=SimpleNamespace(configured=lambda kind, config: ledger)))
    actual_run = backup.subprocess.run

    def command(args, *pos, **kwargs):
        assert args[0] != "docker", "The source app is stopped."
        return actual_run(args, *pos, **kwargs)

    monkeypatch.setattr(backup.subprocess, "run", command)
    args = dict(env=env, now=NOW, cmd=dump_cmd(), frozen_production_epoch=frozen_epoch)
    if error:
        with pytest.raises(backup.BackupError, match=error):
            backup.run(environment, deploy, status_path, **args)
        assert json.loads(status_path.read_text())["last_result"] == "failed"
        assert not anchors and not FakeS3.objects
        return

    assert backup.run(environment, deploy, status_path, **args) == 0
    status = json.loads(status_path.read_text())
    stamp = NOW.strftime(backup.STAMP_FORMAT)
    assert status["last_success_ledger_anchored"] is True
    assert anchors == [(stamp, status["backup_destination_id"],
                        FakeS3.objects[f"production/{stamp}/manifest.json"])]


@pytest.mark.parametrize("kind", ["missing", "blank", "symlink"])
def test_incomplete_kek_never_publishes_manifest(host, kind, tmp_path):
    deploy, env, status_path = host
    path = deploy / ".secrets" / "key_encryption_key"
    path.unlink()
    if kind == "blank":
        path.write_text("  ")
    elif kind == "symlink":
        target = tmp_path / "untrusted-key"
        target.write_text("fictional-key")
        path.symlink_to(target)
    with pytest.raises(backup.BackupError, match="database encryption key"):
        backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=dump_cmd())
    assert FakeS3.objects == {}
    assert json.loads(status_path.read_text())["last_result"] == "failed"


@pytest.mark.parametrize("cmd, message", [
    (dump_cmd(code=3), "pg_dump exited 3"),
    (dump_cmd(payload='b"not a dump"'), "not a custom-format archive"),
])
def test_bad_dump_uploads_nothing_and_reports_failure(host, cmd, message):
    deploy, env, status_path = host
    backup.write_status(status_path, environment="staging", last_success_utc="2026-11-06T03:20:00+00:00")
    with pytest.raises(backup.BackupError, match=message):
        backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=cmd)
    assert FakeS3.objects == {}
    status = json.loads(status_path.read_text())
    assert status["last_result"] == "failed" and status["last_success_utc"] == "2026-11-06T03:20:00+00:00"


def test_storage_failure_leaves_no_complete_run(host):
    deploy, env, status_path = host
    FakeS3.fail = {"HEAD"}
    with pytest.raises(backup.BackupError, match="HEAD failed: HTTP 500"):
        backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=dump_cmd())
    assert not any(k.endswith("manifest.json") for k in FakeS3.objects)
    assert json.loads(status_path.read_text())["last_result"] == "failed"


@pytest.mark.parametrize("failure, payload", [
    ("early", 'b"PGDMP" + b"x" * 200_000_000'),
    ("early", 'b"PGDMP"'),
    ("after_input", 'b"PGDMP" + b"x" * 300_000'),
    ("missing_dump", None),
])
def test_dump_failure_reaps_children_records_failure_and_keeps_age_stderr(host, failure, payload):
    deploy, env, status_path = host
    age = Path(shutil.which("age"))
    age.write_text(f"#!{sys.executable}\nimport sys\n"
                   + ("sys.stdin.buffer.read()\n" if failure == "after_input" else "")
                   + "sys.stderr.write('age: test encryption failure\\n')\nsys.exit(1)\n")
    cmd = [str(deploy / "missing-pg-dump")] if failure == "missing_dump" else dump_cmd(payload)
    script = textwrap.dedent('''
        import json, sys
        from pathlib import Path
        sys.path.insert(0, sys.argv[1])
        import backup_database as backup
        processes = []
        original = backup.subprocess.Popen
        def track(*args, **kwargs):
            process = original(*args, **kwargs)
            processes.append(process)
            return process
        backup.subprocess.Popen = track
        try:
            backup.run("staging", Path(sys.argv[2]), Path(sys.argv[3]),
                       env=json.loads(sys.argv[4]), cmd=json.loads(sys.argv[5]))
        except (backup.BackupError, OSError):
            pass
        else:
            raise AssertionError("backup unexpectedly succeeded")
        assert processes and all(p.returncode is not None for p in processes), "unreaped child"
        print("children reaped")
    ''')
    process = subprocess.Popen([sys.executable, "-c", script, str(REPO / "ops"), str(deploy),
                                str(status_path), json.dumps(env), json.dumps(cmd)],
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        stdout, stderr = process.communicate(timeout=10)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        pytest.fail("backup hung after encryption/dump failure")
    assert process.returncode == 0, stderr.decode()
    assert b"children reaped" in stdout
    if failure != "missing_dump":
        assert b"age: test encryption failure" in stderr
    status = json.loads(status_path.read_text())
    assert status["last_result"] == "failed"
    assert "TOP-SECRET-VALUE" not in status_path.read_text()
    assert FakeS3.objects == {}


def test_secrets_encryption_failure_keeps_stderr(host, capfd):
    deploy, env, _ = host
    Path(shutil.which("age")).write_text(f"#!{sys.executable}\nimport sys\n"
                                        "sys.stderr.write('age: test secrets failure\\n')\nsys.exit(1)\n")
    with pytest.raises(backup.BackupError, match="age exited 1"):
        backup.encrypted_secrets(deploy / ".secrets", env["BACKUP_AGE_RECIPIENT"])
    assert "age: test secrets failure" in capfd.readouterr().err


@pytest.mark.parametrize("method", ["GET", "DELETE"])
def test_prune_failure_preserves_complete_backup_and_success(host, method, capsys):
    deploy, env, status_path = host
    stale = "staging/20260101T000000Z/database.dump.age"
    FakeS3.objects[stale] = b"partial"
    FakeS3.fail = {method}
    assert backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=dump_cmd()) == 0
    prefix = "staging/20261107T032000Z"
    assert all(f"{prefix}/{name}" in FakeS3.objects
               for name in ("database.dump.age", "secrets.tar.age", "manifest.json"))
    status = json.loads(status_path.read_text())
    assert status["last_result"] == "success" and status["last_success_utc"] == NOW.isoformat()
    assert status["pruned_runs"] is None
    assert status["prune_error"] == f"{method} failed: HTTP 500 InternalError"
    assert "retention cleanup failed" in capsys.readouterr().err
    assert "TOP-SECRET-VALUE" not in status_path.read_text()
    assert collector.backup_state("staging", status_path, NOW) == "backup_succeeded"
    FakeS3.fail = set()
    assert backup.run("staging", deploy, status_path, env=env, now=NOW + timedelta(days=1), cmd=dump_cmd()) == 0
    status = json.loads(status_path.read_text())
    assert status["prune_error"] is None and status["pruned_runs"] == 1


def test_unconfigured_reports_without_network(host):
    deploy, _, status_path = host
    assert backup.run("staging", deploy, status_path, env={}, now=NOW, cmd=dump_cmd()) == 0
    assert FakeS3.log == []
    status = json.loads(status_path.read_text())
    assert status["configured"] is False and status["last_result"] == "unconfigured"


def test_failed_attempt_preserves_success_metrics_and_outstanding_retention_warning(host):
    deploy, env, status_path = host
    FakeS3.fail = {"GET"}
    assert backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=dump_cmd()) == 0
    first = json.loads(status_path.read_text())
    FakeS3.fail = {"HEAD"}
    with pytest.raises(backup.BackupError):
        backup.run("staging", deploy, status_path, env=env, now=NOW + timedelta(days=1), cmd=dump_cmd())
    failed = json.loads(status_path.read_text())
    assert failed["last_result"] == "failed"
    for field in ("database_encrypted_bytes", "last_success_run", "last_success_utc", "last_success_duration_seconds", "prune_error"):
        assert failed[field] == first[field]


def test_invalid_recipient_is_a_failure_not_unconfigured(host):
    deploy, env, status_path = host
    with pytest.raises(backup.BackupError, match="age public key"):
        backup.run("staging", deploy, status_path, env={**env, "BACKUP_AGE_RECIPIENT": "ssh-ed25519 AAAA"}, now=NOW)
    assert json.loads(status_path.read_text())["last_result"] == "failed"


def test_r2_endpoint_from_account_id():
    cfg = backup.config({"BACKUP_R2_ACCOUNT_ID": "abc123", "BACKUP_BUCKET": "b", "BACKUP_ACCESS_KEY_ID": "k",
                         "BACKUP_SECRET_ACCESS_KEY": "s", "BACKUP_AGE_RECIPIENT": RECIPIENT})
    assert cfg["endpoint"] == "https://abc123.r2.cloudflarestorage.com" and cfg["retention_days"] == 30


def test_admin_settings_enable_host_backup_without_redeploy_and_status_returns_to_admin(host, tmp_path, monkeypatch, client):
    from services import backup_admin
    from tests.test_backup_admin import SETTINGS
    deploy, env, status_path = host
    controls = tmp_path / "controls"
    controls.mkdir()
    snapshot = tmp_path / "host.json"
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")
    monkeypatch.setenv("BACKUP_SETTINGS_DIR", str(controls))
    monkeypatch.setenv("DIAGNOSTICS_HOST_FILE", str(snapshot))
    assert client.post("/api/auth/test-login", json={"email": "admin@example.com"}).status_code == 200
    credentials = {key: env[key] for key in ("BACKUP_ACCESS_KEY_ID", "BACKUP_SECRET_ACCESS_KEY")}
    # Installed but not set up: no dump, no network, successful no-op.
    assert backup.run("staging", deploy, status_path, env=credentials, cmd=["missing-dump"],
                      settings_path=controls / "settings.json") == 0
    assert json.loads(status_path.read_text())["last_result"] == "unconfigured"
    assert client.put("/api/admin/backups/settings", json=SETTINGS).status_code == 200
    store_class = backup.Store
    def local_store(endpoint, bucket, access_key, secret_key):
        assert endpoint == "https://" + "a" * 32 + ".r2.cloudflarestorage.com"
        assert bucket == SETTINGS["bucket"]
        return store_class(env["BACKUP_S3_ENDPOINT"], bucket, access_key, secret_key)
    monkeypatch.setattr(backup, "Store", local_store)
    assert backup.run("staging", deploy, status_path, env=credentials, cmd=dump_cmd(),
                      settings_path=controls / "settings.json") == 0
    monkeypatch.setattr(collector, "command", lambda args: None)
    collector.collect("staging", snapshot, status_path)
    response = client.get("/api/admin/backups")
    assert response.status_code == 200
    data = response.json()
    assert data["state"] == "succeeded"
    assert data["backup"]["credentials_configured"] is True
    assert data["backup"]["database_encrypted_bytes"] > 0
    assert data["backup"]["last_success_duration_seconds"] >= 0
    assert data["backup"]["last_success_run"]
    assert "TOP-SECRET-VALUE" not in response.text
    assert "TOP-SECRET-VALUE" not in (controls / "settings.json").read_text()
    assert backup_admin.status()["revision"] == data["revision"]
    # Disable wins over credentials and old deployment defaults, immediately on the next firing.
    assert client.put("/api/admin/backups/settings", json={**SETTINGS, "enabled": False,
                                                          "expected_revision": data["revision"]}).status_code == 200
    uploaded = list(FakeS3.log)
    assert backup.run("staging", deploy, status_path, env=env, cmd=["missing-dump"],
                      settings_path=controls / "settings.json") == 0
    assert FakeS3.log == uploaded
    assert json.loads(status_path.read_text())["last_result"] == "disabled"


@pytest.mark.parametrize("fault", ["wrong_environment", "secret_field", "invalid_json", "symlink"])
def test_invalid_admin_handoff_fails_closed_before_dump(host, tmp_path, fault):
    from services.backup_protocol import EMPTY_SETTINGS
    deploy, env, status_path = host
    path = tmp_path / "settings.json"
    document = {"version": 1, "environment": "staging", **EMPTY_SETTINGS}
    if fault == "wrong_environment":
        document["environment"] = "production"
    if fault == "secret_field":
        document["secret_access_key"] = "SHOULD-NOT-BE-READ"
    if fault == "symlink":
        path.symlink_to(tmp_path / "unknown-secret")
    else:
        path.write_text("not-json" if fault == "invalid_json" else json.dumps(document))
    with pytest.raises((ValueError, OSError)):
        backup.run("staging", deploy, status_path, env=env, cmd=["missing-dump"], settings_path=path)
    assert FakeS3.log == []
    assert json.loads(status_path.read_text())["last_result"] == "failed"
    assert "SHOULD-NOT-BE-READ" not in status_path.read_text()


def test_prune_keeps_newest_seven_and_retention_and_drops_stale_partials(s3):
    store = backup.Store(s3, "bkt", "AKID", "SECRET")
    def run_keys(days_ago, complete=True, environment="staging"):
        stamp = (NOW - timedelta(days=days_ago)).strftime(backup.STAMP_FORMAT)
        names = ["database.dump.age", "secrets.tar.age"] + (["manifest.json"] if complete else [])
        for name in names:
            FakeS3.objects[f"{environment}/{stamp}/{name}"] = b"x"
        return stamp
    recent = [run_keys(d) for d in range(0, 20)]           # 20 nightly runs
    ancient = [run_keys(d) for d in (40, 41)]                # past 30 days
    fresh_partial = run_keys(1.5, complete=False)
    run_keys(3.5, complete=False)  # stale partial: removed
    other_env = run_keys(90, environment="production")
    assert backup.prune(store, "staging", NOW, 30) == (3, (NOW - timedelta(days=19)).isoformat())
    stamps = {k.split("/")[1] for k in FakeS3.objects if k.startswith("staging/")}
    assert stamps == set(recent) | {fresh_partial}
    assert other_env in {k.split("/")[1] for k in FakeS3.objects}
    deletes = [k for m, k in FakeS3.log if m == "DELETE" and ancient[0] in k]
    assert deletes[0].endswith("manifest.json")
    # Fewer than seven complete runs: nothing is deleted however old, so a stopped timer can't empty the bucket.
    FakeS3.objects.clear()
    old = [run_keys(d) for d in (100, 200, 300)]
    assert backup.prune(store, "staging", NOW, 30) == (0, None)
    assert {k.split("/")[1] for k in FakeS3.objects} == set(old)


@pytest.mark.parametrize("fault", [
    "missing secrets", "bad dump", "bad secrets", "broken JSON", "missing hash",
    "wrong environment", "wrong run", "unknown format", "boolean format", "interrupted", "publish failure",
])
def test_fetch_failure_leaves_no_partial_restore_and_can_retry(host, tmp_path, monkeypatch, fault, capsys):
    deploy, env, status = host
    assert backup.run("staging", deploy, status, env=env, now=NOW, cmd=dump_cmd()) == 0
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    prefix = "staging/20261107T032000Z/"
    objects = FakeS3.objects
    original = objects.copy()
    dest = tmp_path / "scratch" / "restore"
    args = ["fetch", "--environment", "staging", "--dest", str(dest)]
    with monkeypatch.context() as patch:
        if fault == "missing secrets":
            del objects[prefix + "secrets.tar.age"]
        elif fault == "bad dump":
            objects[prefix + "database.dump.age"] = b"damaged"
        elif fault == "bad secrets":
            objects[prefix + "secrets.tar.age"] = b"damaged"
        elif fault == "broken JSON":
            objects[prefix + "manifest.json"] = b"{"
        elif fault == "interrupted":
            download = backup.Store.download

            def interrupt(store, key, path):
                if key.endswith("secrets.tar.age"):
                    path.write_bytes(b"partial")
                    raise ConnectionResetError()
                download(store, key, path)

            patch.setattr(backup.Store, "download", interrupt)
        elif fault == "publish failure":
            def refuse(source, target):
                raise PermissionError()

            patch.setattr(Path, "rename", refuse)
        else:
            manifest = json.loads(objects[prefix + "manifest.json"])
            if fault == "missing hash":
                del manifest["secrets_encrypted_sha256"]
            elif fault == "wrong environment":
                manifest["environment"] = "production"
            elif fault == "wrong run":
                manifest["created_at_utc"] = (NOW - timedelta(days=1)).isoformat()
            else:
                manifest["format"] = True if fault == "boolean format" else 2
            objects[prefix + "manifest.json"] = json.dumps(manifest).encode()
        assert backup.main(args) == 1
        assert not dest.exists()
        assert not list(dest.parent.glob("*"))
        output = capsys.readouterr()
        assert "Backup error" in output.err and "Fetched" not in output.out
    objects.update(original)
    assert backup.main(args) == 0
    assert {prefix + p.name: p.read_bytes() for p in dest.iterdir()} == original
    assert dest.stat().st_mode & 0o077 == 0


@pytest.mark.parametrize("kind", ["symlink", "file", "populated"])
def test_fetch_refuses_occupied_destinations_before_download(tmp_path, kind):
    dest = tmp_path / "restore"
    if kind == "symlink":
        dest.symlink_to(tmp_path / "missing")
    elif kind == "file":
        dest.write_bytes(b"keep")
    else:
        dest.mkdir()
        (dest / "important").write_bytes(b"keep")
    with pytest.raises(backup.BackupError, match="new or empty"):
        backup.fetch(None, "staging", NOW.strftime(backup.STAMP_FORMAT), dest)
    if kind == "symlink":
        assert dest.is_symlink() and not dest.exists()
    else:
        assert (dest if kind == "file" else dest / "important").read_bytes() == b"keep"


def test_fetch_preserves_previous_restore_and_uses_fresh_default(host, tmp_path, monkeypatch):
    deploy, env, status = host
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.chdir(tmp_path)
    args = ["fetch", "--environment", "staging"]
    dest = tmp_path / "restore"
    dest.mkdir()
    assert backup.run("staging", deploy, status, env=env, now=NOW, cmd=dump_cmd()) == 0
    assert backup.main(args) == 0
    saved = {p.name: p.read_bytes() for p in dest.iterdir()}
    assert len(saved) == 3
    assert backup.run("staging", deploy, status, env=env, now=NOW + timedelta(days=1), cmd=dump_cmd()) == 0
    assert backup.main(args) == 1
    assert {p.name: p.read_bytes() for p in dest.iterdir()} == saved
    assert backup.main(args + ["--dest", "new"]) == 0
    assert (tmp_path / "new/manifest.json").read_bytes() != saved["manifest.json"]


def test_fetch_lists_downloads_latest_and_verifies(host, tmp_path, monkeypatch):
    deploy, env, status_path = host
    backup.run("staging", deploy, status_path, env=env, now=NOW - timedelta(days=1), cmd=dump_cmd())
    backup.run("staging", deploy, status_path, env=env, now=NOW, cmd=dump_cmd())
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    monkeypatch.delenv("BACKUP_AGE_RECIPIENT")
    dest = tmp_path / "restore"
    assert backup.main(["fetch", "--environment", "staging", "--dest", str(dest)]) == 0
    assert json.loads((dest / "manifest.json").read_text())["created_at_utc"] == NOW.isoformat()
    saved = {p.name: p.read_bytes() for p in dest.iterdir()}
    FakeS3.objects["staging/20261107T032000Z/database.dump.age"] = b"tampered"
    assert backup.main(["fetch", "--environment", "staging", "--dest", str(dest)]) == 1
    assert {p.name: p.read_bytes() for p in dest.iterdir()} == saved


@pytest.mark.skipif(not shutil.which("age") or not shutil.which("age-keygen"), reason="age not installed")
def test_real_age_round_trip(tmp_path, s3):
    key = tmp_path / "key.txt"
    out = subprocess.run(["age-keygen", "-o", str(key)], capture_output=True, text=True, check=True)
    recipient = out.stderr.strip().split()[-1]
    deploy = tmp_path / "deploy"
    (deploy / ".secrets").mkdir(parents=True)
    (deploy / ".secrets" / "jwt_secret").write_text("jwt")
    (deploy / ".secrets" / "key_encryption_key").write_text("synthetic-recovery-kek")
    expression = 'b"PGDMP" + b"secret-figure-12345" * 1000'
    payload = eval(expression)
    env = {"BACKUP_S3_ENDPOINT": s3, "BACKUP_BUCKET": "bkt", "BACKUP_ACCESS_KEY_ID": "AKID",
           "BACKUP_SECRET_ACCESS_KEY": "s", "BACKUP_AGE_RECIPIENT": recipient}
    backup.run("production", deploy, tmp_path / "status.json", env=env, now=NOW, cmd=dump_cmd(expression))
    blob = FakeS3.objects["production/20261107T032000Z/database.dump.age"]
    assert b"secret-figure" not in blob
    plain = subprocess.run(["age", "-d", "-i", str(key)], input=blob, capture_output=True, check=True).stdout
    assert plain == payload
    encrypted_secrets = FakeS3.objects["production/20261107T032000Z/secrets.tar.age"]
    assert b"synthetic-recovery-kek" not in encrypted_secrets
    recovered = subprocess.run(["age", "-d", "-i", str(key)], input=encrypted_secrets,
                               capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(recovered)) as archive:
        assert archive.extractfile("key_encryption_key").read() == b"synthetic-recovery-kek"


# ── Collector integration ───────────────────────────────────────────────────

collector = load("collect_diagnostics")


@pytest.mark.parametrize("status, expected", [
    (None, "backup_unavailable"),
    ({"environment": "production", "last_result": "success", "last_success_utc": NOW.isoformat()}, "backup_unavailable"),
    ({"environment": "staging", "configured": False, "last_result": "unconfigured"}, "backup_unconfigured"),
    ({"environment": "staging", "last_result": "failed", "last_success_utc": NOW.isoformat()}, "backup_failed"),
    ({"environment": "staging", "last_result": "success", "last_success_utc": (NOW - timedelta(hours=27)).isoformat()}, "backup_overdue"),
    ({"environment": "staging", "last_result": "success", "last_success_utc": (NOW - timedelta(hours=20)).isoformat()}, "backup_succeeded"),
])
def test_collector_backup_state(tmp_path, status, expected):
    path = tmp_path / "status.json"
    if status is not None:
        path.write_text(json.dumps(status))
    assert collector.backup_state("staging", path, NOW) == expected


def test_collector_reports_backup_recovery_and_app_accepts_states(tmp_path, monkeypatch):
    import services.diagnostics as diag
    monkeypatch.setattr(collector, "command", lambda args: None)
    status, output = tmp_path / "status.json", tmp_path / "host.json"
    status.write_text(json.dumps({"environment": "staging", "last_result": "failed"}))
    collector.collect("staging", output, status)
    status.write_text(json.dumps({"environment": "staging", "last_result": "success",
                                  "last_success_utc": datetime.now(timezone.utc).isoformat()}))
    collector.collect("staging", output, status)
    data = json.loads(output.read_text())
    assert data["states"]["backup"] == "backup_succeeded"
    assert {"backup_failed", "backup_recovered"} <= {e["event_code"] for e in data["events"]}
    assert set(collector._CODES) == set(diag.CODES) - {c for c in diag.CODES if c.split("_")[0] in
                                                        ("maintenance", "notifications", "admin", "runner")}
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("DIAGNOSTICS_HOST_FILE", str(output))
    snapshot = diag.host_snapshot()
    assert snapshot["state"] == "available" and snapshot["current_states"]["backup"] == "backup_succeeded"


# ── Installer and deploy guard ──────────────────────────────────────────────

@pytest.fixture()
def fake_host(tmp_path):
    root, commands, log = tmp_path / "host", tmp_path / "bin", tmp_path / "commands.log"
    commands.mkdir()
    fake = f'''#!{sys.executable}
import os, sys, shutil
from pathlib import Path
name, args = Path(sys.argv[0]).name, sys.argv[1:]
with open(os.environ['COMMAND_LOG'], 'a') as stream:
    stream.write(name + ' ' + ' '.join(args) + '\\n')
if os.environ.get('FAIL_COMMAND') == name:
    sys.exit(1)
root = Path(os.environ['HOST_ROOT'])
if name == 'install':
    mode = args[args.index('-m') + 1]
    if '-d' in args:
        for arg in args:
            if not arg.startswith('/'):
                continue
            (root / arg.lstrip('/')).mkdir(parents=True, exist_ok=True)
    else:
        target = root / args[-1].lstrip('/')
        target.parent.mkdir(parents=True, exist_ok=True)
        sources = args[args.index('-m') + 2:-1]
        if len(sources) == 1 and not target.is_dir():
            shutil.copyfile(sources[0], target)
            target.chmod(int(mode, 8))
        else:
            for source in sources:
                dest = target / Path(source).name
                shutil.copyfile(source, dest)
                dest.chmod(int(mode, 8))
if name == 'systemctl' and args[0] == 'start' and '--no-block' not in args:
    sys.exit(95)
'''
    for name in ("install", "systemctl", "apt-get", "age"):
        (commands / name).write_text(fake)
        (commands / name).chmod(0o755)
    checkout = tmp_path / "home" / "deployer" / "checkout"
    shutil.copytree(REPO / "ops", checkout / "ops")
    (checkout / "backend/services").mkdir(parents=True)
    for name in ("backup_protocol.py", "recovery_protocol.py", "tombstone_protocol.py"):
        shutil.copyfile(REPO / "backend/services" / name, checkout / "backend/services" / name)
    env = {**{k: v for k, v in os.environ.items() if not k.startswith(("BACKUP_", "RECOVERY_LEDGER_"))},
           "PATH": f"{commands}:{os.environ['PATH']}", "HOST_ROOT": str(root), "COMMAND_LOG": str(log)}
    return checkout, root, log, env


def test_installer_writes_private_config_and_hardened_unit(fake_host):
    checkout, root, log, env = fake_host
    env.update(BACKUP_R2_ACCOUNT_ID="acct", BACKUP_BUCKET="epic-stocks-backup-staging",
               BACKUP_ACCESS_KEY_ID="AKID", BACKUP_SECRET_ACCESS_KEY="s3cr3t", BACKUP_AGE_RECIPIENT=RECIPIENT)
    subprocess.run(["bash", "ops/install_backup.sh", "staging", str(checkout)], cwd=checkout, env=env, check=True)
    config = root / "etc/epic-stocks/backup.env"
    assert oct(config.stat().st_mode & 0o777) == "0o600"
    assert "BACKUP_SECRET_ACCESS_KEY=s3cr3t\n" in config.read_text()
    unit = (root / "etc/systemd/system/epic-stocks-backup.service").read_text()
    assert f"run --environment staging --deploy-path {checkout}" in unit
    assert "/usr/local/lib/epic-stocks/backup_database.py" in unit and "@" not in unit
    assert "s3cr3t" not in unit and "EnvironmentFile=-/etc/epic-stocks/backup.env" in unit
    assert "ProtectSystem=strict" in unit and "ProtectHome=read-only" in unit
    commands = log.read_text()
    assert "systemctl enable --now epic-stocks-backup.timer" in commands
    assert "systemctl enable --now epic-stocks-backup.path" in commands
    assert "systemctl start --no-block epic-stocks-backup.service" in commands


def test_installed_job_runs_unconfigured_without_checkout_or_app_credentials(fake_host, tmp_path):
    checkout, root, _, env = fake_host
    subprocess.run(["bash", "ops/install_backup.sh", "staging", str(checkout)], cwd=checkout, env=env, check=True)
    installed = root / "usr/local/lib/epic-stocks/backup_database.py"
    status = tmp_path / "installed-status.json"
    clean_env = {k: v for k, v in env.items() if not k.startswith("BACKUP_") and k != "PYTHONPATH"}
    result = subprocess.run([sys.executable, str(installed), "run", "--environment", "staging", "--deploy-path", str(checkout),
                             "--settings-file", str(tmp_path / "missing-settings.json"), "--status-file", str(status)],
                            cwd=root, env=clean_env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert json.loads(status.read_text())["last_result"] == "unconfigured"


@pytest.mark.parametrize("args, variable", [
    (["unexpected", "/opt/epic-stocks"], None),
    (["staging", "relative/path"], None),
    (["staging", "/opt/epic stocks"], None),
    (["staging", "/opt/epic-stocks"], "BACKUP_BUCKET"),
])
def test_installer_refuses_bad_input_before_host_changes(fake_host, args, variable):
    checkout, root, log, env = fake_host
    if variable:
        env[variable] = "bucket\nExecStart=/bin/evil"
    result = subprocess.run(["bash", "ops/install_backup.sh", *args], cwd=checkout, env=env, capture_output=True, text=True)
    assert result.returncode != 0
    assert not root.exists() and not log.exists()


@pytest.mark.parametrize("failed_command", ["install", "systemctl"])
def test_backup_failure_does_not_abort_deploy(fake_host, failed_command):
    checkout, root, log, env = fake_host
    (checkout / ".env").write_text("APP_ENV=staging\n")
    env["FAIL_COMMAND"] = failed_command
    env["RECOVERY_LEDGER_EPOCH"] = ""
    env["railway_standby"] = "false"
    workflow = (REPO / ".github/workflows/deploy.yml").read_text()
    start = workflow.index("            if ! RAILWAY_STAGING_VPS_STANDBY=")
    end = workflow.index("            fi\n", start) + len("            fi\n")
    guard = textwrap.dedent(workflow[start:end])
    guard = guard.replace("${{ vars.DEPLOY_PATH }}", str(checkout))
    for expression in ("vars.BACKUP_R2_ACCOUNT_ID", "vars.BACKUP_BUCKET", "secrets.BACKUP_ACCESS_KEY_ID",
                       "secrets.BACKUP_SECRET_ACCESS_KEY", "vars.BACKUP_AGE_RECIPIENT", "vars.BACKUP_RETENTION_DAYS",
                       "vars.RECOVERY_LEDGER_ACCOUNT_ID", "vars.RECOVERY_LEDGER_BUCKET",
                       "secrets.RECOVERY_LEDGER_ACCESS_KEY_ID", "secrets.RECOVERY_LEDGER_SECRET_ACCESS_KEY"):
        guard = guard.replace("${{ " + expression + " }}", "")
    assert "${{" not in guard
    result = subprocess.run(["bash", "-euc", guard + '\nprintf "app-deploy-continues"\n'],
                            cwd=checkout, env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert "::warning::Off-site backup setup failed" in result.stdout
    assert "app-deploy-continues" in result.stdout


@pytest.mark.parametrize("outage", ["list", "delete", "sparse"])
def test_marker_retention_follows_actual_archives_through_retry(host, tmp_path, monkeypatch, outage):
    from services import backup_admin, tombstone_protocol as protocol
    from services.tombstones import record_deletion

    deploy, env, status = host
    env["BACKUP_R2_ACCOUNT_ID"] = "a" * 32
    snapshot = tmp_path / "host.json"
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("BACKUP_SETTINGS_DIR", str(tmp_path))
    monkeypatch.setenv("DIAGNOSTICS_HOST_FILE", str(snapshot))
    monkeypatch.setattr(collector, "command", lambda args: None)
    now = datetime.now(timezone.utc).replace(microsecond=0)
    path = tmp_path / protocol.FILE_NAME
    old = [protocol.entry_for("google", f"deleted-{n}", now - timedelta(days=120),
                              now - timedelta(days=60)) for n in range(10)]
    backup_admin.write_json(path, {"version": 1, "entries": old})

    def archive(days):
        stamp = (now - timedelta(days=days)).strftime(backup.STAMP_FORMAT)
        key = f"staging/{stamp}/manifest.json"
        FakeS3.objects[key] = b"manifest"
        return key

    oldest = archive(90)
    if outage != "sparse":
        for day in range(1, 7):
            archive(day)
        FakeS3.fail = {"GET" if outage == "list" else "DELETE"}

    def upload(at):
        assert backup.run("staging", deploy, status, env=env, now=at, cmd=dump_cmd()) == 0
        collector.collect("staging", snapshot, status)
        assert backup_admin.status()["state"] == "succeeded"

    upload(now)
    assert oldest in FakeS3.objects
    record_deletion("google", "new", now)
    assert len(protocol.read_entries(path)) == 11
    FakeS3.fail = set()
    for day in range(1, 7):
        archive(day)
    upload(now + timedelta(seconds=1))
    assert oldest not in FakeS3.objects
    record_deletion("google", "newer", now)
    kept = protocol.read_entries(path)
    assert len(kept) == 7
    assert protocol.subject_hash("google", "new") in {e["subject_hash"] for e in kept}


@pytest.mark.parametrize("failure", ["PUT", "HEAD", "GET"])
def test_admin_tracks_host_retry_and_restore_across_destination_change(host, tmp_path, monkeypatch, client, failure):
    from tests.test_backup_admin import SETTINGS, admin_login

    deploy, env, status = host
    controls = tmp_path / "controls"
    controls.mkdir()
    snapshot = tmp_path / "host.json"
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")
    monkeypatch.setenv("BACKUP_SETTINGS_DIR", str(controls))
    monkeypatch.setenv("DIAGNOSTICS_HOST_FILE", str(snapshot))
    monkeypatch.setattr(collector, "command", lambda args: None)
    store = backup.Store
    stores = []

    def local_store(endpoint, bucket, key, secret):
        assert bucket == ("replacement-backups" if stores else SETTINGS["bucket"])
        stores.append(store(env["BACKUP_S3_ENDPOINT"], bucket, key, secret))
        return stores[-1]

    monkeypatch.setattr(backup, "Store", local_store)
    admin_login(client)
    url = "/api/admin/backups"
    start = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(minutes=3)

    def collect():
        collector.collect("staging", snapshot, status)
        response = client.get(url)
        assert response.status_code == 200
        for secret in (env["BACKUP_SECRET_ACCESS_KEY"], "THE-KEK"):
            assert secret not in snapshot.read_text() and secret not in response.text
        return response.json()

    def fire(minute):
        backup.run("staging", deploy, status, env=env, now=start + timedelta(minutes=minute),
                   cmd=dump_cmd(), settings_path=controls / "settings.json")

    def confirm(run_id):
        return client.post(url + "/restore-test", json={"run_id": run_id, "confirmed": True})

    assert client.put(url + "/settings", json=SETTINGS).status_code == 200
    fire(0)
    first = collect()
    old = start.strftime(backup.STAMP_FORMAT)
    assert first["state"] == "succeeded" and first["backup"]["last_success_run"] == old
    assert confirm(old).status_code == 200
    receipt = (controls / "restore-test.json").read_bytes()
    replacement = {**SETTINGS, "bucket": "replacement-backups", "expected_revision": first["revision"]}
    changed = client.put(url + "/settings", json=replacement).json()
    assert changed["state"] == "pending" and changed["restore_test"] is None
    assert confirm(old).status_code == 400
    assert client.post(url + "/run").json() == {"queued": True}
    assert set(json.loads((controls / "request.json").read_text())) == {"requested_at_utc"}

    FakeS3.fail = {failure}
    attempt = (start + timedelta(minutes=1)).strftime(backup.STAMP_FORMAT)
    if failure == "GET":  # Retention inventory failed after the manifest was published.
        fire(1)
        result = collect()
        assert result["state"] == "succeeded" and result["backup"]["prune_error"]
        assert result["backup"]["last_success_run"] == attempt
        assert f"staging/{attempt}/manifest.json" in FakeS3.objects
    else:
        with pytest.raises(backup.BackupError, match=f"{failure} failed: HTTP 500"):
            fire(1)
        result = collect()
        assert result["state"] == "failed" and result["backup"]["error"]
        assert result["backup"]["last_success_run"] == old
        assert f"staging/{attempt}/manifest.json" not in FakeS3.objects
        assert confirm(attempt).status_code == 400
    assert result["revision"] == changed["revision"] and result["restore_test"] is None
    assert confirm(old).status_code == 400
    assert (controls / "restore-test.json").read_bytes() == receipt

    FakeS3.fail.clear()
    fire(2)
    recovered = collect()
    latest = (start + timedelta(minutes=2)).strftime(backup.STAMP_FORMAT)
    assert recovered["state"] == "succeeded" and recovered["backup"]["last_success_run"] == latest
    assert recovered["backup"]["error"] is None and recovered["backup"]["prune_error"] is None
    assert recovered["restore_test"] is None
    # A failed listing never attests the attempted run. A later successful
    # listing can legitimately discover its already complete archive.
    assert confirm(attempt).status_code == (200 if failure == "GET" else 400)
    dest = tmp_path / "verified"
    backup.fetch(stores[-1], "staging", latest, dest)
    assert {p.name for p in dest.iterdir()} == {"manifest.json", "database.dump.age", "secrets.tar.age"}
    assert confirm(latest).status_code == 200
    assert collect()["restore_test"]["run_id"] == latest


def test_complete_runs_are_exact_and_require_all_three_objects(s3):
    store = backup.Store(s3, "bkt", "AKID", "SECRET")
    good = "20261107T032000Z"
    for environment, stamp, names in [
        ("staging", good, ("manifest.json", "database.dump.age", "secrets.tar.age")),
        ("staging", "20261108T032000Z", ("manifest.json", "database.dump.age")),
        ("production", "20261109T032000Z", ("manifest.json", "database.dump.age", "secrets.tar.age")),
        ("staging", "20261131T032000Z", ("manifest.json", "database.dump.age", "secrets.tar.age")),
        ("staging", "20261110T032000Z", ("manifest.json.extra", "database.dump.age", "secrets.tar.age")),
    ]:
        for name in names:
            FakeS3.objects[f"{environment}/{stamp}/{name}"] = b"fictional"
    assert backup.complete_runs(store, "staging") == [good]
    assert backup.complete_runs(store, "production") == ["20261109T032000Z"]


def test_railway_backups_cannot_enter_the_vps_catalogue_or_be_pruned_by_it(s3, tmp_path):
    store = backup.Store(s3, "bkt", "AKID", "SECRET")
    railway_runs = []
    for i in range(8):
        date = NOW - timedelta(days=i * 6)
        stamp = date.strftime(backup.STAMP_FORMAT)
        railway_runs.append(stamp)
        for source in ("staging", "staging/railway"):
            dump, keys = b"fictional encrypted dump", b"fictional encrypted keys"
            manifest = {"format": 1, "environment": "staging", "created_at_utc": date.isoformat(),
                        "database_encrypted_sha256": backup.hashlib.sha256(dump).hexdigest(),
                        "secrets_encrypted_sha256": backup.hashlib.sha256(keys).hexdigest()}
            if source == "staging/railway":
                manifest.update(source="railway", postgres_major=18)
            for name, value in (("database.dump.age", dump), ("secrets.tar.age", keys),
                                ("manifest.json", json.dumps(manifest).encode())):
                FakeS3.objects[f"{source}/{stamp}/{name}"] = value

    # A Railway-only snapshot never appears in the VPS defaults, even when newer.
    stamp = railway_runs[0]
    del FakeS3.objects[f"staging/{stamp}/manifest.json"]
    assert backup.complete_runs(store, "staging") == railway_runs[1:]
    assert backup.complete_runs(store, "staging", source="railway") == railway_runs
    with pytest.raises(backup.BackupError):
        backup.fetch(store, "staging", stamp, tmp_path / "vps")
    backup.fetch(store, "staging", stamp, tmp_path / "railway", source="railway")
    assert json.loads((tmp_path / "railway/manifest.json").read_bytes())["postgres_major"] == 18
    assert backup.complete_runs(store, "production", source="railway") == []

    backup.prune(store, "staging", NOW, 30)
    assert backup.complete_runs(store, "staging", source="railway") == railway_runs
    vps = backup.complete_runs(store, "staging")
    backup.prune(store, "staging", NOW, 30, source="railway")
    assert backup.complete_runs(store, "staging", source="railway") == railway_runs[:7]
    assert backup.complete_runs(store, "staging") == vps


def test_railway_fetch_rejects_inconsistent_manifest_source_and_major(s3, tmp_path):
    store = backup.Store(s3, "bkt", "AKID", "SECRET")
    stamp = NOW.strftime(backup.STAMP_FORMAT)
    manifest = {"format": 1, "environment": "staging", "created_at_utc": NOW.isoformat()}
    path = f"staging/railway/{stamp}/manifest.json"
    for additional in ({}, {"source": "vps", "postgres_major": 18}, {"source": "railway", "postgres_major": 16}):
        FakeS3.objects[path] = json.dumps({**manifest, **additional}).encode()
        with pytest.raises(backup.BackupError, match="selected environment, run or format"):
            backup.fetch(store, "staging", stamp, tmp_path / "out", source="railway")



def test_production_railway_fetch_requires_ledger_epoch_and_uses_only_its_prefix(s3, tmp_path):
    store = backup.Store(s3, "bkt", "AKID", "SECRET")
    stamp = NOW.strftime(backup.STAMP_FORMAT)
    prefix = f"production/railway/{stamp}"
    dump, keys = b"fictional encrypted dump", b"fictional encrypted keys"
    manifest = {
        "format": 1, "environment": "production", "source": "railway", "postgres_major": 18,
        "created_at_utc": NOW.isoformat(), "database_encrypted_sha256": backup.hashlib.sha256(dump).hexdigest(),
        "secrets_encrypted_sha256": backup.hashlib.sha256(keys).hexdigest(),
    }
    FakeS3.objects[f"{prefix}/database.dump.age"] = dump
    FakeS3.objects[f"{prefix}/secrets.tar.age"] = keys
    FakeS3.objects[f"{prefix}/manifest.json"] = json.dumps(manifest).encode()
    dest = tmp_path / "restore"
    with pytest.raises(backup.BackupError, match="selected environment, run or format"):
        backup.fetch(store, "production", stamp, dest, source="railway")
    assert not dest.exists()
    assert backup.complete_runs(store, "production") == []
    assert backup.complete_runs(store, "staging", source="railway") == []
    manifest["ledger_epoch"] = "e" * 32
    FakeS3.objects[f"{prefix}/manifest.json"] = json.dumps(manifest).encode()
    assert backup.complete_runs(store, "production", source="railway") == [stamp]
    backup.fetch(store, "production", stamp, dest, source="railway")
    assert (dest / "database.dump.age").read_bytes() == dump


def test_inventory_reports_newest_exact_runs_after_upload(host):
    deploy, env, status = host
    env["BACKUP_R2_ACCOUNT_ID"] = "a" * 32
    env["BACKUP_BUCKET"] = "bkt"  # valid bucket name used by fake storage
    # Fake storage is used by host fixture; no real credentials or data.
    for now in (NOW - timedelta(days=1), NOW):
        backup.run("staging", deploy, status, env=env, now=now, cmd=dump_cmd())
    result = json.loads(status.read_text())
    from services.backup_protocol import safe_status
    inventory = safe_status(result, "staging")["inventory"]
    assert inventory["runs"] == [NOW.strftime(backup.STAMP_FORMAT),
                                  (NOW - timedelta(days=1)).strftime(backup.STAMP_FORMAT)]
    assert inventory["destination_id"] == result["backup_destination_id"]
    assert inventory["truncated"] is False


def test_direct_fetch_rejects_invalid_coordinates(tmp_path):
    for environment, stamp in (("wrong", "20261107T032000Z"),
                               ("staging", "latest"), ("staging", "20261131T032000Z")):
        with pytest.raises(backup.BackupError, match="Invalid backup"):
            backup.fetch(None, environment, stamp, tmp_path / "restore")
