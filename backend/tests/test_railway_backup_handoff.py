import hashlib
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops"))
import railway_backup_handoff as handoff
from staging_backup_migration import EXCLUDED_TABLES, OAUTH_TABLES


class RailwayBackupHandoffTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.output = Path(folder) / "snapshot.age"
        self.secrets = {"jwt_secret": b"fictional-signing-key" * 2, "key_encryption_key": b"a" * 64}
        self.expected = {
            "database_sha256": "a" * 64,
            "excluded_rows": dict.fromkeys(EXCLUDED_TABLES, 0),
            "oauth_rows": dict.fromkeys(OAUTH_TABLES, 1),
        }
        self.request = {"environment": "staging", "run_id": "20261224T211058Z", "destination_id": "selected"}
        self.manifest = {
            "format": 1, "environment": "staging", "created_at_utc": "2026-12-24T21:10:58+00:00",
            "secret_files": list(handoff.KEY_FILES), "staging_migration": {
                "version": 1, "state": "candidate", "excluded_tables": [], "snapshot": self.expected,
            },
        }
        self.store = self.enterContext(patch.object(handoff, "RecoveryStore"))
        self.enterContext(patch.object(handoff, "destination_id", return_value="selected"))
        self.enterContext(patch.object(handoff, "storage", return_value=(
            {"account_id": "test", "bucket": "test"},
            {"endpoint": "https://" + "a" * 32 + ".r2.cloudflarestorage.com",
             **dict.fromkeys(("bucket", "access_key", "secret_key"), "fictional")},
        )))
        self.events = []
        self.fetch = self.enterContext(patch.object(handoff.backup, "fetch", side_effect=self.fetch_manifest))
        self.clock = lambda: datetime(2026, 12, 24, 21, 14, tzinfo=timezone.utc)
        self.transfer_id = "f" * 32
        self.ticket = {
            "version": 1, "environment": "staging", "run_id": self.request["run_id"],
            "destination_id": self.request["destination_id"], "recipient": "age1" + "q" * 58,
            "expires_at": "2026-12-24T21:20:00+00:00",
        }
        ledger = Mock(spec=handoff.Ledger)
        self.enterContext(patch.object(handoff.Ledger, "configured", return_value=ledger))
        self.ledger = ledger.verified_entries
        self.ledger.side_effect = self.check_ledger
        self.ticket_read = ledger.read
        self.ticket_read.side_effect = lambda _name: json.dumps(self.ticket).encode()
        self.ticket_lock = ledger.assert_locked
        self.register = ledger.append
        self.source = self.enterContext(patch.object(handoff, "source_snapshot", return_value={
            "keys": [hashlib.sha256(self.secrets[name]).digest() for name in handoff.KEY_FILES],
        }))
        self.open_keys = self.enterContext(patch.object(handoff, "recovered_secrets", return_value=self.secrets))
        self.seal = self.enterContext(patch.object(handoff, "seal_dump", side_effect=self.seal_fixture))

    def fetch_manifest(self, _store, _environment, _run, bundle):
        self.events.append("fetch")
        bundle.mkdir()
        (bundle / "manifest.json").write_text(json.dumps(self.manifest))

    def check_ledger(self, *_args):
        self.events.append("ledger")
        return b'{"version":1,"entries":[]}'

    def seal_fixture(self, _bundle, _identity, _recipient, output):
        self.events.append("seal")
        output.write_bytes(b"fictional encrypted dump")

    def prepare(self, request=None):
        return handoff.prepare_transfer(request or self.request, b"fictional identity",
                                        None, {}, None, self.transfer_id, self.output, clock=self.clock)

    def test_exact_backup_is_sealed_only_after_verification(self):
        raw = self.prepare()
        self.assertEqual(json.loads(raw), self.manifest)
        self.assertEqual(self.events, ["fetch", "ledger", "seal", "ledger"])
        self.assertEqual(self.ledger.call_args.args, ("20261224T211058Z", "selected", raw))
        self.ticket_lock.assert_called_with("railway-transfers/" + self.transfer_id,
                                            json.dumps(self.ticket).encode())
        self.assertEqual(self.seal.call_args.args[2], self.ticket["recipient"])
        self.assertEqual(self.output.read_bytes(), b"fictional encrypted dump")
        self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)
        self.assertEqual(list(self.output.parent.iterdir()), [self.output])

    def test_other_environment_and_destination_cannot_download(self):
        for updates in ({"environment": "production"}, {"destination_id": "other"}, {"source": "fixture"}):
            with self.subTest(updates=updates), self.assertRaises(handoff.Refusal):
                self.prepare({**self.request, **updates})
        self.fetch.assert_not_called()

    def test_invalid_manifest_or_original_key_mismatch_cannot_be_sealed(self):
        self.manifest["staging_migration"]["state"] = "excluded_data"
        with self.assertRaises(handoff.Refusal):
            self.prepare()
        self.open_keys.assert_not_called()
        self.manifest["staging_migration"]["state"] = "candidate"
        for name in handoff.KEY_FILES:
            with self.subTest(name=name), self.assertRaises(handoff.Refusal):
                self.open_keys.return_value = {**self.secrets, name: b"mismatched key" * 8}
                self.prepare()
        self.seal.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_deletion_during_sealing_prevents_publication(self):
        newer_deletion = json.dumps({"version": 1, "entries": [{
            "subject_hash": "f" * 64, "account_created_at": "2026-12-20T01:00:00+00:00",
            "deleted_at": "2026-12-24T21:11:00+00:00",
        }]}).encode()
        self.ledger.side_effect = [b'{"version":1,"entries":[]}', newer_deletion]
        with self.assertRaises(handoff.Refusal):
            self.prepare()
        self.seal.assert_called_once()
        self.assertEqual(list(self.output.parent.iterdir()), [])

    def test_untrusted_expired_or_unrelated_recipient_is_refused(self):
        original = self.ticket.copy()
        for updates in ({"environment": "production"}, {"run_id": "20261224T211057Z"},
                        {"destination_id": "other"}, {"expires_at": "2026-12-24T21:14:00+00:00"}):
            with self.subTest(updates=updates), self.assertRaises(handoff.Refusal):
                self.ticket = {**original, **updates}
                self.prepare()
        self.ticket = original
        self.ticket_lock.side_effect = handoff.backup.BackupError("Not locked")
        with self.assertRaises(handoff.Refusal):
            self.prepare()
        self.open_keys.assert_not_called()
        self.seal.assert_not_called()

    def test_masked_request_publishes_verified_candidate_only_after_worker_receipt(self):
        request = {**self.request, "mode": "railway", "challenge_id": self.transfer_id}
        with (
            tempfile.TemporaryDirectory(dir=self.output.parent) as scratch,
            patch.object(handoff, "railway_config", return_value=("worker", "secret", Path(scratch))),
            patch.object(handoff.backup, "_commit", return_value="c" * 40),
            patch.object(handoff, "verify_worker") as scope,
            patch.object(handoff, "new_transport_identity", return_value=(Path(scratch) / "key", self.ticket["recipient"])),
            patch.object(handoff, "prepare_transfer", return_value=json.dumps(self.manifest).encode()) as prepare,
            patch.object(handoff, "dispatch_snapshot") as dispatch,
        ):
            report = Mock()
            marker = self.output.parent / "railway-verified.json"
            scope.side_effect = handoff.RehearsalError("private worker failure")
            with self.assertRaisesRegex(handoff.Refusal, "^railway_worker_unavailable$"):
                handoff.restore_railway_backup(request, b"fictional key", None, {}, Path(scratch), report)
            self.register.assert_not_called()
            self.assertFalse(marker.exists())
            scope.side_effect = None
            scope.reset_mock()
            self.register.side_effect = handoff.backup.BackupError("private storage failure")
            with self.assertRaisesRegex(handoff.Refusal, "^railway_transfer_failed$"):
                handoff.restore_railway_backup(request, b"fictional key", None, {}, Path(scratch), report)
            dispatch.assert_not_called()
            self.assertFalse(marker.exists())
            self.register.side_effect = None
            scope.reset_mock()
            dispatch.side_effect = handoff.RehearsalError("private deployment failure")
            with self.assertRaisesRegex(handoff.Refusal, "^railway_restore_failed$"):
                handoff.restore_railway_backup(request, b"fictional key", None, {}, Path(scratch), report)
            self.assertFalse(marker.exists())
            scope.assert_called_once()
            self.assertEqual(self.register.call_args.args[0], f"railway-transfers/{self.transfer_id}")
            self.assertEqual(prepare.call_args.args[1], b"fictional key")
            self.assertNotIn("fictional key", str(dispatch.call_args))
            dispatch.side_effect = None
            handoff.restore_railway_backup(request, b"fictional key", None, {}, Path(scratch), report)
            self.assertEqual(json.loads(marker.read_text())["job_id"], self.transfer_id)
            self.assertNotIn("fictional key", marker.read_text())


class SealedDumpTests(unittest.TestCase):
    def test_native_r2_presign_matches_s3_sdk_and_is_limited_to_encrypted_stage_objects(self):
        endpoint = "https://" + "a" * 32 + ".r2.cloudflarestorage.com"
        store = handoff.backup.Store(endpoint, "fixture", "example-id", "example-key")
        url = store.presign_rehearsal_get("rehearsal/epic_stocks_rehearsal_12345_1.age",
                                          now=datetime(2026, 1, 1, tzinfo=timezone.utc))
        parsed = urlsplit(url)
        self.assertEqual(parsed.path, "/fixture/rehearsal/epic_stocks_rehearsal_12345_1.age")
        query = parse_qs(parsed.query)
        self.assertEqual(query["X-Amz-Expires"], ["1200"])
        self.assertEqual(query["X-Amz-Credential"], ["example-id/20260101/auto/s3/aws4_request"])
        # Independently generated by the AWS SDK's S3SigV4QueryAuth.
        self.assertEqual(query["X-Amz-Signature"], ["3ba6a3d02afa356e20e7b7e31d5bcacf78f46b749c17091c8b359efedf1c31ba"])
        self.assertNotIn("example-key", url)
        for key in ("production/20260101T000000Z/database.dump.age", "rehearsal/../secret.age"):
            with self.assertRaises(handoff.backup.BackupError):
                store.presign_rehearsal_get(key)

    def test_pipeline_keeps_plaintext_off_disk_and_checks_both_processes(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            tool = folder / "age"
            tool.write_text(
                f"#!{sys.executable}\n"
                "import os, pathlib, sys\n"
                "if sys.argv[1] == '-d':\n"
                "    assert sys.stdin.buffer.read() == b'fictional identity'\n"
                "    sys.stdout.buffer.write(b'fictional private database')\n"
                "    sys.exit(int(os.environ.get('FAKE_AGE_DECRYPT_EXIT', '0')))\n"
                "assert sys.stdin.buffer.read() == b'fictional private database'\n"
                "pathlib.Path(sys.argv[4]).write_bytes(b'fictional ciphertext')\n"
                "sys.exit(int(os.environ.get('FAKE_AGE_ENCRYPT_EXIT', '0')))\n"
            )
            tool.chmod(0o700)
            output = folder / "snapshot.age"
            env = {"PATH": f"{folder}:{os.environ.get('PATH', '')}"}
            with patch.dict(os.environ, env):
                handoff.seal_dump(folder, b"fictional identity", "age1" + "q" * 58, output)
                self.assertEqual(output.read_bytes(), b"fictional ciphertext")
                for variable in ("FAKE_AGE_DECRYPT_EXIT", "FAKE_AGE_ENCRYPT_EXIT"):
                    output.unlink()
                    with self.subTest(variable=variable), patch.dict(os.environ, {variable: "1"}), \
                            self.assertRaises(handoff.Refusal):
                        handoff.seal_dump(folder, b"fictional identity", "age1" + "q" * 58, output)


if __name__ == "__main__":
    unittest.main()
