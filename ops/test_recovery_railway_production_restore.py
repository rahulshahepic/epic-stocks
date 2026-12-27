"""Exercise the production restore worker without using production data or storage."""
import base64
import hashlib
import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from http.client import IncompleteRead
from pathlib import Path
from unittest.mock import Mock, patch
from xml.etree.ElementTree import ParseError

import railway_production_final_import as final_copy
import railway_production_restore as worker
import recovery_worker as host_worker
from backup_database import BackupError, encrypted_dump
from railway_backup_archive import secret_archive
from railway_restore_mailbox import STATUS as MAILBOX_STATUS, Mailbox
from recovery_ledger import LOCKED, Ledger, encode
from recovery_worker import rsa_label
from scaffold import railway_production as production
from services import recovery_admin
from services.backup_protocol import destination_id
from services.recovery_protocol import RAILWAY_RESTORE_REQUEST, RAILWAY_RESTORE_STATUS, REQUEST, Refusal, validate_request
from services.tombstone_protocol import entry_for

JOB = "3" * 32
RUN = "20261226T014207Z"
KEY = bytes(range(32)).hex()
MAILBOX_SECRET = bytes(range(32, 64)).hex()
MAILBOX_ENV = {
    "RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET": MAILBOX_SECRET,
    "RAILWAY_RESTORE_MAILBOX_ACCOUNT_ID": "c" * 32,
    "RAILWAY_RESTORE_MAILBOX_BUCKET": "fictional-mailbox",
    "RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID": "fictional-mailbox-id",
    "RAILWAY_RESTORE_MAILBOX_SECRET_ACCESS_KEY": "fictional-mailbox-secret",
}
ENV = {
    "APP_ENV": "production",
    "RAILWAY_PROJECT_ID": production.PROJECT_ID,
    "RAILWAY_ENVIRONMENT_ID": production.ENVIRONMENT_ID,
    "RAILWAY_SERVICE_ID": production.RESTORE_SERVICE_ID,
    "RAILWAY_PRODUCTION_RESTORE_ENABLED": "1",
    "RAILWAY_RESTORE_DB_PASSWORD": "fictional",
    "BACKUP_R2_ACCOUNT_ID": "a" * 32,
    "BACKUP_BUCKET": "fictional-backups",
    "BACKUP_ACCESS_KEY_ID": "fictional-backup-id",
    "BACKUP_SECRET_ACCESS_KEY": "fictional-backup-secret",
    "BACKUP_AGE_RECIPIENT": "age1" + "q" * 58,
}


def request(env=ENV, **values):
    settings, _ = worker.storage(env, "production")
    return {
        "version": 1, "environment": "production", "mode": "railway", "run_id": RUN,
        "destination_id": destination_id(settings), "challenge_id": JOB,
        "sealed_identity": base64.b64encode(b"a" * 256).decode(), **values,
    }


class MemoryMailboxStore:
    def __init__(self):
        self.objects = {}

    def _request(self, method, key, *, body=None, extra=None):
        if method == "PUT":
            if extra and key in self.objects:
                raise BackupError("PUT failed: HTTP 412 PreconditionFailed")
            self.objects[key] = body
            return 200, b"", Mock()
        if key not in self.objects:
            raise BackupError("GET failed: HTTP 404 NoSuchKey")
        return 200, io.BytesIO(self.objects[key]), Mock()

    def delete(self, key):
        self.objects.pop(key, None)

    def download(self, key, path, *, max_bytes):
        payload = self.objects[key]
        if len(payload) > max_bytes:
            raise BackupError("Fixture object exceeds download bound")
        path.write_bytes(payload)


class WorkerTests(unittest.TestCase):
    def test_refuses_unenrolled_disabled_and_other_services(self):
        for name in ("APP_ENV", "RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID",
                     "RAILWAY_SERVICE_ID", "RAILWAY_PRODUCTION_RESTORE_ENABLED"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                worker.restore(request(), b"fictional", {**ENV, name: "wrong"})

    def test_production_railway_request_is_not_accepted_by_the_host_worker(self):
        with self.assertRaises(ValueError):
            validate_request(request(), "production")
        self.assertEqual(validate_request(request(), "production", allow_production_railway=True), request())

    def test_destination_mismatch_never_opens_storage_or_database(self):
        with (patch.object(worker, "RecoveryStore") as storage, patch.object(worker, "command") as cmd,
              self.assertRaisesRegex(Refusal, "destination_changed")):
            worker.restore(request(destination_id="0" * 64), b"fictional", ENV)
        storage.assert_not_called()
        cmd.assert_not_called()

    def test_expired_or_replayed_challenge_never_opens_the_key(self):
        with tempfile.TemporaryDirectory() as t:
            directory = Path(t)
            (directory / REQUEST).write_text(json.dumps(request()))
            (directory / worker.CHALLENGE).write_text("{}")
            with patch.object(worker, "open_identity") as identity, self.assertRaisesRegex(Refusal, "expired"):
                worker.consume(directory, ENV)
            identity.assert_not_called()

    def test_mutating_or_missing_ledger_never_yields_a_receipt(self):
        def fetch(_store, _env, _run, bundle, **_kwargs):
            bundle.mkdir()
            (bundle / "manifest.json").write_bytes(b"fictional")

        for responses in ([BackupError("untrusted anchor")], [b"original", b"changed"],
                          [b"original", IncompleteRead(b"truncated")], [b"original", ParseError("bad listing")]):
            with self.subTest(responses=responses):
                ledger = Mock()
                ledger.verified_entries.side_effect = responses
                with (patch.object(worker.Ledger, "configured", return_value=ledger),
                      patch.object(worker.backup, "fetch", side_effect=fetch),
                      patch.object(worker, "recovered_key", return_value=KEY.encode()),
                      patch.object(worker, "restore_dump"), patch.object(worker, "command") as cmd,
                      self.assertRaisesRegex(Refusal, "ledger_unverified")):
                    worker.restore(request(), b"fictional", ENV)
                if len(responses) == 1:
                    cmd.assert_not_called()
                else:
                    self.assertEqual(cmd.call_args_list[-1].args[0], ["dropdb", "--force", f"epic_restore_{JOB}"])
                    for call in cmd.call_args_list:
                        self.assertEqual(call.args[1]["PGHOST"], production.RESTORE_DATABASE_HOST)

    def test_failed_create_does_not_drop_an_existing_database(self):
        def fetch(_store, _env, _run, bundle, **_kwargs):
            bundle.mkdir()
            (bundle / "manifest.json").write_bytes(b"fictional")

        with (patch.object(worker.Ledger, "configured") as ledger,
              patch.object(worker.backup, "fetch", side_effect=fetch),
              patch.object(worker, "recovered_key", return_value=KEY.encode()),
              patch.object(worker, "command", side_effect=subprocess.CalledProcessError(1, "createdb")) as cmd,
              self.assertRaises(subprocess.CalledProcessError)):
            ledger.return_value.verified_entries.return_value = b"fictional"
            worker.restore(request(), b"fictional", ENV)
        self.assertEqual(cmd.call_count, 1)
        self.assertEqual(cmd.call_args.args[0][0], "createdb")

    def test_incomplete_archive_is_refused_without_creating_a_database(self):
        for error in (IncompleteRead(b"truncated"), ParseError("bad response")):
            with (self.subTest(error=error), patch.object(worker.Ledger, "configured"),
                  patch.object(worker.backup, "fetch", side_effect=error),
                  patch.object(worker, "command") as cmd, self.assertRaisesRegex(Refusal, "archive_failed")):
                worker.restore(request(), b"fictional", ENV)
            cmd.assert_not_called()

    def test_cli_checks_enrollment_before_opening_handoff(self):
        with (patch.dict(os.environ, {}, clear=True), patch.object(worker, "HANDOFF") as handoff,
              patch("sys.stderr", new_callable=io.StringIO)):
            self.assertEqual(worker.main(["challenge"]), 1)
        handoff.lstat.assert_not_called()

    def test_cli_refuses_wrong_handoff_permissions_or_owner(self):
        with (tempfile.TemporaryDirectory() as t, patch.dict(os.environ, ENV, clear=True),
              patch.object(worker, "HANDOFF", Path(t)), patch.object(worker, "new_challenge") as generate,
              patch("sys.stderr", new_callable=io.StringIO)):
            Path(t).chmod(0o750)
            self.assertEqual(worker.main(["challenge"]), 1)
            Path(t).chmod(0o700)
            with patch.object(worker.os, "getuid", return_value=Path(t).stat().st_uid + 1):
                self.assertEqual(worker.main(["challenge"]), 1)
        generate.assert_not_called()

    def test_cli_publishes_challenge_and_removes_previous_receipt_on_failure(self):
        with (tempfile.TemporaryDirectory() as t, patch.dict(os.environ, ENV, clear=True),
              patch.object(worker, "HANDOFF", Path(t)), patch("sys.stderr", new_callable=io.StringIO)):
            with patch.object(worker, "new_challenge", return_value={"id": JOB}):
                self.assertEqual(worker.main(["challenge"]), 0)
            self.assertEqual(json.loads((Path(t) / worker.CHALLENGE).read_text()), {"id": JOB})
            (Path(t) / worker.RECEIPT).write_text("{}")
            with patch.object(worker, "consume", side_effect=Refusal("ledger_unverified")):
                self.assertEqual(worker.main(["restore"]), 1)
            self.assertFalse((Path(t) / worker.RECEIPT).exists())

    def test_mailbox_requires_authentic_messages_bound_to_exact_object(self):
        store = MemoryMailboxStore()
        mailbox = Mailbox(store, MAILBOX_SECRET)
        oracle = request()
        mailbox.send(oracle)
        mailbox.send(oracle)
        self.assertEqual(mailbox.receive(JOB), oracle)
        with self.assertRaisesRegex(Refusal, "invalid_request"):
            mailbox.send({**oracle, "run_id": "20261226T014207Z".replace("07Z", "08Z")})
        payload = store.objects[mailbox.request_key(JOB)]
        store.objects[MAILBOX_STATUS] = payload
        with self.assertRaisesRegex(Refusal, "invalid_request"):
            mailbox.status()
        store.objects[mailbox.request_key(JOB)] = payload + b" "
        with self.assertRaisesRegex(Refusal, "invalid_request"):
            mailbox.receive(JOB)

    def test_mailbox_refuses_archive_bucket_and_archive_credentials(self):
        _, config = worker.storage(ENV, "production")
        settings = {**ENV, "RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET": MAILBOX_SECRET,
                    "RAILWAY_RESTORE_MAILBOX_ACCOUNT_ID": ENV["BACKUP_R2_ACCOUNT_ID"],
                    "RAILWAY_RESTORE_MAILBOX_BUCKET": ENV["BACKUP_BUCKET"],
                    "RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID": "dedicated-id",
                    "RAILWAY_RESTORE_MAILBOX_SECRET_ACCESS_KEY": "dedicated-secret"}
        with self.assertRaisesRegex(Refusal, "unavailable"):
            Mailbox.configured(config, settings)
        settings.update(RAILWAY_RESTORE_MAILBOX_BUCKET="another-bucket",
                        RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID=ENV["BACKUP_ACCESS_KEY_ID"])
        with self.assertRaisesRegex(Refusal, "unavailable"):
            Mailbox.configured(config, settings)

    def test_expiry_returns_the_original_job_before_or_after_the_host_relays_it(self):
        for already_relayed in (False, True):
            with (self.subTest(already_relayed=already_relayed), tempfile.TemporaryDirectory() as tmp,
                  patch.object(worker, "check_database"), patch.object(worker, "restore") as restore):
                directory = Path(tmp)
                mailbox = Mailbox(MemoryMailboxStore(), MAILBOX_SECRET)
                env = {**ENV, "BACKUP_DESTINATION_EPOCH": "b" * 32}
                settings, config = worker.storage(env, "production")
                target = destination_id(settings)
                moment = worker.now()

                def clock():
                    return moment

                with (patch.object(host_worker, "storage", return_value=(settings, config)),
                      patch.object(Mailbox, "configured", return_value=mailbox)):
                    worker.poll_mailbox(directory, env, mailbox, target, clock)
                    challenge = mailbox.status()["challenge"]["id"]
                    envelope = request(env, challenge_id=challenge)
                    worker.atomic_json(directory / RAILWAY_RESTORE_REQUEST, envelope)
                    public = directory / RAILWAY_RESTORE_STATUS
                    if already_relayed:
                        host_worker.relay_railway_restore(directory, public, env, clock)
                        self.assertEqual(json.loads(public.read_text())["job"]["state"], "queued")
                        self.assertEqual(mailbox.receive(challenge), envelope)

                    moment += timedelta(minutes=11)
                    worker.poll_mailbox(directory, env, mailbox, target, clock)
                    host_worker.relay_railway_restore(directory, public, env, clock)
                    status = json.loads(public.read_text())
                    self.assertNotEqual(status["challenge"]["id"], challenge)
                    self.assertEqual(status["job"]["id"], challenge)
                    self.assertEqual(status["job"]["state"], "failed")
                    self.assertEqual(status["job"]["error"], "expired")
                    self.assertIsNone(mailbox.receive(challenge))
                    restore.assert_not_called()

    def test_interrupted_candidate_blocks_new_challenges_until_it_is_resolved(self):
        with (tempfile.TemporaryDirectory() as tmp, patch.object(worker, "check_database") as check,
              patch.object(worker, "interrupted_candidate_exists", side_effect=[True, False]) as exists):
            directory = Path(tmp)
            mailbox = Mailbox(MemoryMailboxStore(), MAILBOX_SECRET)
            target = request()["destination_id"]
            worker.atomic_json(directory / worker.JOB, {
                "id": JOB, "run_id": RUN, "destination_id": target,
                "mode": "railway", "state": "checking", "error": None, "updated_at": worker.now().isoformat(),
            })
            (directory / worker.PRIVATE_KEY).write_text("fictional")
            worker.poll_mailbox(directory, ENV, mailbox, target)
            self.assertFalse((directory / worker.PRIVATE_KEY).exists())
            self.assertIsNone(mailbox.status()["challenge"])
            self.assertEqual(mailbox.status()["job"]["error"], "interrupted")
            exists.assert_called_once_with(JOB, ENV)
            check.assert_not_called()
            worker.poll_mailbox(directory, ENV, mailbox, target)
            self.assertIsNotNone(mailbox.status()["challenge"])
            check.assert_called_once_with(ENV)

    def test_expired_envelope_does_not_block_new_keys_after_relay_configuration_changes(self):
        for changed in ("signing key", "destination"):
            with (self.subTest(changed=changed), tempfile.TemporaryDirectory() as tmp,
                  patch.object(worker, "check_database"), patch.object(worker, "restore") as restore):
                directory = Path(tmp)
                store = MemoryMailboxStore()
                mailbox = Mailbox(store, MAILBOX_SECRET)
                target = request()["destination_id"]
                moment = worker.now()
                worker.poll_mailbox(directory, ENV, mailbox, target, lambda: moment)
                previous = mailbox.status()["challenge"]["id"]
                mailbox.send(request(challenge_id=previous))

                if changed == "signing key":
                    mailbox = Mailbox(store, bytes(range(64, 96)).hex())
                else:
                    target = "b" * 64
                moment += timedelta(minutes=11)
                worker.poll_mailbox(directory, ENV, mailbox, target, lambda: moment)
                new_status = mailbox.status()
                self.assertNotEqual(new_status["challenge"]["id"], previous)
                self.assertEqual(new_status["destination_id"], target)
                self.assertIsNone(new_status["job"])
                self.assertIsNone(mailbox.receive(previous))
                restore.assert_not_called()

    def test_host_mailbox_check_distinguishes_storage_signature_and_destination(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, "check_database"):
            directory = Path(tmp)
            store = MemoryMailboxStore()
            mailbox = Mailbox(store, MAILBOX_SECRET)
            target = request()["destination_id"]
            moment = worker.now()
            worker.poll_mailbox(directory, ENV, mailbox, target, lambda: moment)
            original = store.objects.copy()
            env = {"RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET": MAILBOX_SECRET}
            with patch.object(host_worker, "railway_restore_mailbox", return_value=(target, mailbox)) as connect:
                def check(at=moment):
                    return host_worker.check_railway_restore_mailbox(directory, env, lambda: at)

                self.assertEqual(check(), "challenge ready")
                self.assertEqual(check(moment + timedelta(minutes=4)), "mailbox status stale or invalid")
                connect.return_value = ("b" * 64, mailbox)
                self.assertEqual(check(), "backup destination mismatch")
                wrong_key = Mailbox(store, bytes(range(64, 96)).hex())
                connect.return_value = (target, wrong_key)
                self.assertEqual(check(), "mailbox status authentication or format check failed")
                connect.return_value = (target, mailbox)
                with patch.object(mailbox, "status", side_effect=BackupError("fictional storage failure")):
                    self.assertEqual(check(), "mailbox read failed")
            self.assertEqual(store.objects, original)
            with patch.object(host_worker, "railway_restore_mailbox", return_value=(target, mailbox)):
                mailbox.publish({**mailbox.status(), "challenge": None})
                self.assertEqual(check(), "no current challenge")
                store.objects.clear()
                self.assertEqual(check(), "mailbox status missing")

    def test_host_mailbox_check_handles_missing_settings_and_unencodable_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            controls = Path(tmp)
            self.assertEqual(host_worker.check_railway_restore_mailbox(controls, {}, worker.now),
                             "relay disabled")
            self.assertEqual(host_worker.check_railway_restore_mailbox(controls, MAILBOX_ENV, worker.now),
                             "host settings or credentials unavailable")
            bad_id = {**ENV, **MAILBOX_ENV, "RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID": "bad\u2019key"}
            with patch("http.client.HTTPSConnection.connect", side_effect=AssertionError("Unexpected network use")):
                self.assertEqual(host_worker.check_railway_restore_mailbox(controls, bad_id, worker.now),
                                 "mailbox read failed")

    def test_host_mailbox_check_cli_prints_only_the_fixed_result_and_sets_exit_status(self):
        cases = (
            ("production", {}, 0, "Railway restore handoff: relay disabled"),
            ("production", MAILBOX_ENV, 1, "Railway restore handoff: host settings or credentials unavailable"),
            ("staging", {}, 2, ""),
        )
        with tempfile.TemporaryDirectory() as tmp:
            for environment, env, code, expected in cases:
                args = ["recovery_worker.py", "--environment", environment, "--check-railway-mailbox"]
                with (self.subTest(environment=environment, code=code), patch.dict(os.environ, env, clear=True),
                      patch("sys.argv", args), patch("sys.stdout", new_callable=io.StringIO) as stdout,
                      patch("sys.stderr", new_callable=io.StringIO) as stderr,
                      patch("services.backup_protocol.CONFIG_DIR", Path(tmp)),
                      self.assertRaises(SystemExit) as exited):
                    runpy.run_path(host_worker.__file__, run_name="__main__")
                self.assertEqual(exited.exception.code, code)
                self.assertEqual(stdout.getvalue().strip(), expected)
                if environment == "staging":
                    self.assertIn("requires production configuration", stderr.getvalue())


@unittest.skipUnless(os.environ.get("RUN_PRIVATE_RAILWAY_RESTORE_DRILL") == "1",
                     "requires the isolated PostgreSQL 18 restore image")
class WorkerIntegrationTest(unittest.TestCase):
    def test_sealed_restore_replays_deletions_and_keeps_remaining_connector_grants(self):
        self.run_fictional_restore(use_mailbox=False)

    def test_site_admin_relay_delivers_sealed_identity_to_private_worker_and_returns_result(self):
        self.run_fictional_restore(use_mailbox=True)

    def test_final_copy_keeps_fictional_accounts_and_mcp_connections(self):
        self.run_fictional_restore(use_mailbox=True, one_time_copy=True)

    def run_fictional_restore(self, use_mailbox, *, one_time_copy=False):
        with tempfile.TemporaryDirectory() as t:
            directory = Path(t)
            data = directory / "pg"
            subprocess.run(["initdb", "--auth=trust", "-U", "postgres", "-D", data],
                           check=True, capture_output=True)
            subprocess.run(["pg_ctl", "-D", data, "-l", directory / "postgres.log",
                            "-o", "-h 127.0.0.1 -p 5432", "-w", "start"], check=True, capture_output=True)
            try:
                self.exercise_worker(directory, use_mailbox, one_time_copy=one_time_copy)
            finally:
                subprocess.run(["pg_ctl", "-D", data, "-m", "immediate", "-w", "stop"],
                               check=True, capture_output=True)

    def exercise_worker(self, directory, use_mailbox, *, one_time_copy):
        pg = {"PGHOST": "127.0.0.1", "PGPORT": "5432", "PGUSER": "postgres", "PATH": os.environ["PATH"]}
        subprocess.run(["createdb", "fictional_source"], env=pg, check=True, capture_output=True)
        source_url = "postgresql://postgres@127.0.0.1:5432/fictional_source"
        seeded = subprocess.run([sys.executable, "-c", SEED], capture_output=True, text=True,
                                env={**pg, "DATABASE_URL": source_url, "KEY_ENCRYPTION_KEY": KEY})
        self.assertEqual(seeded.returncode, 0, seeded.stderr)
        identity = subprocess.run(["age-keygen"], check=True, capture_output=True).stdout
        recipient = subprocess.run(["age-keygen", "-y"], input=identity, check=True,
                                   capture_output=True).stdout.decode().strip()
        env = {**ENV, "PATH": os.environ["PATH"], "BACKUP_AGE_RECIPIENT": recipient}
        dump = directory / "dump.age"
        encrypted_dump(["pg_dump", "-Fc", "fictional_source"], recipient, dump, dump_env=pg)
        if one_time_copy:
            self.exercise_final_copy(pg, env, identity, dump)
            return
        secrets, _ = secret_archive(recipient, {"JWT_SECRET": "j" * 32, "KEY_ENCRYPTION_KEY": KEY})
        ciphertext = dump.read_bytes()
        manifest = encode({
            "format": 1, "environment": "production", "created_at_utc": "2026-12-26T01:42:07+00:00",
            "database_encrypted_sha256": hashlib.sha256(ciphertext).hexdigest(),
            "secrets_encrypted_sha256": hashlib.sha256(secrets).hexdigest(),
        })
        prefix = "production/" + RUN + "/"
        objects = {prefix + "manifest.json": manifest, prefix + "database.dump.age": ciphertext,
                   prefix + "secrets.tar.age": secrets}
        store = Mock()
        store.download.side_effect = lambda key, path: path.write_bytes(objects[key])

        private = directory / worker.PRIVATE_KEY
        settings, _ = worker.storage(env, "production")
        target = destination_id(settings)
        store_mailbox = MemoryMailboxStore()
        mailbox = Mailbox(store_mailbox, MAILBOX_SECRET)
        if use_mailbox:
            worker.poll_mailbox(directory, env, mailbox, target)
            challenge = mailbox.status()["challenge"]
        else:
            with patch.dict(os.environ, env, clear=True), patch.object(worker, "HANDOFF", directory):
                self.assertEqual(worker.main(["challenge"]), 0)
            challenge = json.loads((directory / worker.CHALLENGE).read_text())
        document = request(env, challenge_id=challenge["id"])
        self.assertFalse(worker.interrupted_candidate_exists(challenge["id"], env))
        recipient_key = directory / "challenge.der"
        recipient_key.write_bytes(base64.b64decode(challenge["public_key"]))
        key_line = next(line for line in identity.splitlines() if line.startswith(b"AGE-SECRET-KEY-"))
        sealed = subprocess.run(
            ["openssl", "pkeyutl", "-encrypt", "-pubin", "-keyform", "DER", "-inkey", recipient_key,
             "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256",
             "-pkeyopt", "rsa_mgf1_md:sha256", "-pkeyopt", "rsa_oaep_label:" + rsa_label(document).hex()],
            input=key_line, check=True, capture_output=True,
        ).stdout
        document["sealed_identity"] = base64.b64encode(sealed).decode()

        ledger_prefix = "production/fictional/"
        deletion = encode(entry_for(
            "google", "deleted-subject", datetime(2025, 1, 1, tzinfo=timezone.utc),
            datetime(2026, 12, 26, 1, 43, tzinfo=timezone.utc),
        ))
        ledger_objects = {
            f"{ledger_prefix}backups/{document['destination_id']}/{RUN}": hashlib.sha256(manifest).hexdigest().encode(),
            f"{ledger_prefix}deletions/{hashlib.sha256(deletion).hexdigest()}": deletion,
        }
        ledger_store = Mock()

        def ledger_request(method, key, **options):
            if method == "PUT":
                self.assertEqual(options, {"body": ledger_objects[key], "extra": {"if-none-match": "*"}})
                raise BackupError(LOCKED)
            return 200, io.BytesIO(ledger_objects[key]), Mock()

        ledger_store._request.side_effect = ledger_request
        ledger_store.list.side_effect = lambda prefix: [key for key in ledger_objects if key.startswith(prefix)]
        with (patch.object(worker, "RecoveryStore", return_value=store),
              patch.object(worker.Ledger, "configured", return_value=Ledger(ledger_store, ledger_prefix)),
              patch.dict(os.environ, env, clear=True), patch.object(worker, "HANDOFF", directory),
              patch("sys.stderr", new_callable=io.StringIO) as errors):
            if use_mailbox:
                controls = directory / "host-controls"
                controls.mkdir()
                diagnostics = directory / "host-diagnostics"
                diagnostics.mkdir()
                public = diagnostics / RAILWAY_RESTORE_STATUS
                host_env = {**env, "BACKUP_SETTINGS_DIR": str(controls),
                            "DIAGNOSTICS_HOST_FILE": str(diagnostics / "host.json")}
                backup_status = {"restore_inventory": {"destination_id": target, "runs": [RUN]},
                                 "settings": settings, "controls_available": True}
                with (patch.dict(os.environ, host_env, clear=True),
                      patch.object(recovery_admin.backup_admin, "status", return_value=backup_status),
                      patch.object(Mailbox, "configured", return_value=Mailbox(store_mailbox, MAILBOX_SECRET))):
                    host_worker.relay_railway_restore(controls, public, host_env, worker.now)
                    self.assertEqual(recovery_admin.status()["railway_worker"]["challenge"], challenge)
                    with self.assertRaises(ValueError):
                        recovery_admin.request_test({**document, "destination_id": "f" * 64})
                    self.assertTrue(recovery_admin.request_test(document)["queued"])
                    self.assertFalse((controls / REQUEST).exists())
                    self.assertNotIn(key_line, (controls / RAILWAY_RESTORE_REQUEST).read_bytes())
                    host_worker.relay_railway_restore(controls, public, host_env, worker.now)
                    self.assertNotIn(key_line, b"".join(store_mailbox.objects.values()))
                    worker.poll_mailbox(directory, env, mailbox, target)
                    host_worker.relay_railway_restore(controls, public, host_env, worker.now)
                    self.assertEqual(recovery_admin.status()["railway_worker"]["job"]["state"], "railway_verified")
                    self.assertIsNone(mailbox.receive(challenge["id"]))
                    with self.assertRaises(ValueError):
                        recovery_admin.request_test(document)
            else:
                (directory / REQUEST).write_text(json.dumps(document))
                self.assertEqual(worker.main(["restore"]), 0, errors.getvalue())
        result = json.loads((directory / worker.RECEIPT).read_text())
        self.assertEqual(result, {"database": f"epic_restore_{challenge['id']}", "run_id": RUN, "state": "verified"})
        self.assertTrue(worker.interrupted_candidate_exists(challenge["id"], env))
        self.assertFalse(private.exists())
        self.assertFalse((directory / REQUEST).exists())
        query = ("SELECT google_id FROM users ORDER BY google_id; "
                 "SELECT scope FROM oauth_grants ORDER BY scope; SELECT count(*) FROM oauth_auth_codes;")
        for database, expected in (
            ("fictional_source", b"deleted-subject\nkept-subject\nadmin:read\nequity:read\nequity:read\n1\n"),
            (result["database"], b"kept-subject\nadmin:read\nequity:read\n0\n"),
        ):
            actual = subprocess.run(["psql", "-At", "-v", "ON_ERROR_STOP=1", "-d", database, "-c", query],
                                    env=pg, check=True, capture_output=True)
            self.assertEqual(actual.stdout, expected)

    def exercise_final_copy(self, pg, env, identity, dump):
        sha = "c" * 40
        env = {**env, "RAILWAY_PRODUCTION_RESTORE_ENABLED": "0",
               "RAILWAY_GIT_COMMIT_SHA": sha, "FINAL_MOVE_ID": JOB,
               "FINAL_MOVE_DB_USER": "postgres", "FINAL_MOVE_DB_PASSWORD": "fictional",
               "FINAL_MOVE_AGE_IDENTITY": identity.decode(), "FINAL_MOVE_KEK": KEY}
        database, snapshot_key, request_key, receipt_key = final_copy.coordinates(JOB)
        dump_bytes = dump.read_bytes()
        settings, _ = worker.storage(env, "production")
        frozen_digest = final_copy.fingerprint("fictional_source", pg)
        now = datetime(2026, 12, 26, 1, 45, tzinfo=timezone.utc)
        manifest = b'{"environment":"production","format":1}'
        source = MemoryMailboxStore()
        source.objects[f"production/{RUN}/manifest.json"] = manifest
        transfer = MemoryMailboxStore()
        transfer.objects[snapshot_key] = dump_bytes
        mailbox = Mailbox(transfer, MAILBOX_SECRET)
        mailbox.write(request_key, {
            "version": 1, "environment": "production", "move": JOB, "commit": sha,
            "source_run": RUN, "destination": destination_id(settings),
            "manifest_sha256": hashlib.sha256(manifest).hexdigest(),
            "database_sha256": frozen_digest, "object_sha256": hashlib.sha256(dump_bytes).hexdigest(),
            "bytes": len(dump_bytes), "expires": (now + timedelta(minutes=10)).isoformat(),
        }, once=True)
        ledger = Mock()
        ledger.verified_entries.return_value = b'{"version":1,"entries":[]}'
        with (patch.object(final_copy.Mailbox, "configured", return_value=mailbox),
              patch.object(final_copy.backup, "Store", return_value=source),
              patch.object(final_copy.Ledger, "configured", return_value=ledger)):
            self.assertEqual(final_copy.import_final(env, clock=lambda: now), database)

        receipt = mailbox.read(receipt_key)
        self.assertEqual(receipt["database"], database)
        self.assertEqual(receipt["database_sha256"], frozen_digest)
        self.assertEqual(final_copy.fingerprint("fictional_source", pg), frozen_digest)
        self.assertEqual(final_copy.fingerprint(database, pg), frozen_digest)
        query = "SELECT count(*) FROM oauth_grants; SELECT count(*) FROM oauth_auth_codes;"
        readback = subprocess.run(["psql", "-XAt", "-d", database, "-c", query],
                                  env=pg, check=True, capture_output=True)
        self.assertEqual(readback.stdout, b"3\n1\n")


SEED = """
from datetime import date, datetime, timezone
from alembic import command
from alembic.config import Config
from database import SessionLocal
from scaffold.crypto import initialize_master_key, decrypt_user_key, set_current_key
from scaffold.models import User, Grant
from scaffold.oauth.models import OAuthAuthCode, OAuthGrant

command.upgrade(Config("/app/alembic.ini"), "head")
with SessionLocal() as db:
    initialize_master_key(db)
    created = datetime(2025, 1, 1, tzinfo=timezone.utc)
    kept = User(email="kept@example.test", provider_name="google", google_id="kept-subject", created_at=created)
    deleted = User(email="deleted@example.test", provider_name="google", google_id="deleted-subject", created_at=created)
    db.add_all([kept, deleted])
    db.flush()
    assert kept.encrypted_key
    set_current_key(decrypt_user_key(kept.encrypted_key))
    day = date(2025, 1, 1)
    db.add(Grant(user_id=kept.id, year=2025, type="Purchase", shares=10, price=10,
                 vest_start=day, exercise_date=day, periods=1))
    db.add_all([
        OAuthGrant(user_id=kept.id, client_id="user", scope="equity:read"),
        OAuthGrant(user_id=kept.id, client_id="admin", scope="admin:read"),
        OAuthGrant(user_id=deleted.id, client_id="deleted", scope="equity:read"),
        OAuthAuthCode(user_id=kept.id, client_id="user", code="fictional", code_challenge="fictional",
                      redirect_uri="https://example.test", scope="equity:read", expires_at=created),
    ])
    db.commit()
"""
