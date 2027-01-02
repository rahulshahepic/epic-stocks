import io
import json
import sys
import tarfile
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops"))
import railway_production_backup as worker


NOW = datetime(2026, 12, 24, 22, tzinfo=timezone.utc)
STAMP = "20261224T220000Z"
PREFIX = f"production/railway/{STAMP}"
EPOCH = "e" * 32
ENV = {
    "APP_ENV": "production", "RAILWAY_PROJECT_ID": worker.PROJECT, "RAILWAY_ENVIRONMENT_ID": worker.ENVIRONMENT,
    "RAILWAY_SERVICE_ID": worker.SERVICE, "RAILWAY_GIT_COMMIT_SHA": "a" * 40,
    "RAILWAY_PRODUCTION_BACKUP_TOKEN": "x" * 43, "RAILWAY_PRODUCTION_BACKUP_ENABLED": "1",
    "RECOVERY_LEDGER_EPOCH": EPOCH, "BACKUP_R2_ACCOUNT_ID": "a" * 32, "BACKUP_BUCKET": "fixture-backups",
    "BACKUP_AGE_RECIPIENT": "age1" + "a" * 58, "BACKUP_ACCESS_KEY_ID": "fictional-id",
    "BACKUP_SECRET_ACCESS_KEY": "fictional-storage-secret", "PGHOST": "postgres.railway.internal",
    "PGPORT": "5432", "PGDATABASE": "vesting", "PGUSER": "fictional", "PGPASSWORD": "fictional-db-password",
    "JWT_SECRET": "j" * 43, "KEY_ENCRYPTION_KEY": "b" * 64, "VAPID_PRIVATE_KEY": "fictional-vapid-private",
    "VAPID_PUBLIC_KEY": "fictional-vapid-public",
}


@pytest.fixture
def publication(monkeypatch):
    store = Mock()
    store.list.return_value = []
    store._request.return_value = None, None, Mock()
    constructor = Mock(return_value=store)
    monkeypatch.setattr(worker.backup, "Store", constructor)
    events = Mock()
    events.attach_mock(store, "store")
    connection = Mock()
    connection.getresponse.return_value.status = 200
    connection.getresponse.return_value.read.return_value = b"ok\n"
    events.attach_mock(connection.request, "anchor")
    http = Mock(return_value=connection)
    monkeypatch.setattr(worker.archive.http.client, "HTTPConnection", http)
    monkeypatch.setattr(worker.backup, "prune", Mock(return_value=(0, NOW.isoformat())))
    monkeypatch.setattr(worker.backup, "complete_runs", Mock(return_value=[STAMP]))
    monkeypatch.setattr(worker.status, "record", Mock())

    def encrypted_dump(args, recipient, file, *, dump_env):
        assert recipient == ENV["BACKUP_AGE_RECIPIENT"]
        assert "--dbname=vesting" in args
        assert all(f"--exclude-table-data=public.{table}" in args for table in worker.backup.EXCLUDED_TABLES)
        assert dump_env["PGHOST"] == "postgres.railway.internal"
        assert dump_env["PGSSLMODE"] == "require"
        assert "PGHOSTADDR" not in dump_env and "BACKUP_SECRET_ACCESS_KEY" not in dump_env
        assert ENV["PGPASSWORD"] not in args
        file.write_bytes(b"encrypted fictional database")
        return 50

    def encrypted_keys(args, *, input, **_):
        assert args == ["age", "-r", ENV["BACKUP_AGE_RECIPIENT"]]
        with tarfile.open(fileobj=io.BytesIO(input)) as tar:
            assert tar.extractfile("key_encryption_key").read() == ENV["KEY_ENCRYPTION_KEY"].encode()
            assert tar.extractfile("vapid_private_key").read() == ENV["VAPID_PRIVATE_KEY"].encode()
            assert "PGPASSWORD" not in tar.getnames()
        return Mock(stdout=b"encrypted fictional keys")

    monkeypatch.setattr(worker.backup, "encrypted_dump", encrypted_dump)
    monkeypatch.setattr(worker.archive.subprocess, "run", encrypted_keys)
    return constructor, store, connection, http, events


def test_production_archive_is_anchored_before_publication(publication):
    _, store, connection, http, events = publication
    assert worker.run({**ENV, "PGHOSTADDR": "192.0.2.1"}, NOW) == STAMP
    http.assert_called_once_with(worker.LEDGER_HOST, 8080, timeout=20)
    call = connection.request.call_args
    assert call.args == ("POST", "/anchor")
    assert call.kwargs["headers"]["Authorization"] == f'Bearer {ENV["RAILWAY_PRODUCTION_BACKUP_TOKEN"]}'
    assert json.loads(call.kwargs["body"])["ledger_epoch"] == EPOCH
    assert [c[0] for c in events.mock_calls] == [
        "store.list", "store._request", "store.verify", "store._request", "store.verify",
        "anchor", "store._request", "store.verify",
    ]
    upload = store._request.call_args
    assert upload.args == ("PUT", f"{PREFIX}/manifest.json")
    manifest = json.loads(upload.kwargs["body"])
    assert (manifest["environment"], manifest["source"], manifest["postgres_major"], manifest["ledger_epoch"]) == (
        "production", "railway", 18, EPOCH,
    )
    assert ENV["JWT_SECRET"].encode() not in upload.kwargs["body"]
    receipt = worker.status.record.call_args.args[2]
    assert receipt["last_success_ledger_anchored"] is True
    assert receipt["last_success_run"] == STAMP
    assert receipt["inventory"]["runs"] == [STAMP]


def test_heartbeat_requires_anchor_and_published_manifest(publication, monkeypatch):
    from services import operational_heartbeat

    _, store, connection, _, events = publication
    signal = Mock()
    events.attach_mock(signal, "heartbeat")
    monkeypatch.setattr(operational_heartbeat, "publish_success", signal)
    connection.getresponse.return_value.status = 503
    with pytest.raises(worker.backup.BackupError):
        worker.run(ENV, NOW)
    signal.assert_not_called()

    connection.getresponse.return_value.status = 200
    def failed_publish(method, key, **_):
        if key.endswith("/manifest.json"):
            raise OSError("Fictional manifest write failed")
        return None, None, Mock()
    store._request.side_effect = failed_publish
    with pytest.raises(OSError):
        worker.run(ENV, NOW)
    signal.assert_not_called()

    store._request.side_effect = None
    assert worker.run(ENV, NOW) == STAMP
    assert events.mock_calls[-2][0] == "store.verify"
    assert events.mock_calls[-2].args[0].endswith("/manifest.json")
    assert events.mock_calls[-1][0] == "heartbeat"
    assert signal.call_args.args[:2] == (ENV, "backup")


def test_refused_anchor_does_not_publish_manifest_or_prune(publication):
    _, store, connection, _, _ = publication
    connection.getresponse.return_value.status = 503
    with pytest.raises(worker.backup.BackupError, match="did not anchor"):
        worker.run(ENV, NOW)
    assert [c.args[1] for c in store._request.call_args_list] == [
        f"{PREFIX}/database.dump.age", f"{PREFIX}/secrets.tar.age",
    ]
    worker.backup.prune.assert_not_called()
    receipt = worker.status.record.call_args.args[2]
    assert receipt["last_result"] == "failed"
    assert "last_success_ledger_anchored" not in receipt


@pytest.mark.parametrize("overrides", [
    {"APP_ENV": "staging"}, {"RAILWAY_PROJECT_ID": "other"}, {"RAILWAY_ENVIRONMENT_ID": "other"},
    {"RAILWAY_SERVICE_ID": "other"}, {"PGHOST": "outside.example"}, {"PGDATABASE": "postgres"},
    {"RAILWAY_PRODUCTION_BACKUP_TOKEN": "", "RAILWAY_STAGING_BACKUP_TOKEN": "y" * 43},
    {"RECOVERY_LEDGER_EPOCH": ""},
])
def test_production_backup_refuses_wrong_scope_before_storage(overrides, publication):
    constructor, _, _, _, _ = publication
    with pytest.raises(worker.backup.BackupError, match="Wrong production backup service"):
        worker.run({**ENV, **overrides}, NOW)
    constructor.assert_not_called()


def test_production_backup_is_disabled_without_opt_in(publication):
    constructor, _, _, _, _ = publication
    assert worker.run({}, NOW) is None
    constructor.assert_not_called()



@pytest.mark.parametrize("missing", ["VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY"])
def test_production_backup_refuses_an_incomplete_push_key_pair(missing, publication):
    _, store, connection, _, _ = publication
    with pytest.raises(worker.backup.BackupError, match="complete pair"):
        worker.run({**ENV, missing: ""}, NOW)
    store._request.assert_not_called()
    connection.request.assert_not_called()
    worker.backup.prune.assert_not_called()
