import hashlib
import http.client
import json
import sys
import threading
import unittest
from contextlib import nullcontext
from http.server import HTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from services import railway_ledger, tombstones

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops"))
import railway_deletion_ledger as server
import railway_staging_backup as backup_worker


TOKEN = "x" * 43
BACKUP_TOKEN = "y" * 43
DESTINATION = "d" * 64
EPOCH = "a" * 32
ENTRY = {
    "subject_hash": "e" * 64,
    "account_created_at": "2026-12-23T08:00:00+00:00",
    "deleted_at": "2026-12-24T10:00:00+00:00",
}
WEB_ENV = {
    "APP_ENV": "staging", "RAILWAY_ENVIRONMENT_ID": server.ENVIRONMENT,
    "RAILWAY_SERVICE_ID": railway_ledger.WEB_SERVICE_ID, "RECOVERY_LEDGER_EPOCH": EPOCH,
    "RAILWAY_STAGING_LEDGER_TOKEN": TOKEN,
}


class RailwayLedgerTests(unittest.TestCase):
    def setUp(self):
        ledger = server.Ledger(Mock(), "staging/test/")
        self.append = self.enterContext(patch.object(ledger, "append"))
        handler = server.handler(ledger, TOKEN, EPOCH, BACKUP_TOKEN, DESTINATION)
        self.server = self.enterContext(HTTPServer(("127.0.0.1", 0), handler))
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.enterContext(patch.object(railway_ledger, "LEDGER_HOST", "127.0.0.1"))
        self.enterContext(patch.object(railway_ledger, "LEDGER_PORT", self.server.server_port))
        self.enterContext(patch.object(backup_worker, "LEDGER_HOST", "127.0.0.1"))
        self.enterContext(patch.object(backup_worker, "LEDGER_PORT", self.server.server_port))
        self.env = self.enterContext(patch.dict("os.environ", WEB_ENV, clear=True))

    def test_authenticated_readiness_and_durable_append(self):
        self.assertTrue(railway_ledger.ready_for_epoch(EPOCH))
        self.assertFalse(railway_ledger.ready_for_epoch("b" * 32))
        railway_ledger.retain(ENTRY)
        self.append.assert_called_once()
        self.assertEqual(json.loads(self.append.call_args.args[1]), ENTRY)

    def test_authentication_length_and_entry_schema_precede_the_write(self):
        with patch.dict("os.environ", {"RAILWAY_STAGING_LEDGER_TOKEN": "0" * 43}):
            self.assertFalse(railway_ledger.ready_for_epoch(EPOCH))
            with self.assertRaises(OSError):
                railway_ledger.retain(ENTRY)
        for entry in ({"invalid": "entry"}, {**ENTRY, "excess": "x" * 2048}):
            with self.subTest(entry_keys=entry.keys()), self.assertRaises(OSError):
                railway_ledger.retain(entry)
        self.append.assert_not_called()

    def test_public_health_omits_ledger_epoch(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            connection.request("GET", "/health")
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(json.load(response), {"status": "ok"})
        finally:
            connection.close()

    def test_unavailable_ledger_blocks_account_deletion(self):
        from datetime import datetime, timezone

        from fastapi import HTTPException
        from backup_database import BackupError

        self.append.side_effect = BackupError("fictional private failure")
        with self.assertRaises(HTTPException) as refusal:
            tombstones.retain_deletion_intent("google", "fictional", datetime(2026, 12, 23, tzinfo=timezone.utc))
        self.assertEqual(refusal.exception.status_code, 503)
        self.assertNotIn("private failure", str(refusal.exception))

    def test_server_and_client_require_their_exact_staging_services(self):
        env = {**WEB_ENV, "RAILWAY_PROJECT_ID": server.PROJECT, "RAILWAY_SERVICE_ID": server.SERVICE,
               "RAILWAY_STAGING_BACKUP_TOKEN": BACKUP_TOKEN, "BACKUP_DESTINATION_ID": DESTINATION}
        self.assertEqual(server.config(env), (TOKEN, EPOCH, BACKUP_TOKEN, DESTINATION))
        with self.assertRaises(ValueError):
            server.config({**env, "RAILWAY_STAGING_BACKUP_TOKEN": TOKEN})
        for key in ("APP_ENV", "RAILWAY_ENVIRONMENT_ID", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID"):
            with self.subTest(scope=key), self.assertRaises(ValueError):
                server.config({**env, key: "other"})
        with patch.dict("os.environ", {"RAILWAY_SERVICE_ID": "other"}), patch.object(
            railway_ledger.http.client, "HTTPConnection",
        ) as call:
            self.assertFalse(railway_ledger.ready_for_epoch(EPOCH))
            call.assert_not_called()

    def test_production_server_requires_separate_exact_identity_and_tokens(self):
        env = {
            "APP_ENV": "production", "RAILWAY_PROJECT_ID": server.PRODUCTION_PROJECT,
            "RAILWAY_ENVIRONMENT_ID": server.PRODUCTION_ENVIRONMENT,
            "RAILWAY_SERVICE_ID": server.PRODUCTION_SERVICE,
            "RAILWAY_PRODUCTION_LEDGER_TOKEN": TOKEN,
            "RAILWAY_PRODUCTION_BACKUP_TOKEN": BACKUP_TOKEN,
            "BACKUP_DESTINATION_ID": DESTINATION, "RECOVERY_LEDGER_EPOCH": EPOCH,
        }
        self.assertEqual(server.config(env), (TOKEN, EPOCH, BACKUP_TOKEN, DESTINATION))
        for key in ("APP_ENV", "RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID", "RAILWAY_SERVICE_ID"):
            with self.subTest(scope=key), self.assertRaises(ValueError):
                server.config({**env, key: "wrong"})
        with self.assertRaises(ValueError):
            server.config({**env, "RAILWAY_PRODUCTION_BACKUP_TOKEN": TOKEN})
        with self.assertRaises(ValueError):
            server.config({**env, "RAILWAY_PRODUCTION_LEDGER_TOKEN": "",
                           "RAILWAY_STAGING_LEDGER_TOKEN": TOKEN})

    def test_only_backup_credential_anchors_in_the_selected_backup_destination(self):
        request = {"run_id": "20261224T100000Z", "destination_id": DESTINATION, "manifest_sha256": "a" * 64}
        for token, path, payload, status in (
            (TOKEN, "/anchor", request, 403), (BACKUP_TOKEN, "/append", ENTRY, 403),
            (BACKUP_TOKEN, "/anchor", {**request, "destination_id": "b" * 64}, 503),
            (BACKUP_TOKEN, "/anchor", {**request, "run_id": "unrelated"}, 503),
            (BACKUP_TOKEN, "/anchor", request, 200),
        ):
            with self.subTest(path=path, status=status):
                connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
                try:
                    connection.request("POST", path, json.dumps(payload), {"Authorization": f"Bearer {token}"})
                    response = connection.getresponse()
                    self.assertEqual(response.status, status)
                    self.assertEqual(response.read(), b"ok\n" if status == 200 else b"")
                finally:
                    connection.close()
        self.append.assert_called_once_with(f"backups/{DESTINATION}/20261224T100000Z", b"a" * 64)

    def test_backup_client_anchors_the_exact_manifest_and_refuses_a_failed_ack(self):
        settings = {"account_id": "a" * 32, "bucket": "fixture-backups", "recipient": "age1" + "a" * 58,
                    "environment": "staging"}
        run = "20261224T100000Z"
        manifest = b'{"fixture": "these exact bytes are anchored"}\n'
        with patch.object(backup_worker.archive, "destination_id", return_value=DESTINATION):
            backup_worker.anchor_run({"RAILWAY_STAGING_BACKUP_TOKEN": BACKUP_TOKEN}, run, settings, manifest)
            self.append.assert_called_once_with(f"backups/{DESTINATION}/{run}", hashlib.sha256(manifest).hexdigest().encode())
            with self.assertRaises(backup_worker.backup.BackupError):
                backup_worker.anchor_run({"RAILWAY_STAGING_BACKUP_TOKEN": TOKEN}, run, settings, manifest)
            self.append.assert_called_once()
            self.append.side_effect = backup_worker.backup.BackupError("private writer unavailable")
            with self.assertRaises(backup_worker.backup.BackupError):
                backup_worker.anchor_run({"RAILWAY_STAGING_BACKUP_TOKEN": BACKUP_TOKEN}, run, settings, manifest)

    def test_running_ledger_enforces_epoch_only_for_production(self):
        request = {"run_id": "20261224T100000Z", "destination_id": DESTINATION,
                   "manifest_sha256": "a" * 64}
        for environment in ("staging", "production"):
            with self.subTest(environment=environment):
                ledger = Mock()
                listener = Mock(return_value=nullcontext(Mock()))
                with (patch.dict("os.environ", {"APP_ENV": environment}),
                      patch.object(server, "config", return_value=(TOKEN, EPOCH, BACKUP_TOKEN, DESTINATION)),
                      patch.object(server.Ledger, "configured", return_value=ledger),
                      patch.object(server, "PrivateServer", listener)):
                    server.main()
                ledger.append.assert_called_once_with("railway-ready", f"{environment}-append-v1".encode())
                ledger.reset_mock()

                with HTTPServer(("127.0.0.1", 0), listener.call_args.args[1]) as http_server:
                    thread = threading.Thread(target=http_server.serve_forever, kwargs={"poll_interval": 0.05})
                    thread.start()
                    try:
                        production = environment == "production"
                        for fields, wanted in (
                            ({"ledger_epoch": "b" * 32}, 503),
                            ({}, 503 if production else 200),
                            ({"ledger_epoch": EPOCH}, 200 if production else 503),
                        ):
                            with self.subTest(fields=fields):
                                ledger.append.reset_mock()
                                connection = http.client.HTTPConnection("127.0.0.1", http_server.server_port, timeout=3)
                                try:
                                    connection.request(
                                        "POST", "/anchor", json.dumps({**request, **fields}),
                                        {"Authorization": f"Bearer {BACKUP_TOKEN}"},
                                    )
                                    response = connection.getresponse()
                                    self.assertEqual(response.status, wanted)
                                    response.read()
                                finally:
                                    connection.close()
                                if wanted == 200:
                                    ledger.append.assert_called_once_with(
                                        f"backups/{DESTINATION}/20261224T100000Z", b"a" * 64,
                                    )
                                else:
                                    ledger.append.assert_not_called()
                    finally:
                        http_server.shutdown()
                        thread.join()
