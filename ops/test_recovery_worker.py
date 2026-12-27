"""Local and CI regression tests for the sealed host handoff; no real data."""
import base64
import json
from http.client import HTTPException
from xml.etree.ElementTree import ParseError
import os
import runpy
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import Mock, patch

import recovery_worker as worker_module

from recovery_worker import new_challenge, open_identity, process, rsa_label, Refusal, atomic_json
from services.backup_protocol import destination_id, revision
from services.recovery_protocol import STATUS, REQUEST, VERSION, fixture_destination, safe_status, validate_request
from services import recovery_admin

IDENTITY = b"AGE-SECRET-KEY-1" + b"A" * 58
ENVIRONMENT = "staging"
RUN = "20261220T031700Z"
TARGET = "a" * 64


def seal(challenge, root, run=RUN, destination=TARGET, environment=ENVIRONMENT, *, fixture=False):
    public = root / "public.der"
    public.write_bytes(base64.b64decode(challenge["public_key"]))
    request = {"version": 1, "environment": environment, "run_id": run,
               "destination_id": destination, "challenge_id": challenge["id"]}
    if fixture:
        request["source"] = "fixture"
    sealed = subprocess.run(["openssl", "pkeyutl", "-encrypt", "-pubin", "-keyform", "DER",
                            "-inkey", str(public), "-pkeyopt", "rsa_padding_mode:oaep",
                            "-pkeyopt", "rsa_oaep_md:sha256", "-pkeyopt", "rsa_mgf1_md:sha256",
                            "-pkeyopt", "rsa_oaep_label:" + rsa_label(request).hex()],
                            input=IDENTITY, capture_output=True, check=True).stdout
    return {**request, "sealed_identity": base64.b64encode(sealed).decode("ascii")}


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.controls = self.root / "controls"
        self.controls.mkdir()
        self.private = self.root / "private"
        self.public = self.root / STATUS
        self.clock = datetime(2026, 12, 20, 4, tzinfo=timezone.utc)
        self.calls = []

    def execute(self):
        def action(request, identity, controls, env, scratch, report):
            self.assertEqual(identity, IDENTITY + b"\n")
            self.assertEqual(request["run_id"], RUN)
            self.calls.append(request["challenge_id"])
            report("restoring")
            report("verifying")
        process(ENVIRONMENT, controls=self.controls, directory=self.private, public=self.public,
                env={}, clock=lambda: self.clock, action=action)
        return json.loads(self.public.read_text())

    def test_script_and_imported_worker_share_refusal_type(self):
        script = runpy.run_path(worker_module.__file__)
        self.assertIs(script['Refusal'], Refusal)

    def test_worker_accepts_sealed_exact_run_once_and_reports_result(self):
        first = self.execute()
        challenge = first["challenge"]
        request = seal(challenge, self.root)
        atomic_json(self.controls / REQUEST, request)
        result = self.execute()
        self.assertEqual(result["job"]["state"], "succeeded")
        self.assertEqual(result["job"]["id"], challenge["id"])
        self.assertNotEqual(result["challenge"]["id"], challenge["id"])
        self.assertEqual(self.calls, [challenge["id"]])
        self.assertNotIn(request["sealed_identity"], self.public.read_text())
        self.assertNotIn(IDENTITY.decode(), self.public.read_text())
        self.assertEqual(self.execute()["job"], result["job"])
        self.assertEqual(self.calls, [challenge["id"]])

    def test_sealed_envelope_is_bound_to_exact_coordinates(self):
        key = self.root / "key.pem"
        challenge = new_challenge(key, self.clock)
        request = seal(challenge, self.root)
        with self.assertRaises(Refusal):
            open_identity(key, {**request, "run_id": "20261219T031700Z"})
        self.assertFalse(key.exists())

    def test_expired_key_never_reaches_candidate(self):
        challenge = self.execute()["challenge"]
        atomic_json(self.controls / REQUEST, seal(challenge, self.root))
        self.clock += timedelta(minutes=11)
        actual = self.execute()
        self.assertEqual(actual["job"]["error"], "expired")
        self.assertEqual(self.calls, [])

    def test_wrong_environment_or_plaintext_input_refused(self):
        challenge = self.execute()["challenge"]
        request = seal(challenge, self.root)
        for bad in ({**request, "environment": "production"}, {**request, "sealed_identity": IDENTITY.decode()},
                    {**request, "run_id": "../other"}, {**request, "command": "not allowed"}):
            with self.assertRaises(ValueError):
                validate_request(bad, ENVIRONMENT)
        atomic_json(self.controls / REQUEST, {**request, "environment": "production"})
        self.assertIsNone(self.execute()["job"])
        self.assertEqual(self.calls, [])

    def test_fictional_inventory_queues_sealed_test_only_in_staging(self):
        self.clock = datetime.now(timezone.utc)
        settings = {"environment": "staging", "bucket": "staging-fixture", "enabled": True}
        inventory = {"runs": [RUN], "destination_id": fixture_destination(settings),
                     "observed_at_utc": self.clock.isoformat(), "truncated": False}
        with patch.object(worker_module, "fixture_inventory", return_value=inventory):
            challenge = self.execute()["challenge"]
            request = seal(challenge, self.root, destination=inventory["destination_id"], fixture=True)
            with patch.dict(os.environ, {"APP_ENV": "staging", "BACKUP_SETTINGS_DIR": str(self.controls),
                                         "DIAGNOSTICS_HOST_FILE": str(self.root / "host.json")}), \
                 patch.object(recovery_admin.backup_admin, "status", return_value={
                     "settings": settings, "restore_inventory": None, "controls_available": True,
                 }):
                self.assertEqual(recovery_admin.status()["fixture_inventory"], inventory)
                for invalid in ({**request, "mode": "recover"}, {**request, "destination_id": TARGET},
                                {**request, "run_id": "20261220T031701Z"}):
                    with self.assertRaises(ValueError):
                        recovery_admin.request_test(invalid)
                self.assertEqual(recovery_admin.request_test(request)["run_id"], RUN)
            with self.assertRaises(ValueError):
                validate_request({**request, "environment": "production"}, "production")
            result = self.execute()["job"]
            self.assertEqual((result["state"], result["source"], result["mode"]),
                             ("succeeded", "fixture", "test"))
            self.assertEqual(self.calls, [challenge["id"]])

    def test_fixture_inventory_cache_and_refusal(self):
        current = {"environment": "staging", "bucket": "staging-fixture"}
        older = "20261219T031700Z"
        with patch.object(worker_module, "storage", return_value=(current, {})) as storage, \
             patch.object(worker_module, "FixtureStore"), \
             patch.object(worker_module.backup, "complete_runs", return_value=[RUN, older]) as listing:
            self.assertIsNone(worker_module.fixture_inventory("production", self.controls, {}, self.clock, None))
            storage.assert_not_called()
            first = worker_module.fixture_inventory("staging", self.controls, {}, self.clock, None)
            self.assertEqual(first["runs"], [RUN])
            self.assertEqual(first["destination_id"], fixture_destination(current))
            self.assertFalse(first["truncated"])
            second = worker_module.fixture_inventory("staging", self.controls, {},
                                                     self.clock + timedelta(minutes=4), first)
            self.assertEqual(second, first)
            listing.assert_called_once()
            rotated = {**current, "bucket": "staging-other"}
            storage.return_value = (rotated, {})
            third = worker_module.fixture_inventory("staging", self.controls, {},
                                                    self.clock + timedelta(minutes=4), second)
            self.assertEqual(third["destination_id"], fixture_destination(rotated))
            for error in (worker_module.backup.BackupError("storage"), ParseError("bad listing"), HTTPException()):
                listing.side_effect = error
                self.assertIsNone(worker_module.fixture_inventory("staging", self.controls, {},
                                                                  self.clock + timedelta(minutes=9), second))

    def test_expired_inventory_cannot_queue_but_existing_job_stays_visible(self):
        clock = datetime.now(timezone.utc)
        settings = {"environment": "staging", "bucket": "staging-fixture", "enabled": True}
        target = fixture_destination(settings)
        inventory = {"destination_id": target, "observed_at_utc": (clock - timedelta(minutes=7)).isoformat(),
                     "runs": [RUN], "truncated": False}
        job = {"id": "b" * 32, "run_id": RUN, "destination_id": target, "state": "verifying",
               "error": None, "source": "fixture", "updated_at": clock.isoformat()}
        value = {"environment": "staging", "version": VERSION, "collected_at": clock.isoformat(),
                 "fixture_inventory": inventory, "job": job}
        self.assertIsNone(safe_status(value, "staging", clock)["fixture_inventory"])
        fresh = {**inventory, "observed_at_utc": clock.isoformat()}
        production = {**value, "environment": "production", "fixture_inventory": fresh}
        self.assertIsNone(safe_status(production, "production", clock)["fixture_inventory"])
        atomic_json(self.public, value)
        with patch.dict(os.environ, {"APP_ENV": "staging", "DIAGNOSTICS_HOST_FILE": str(self.root / "host.json")}), \
             patch.object(recovery_admin.backup_admin, "status", return_value={
                 "settings": settings, "restore_inventory": None, "controls_available": True,
             }) as diagnostics:
            status = recovery_admin.status()
            self.assertIsNone(status["fixture_inventory"])
            self.assertEqual(status["worker"]["job"]["id"], job["id"])
            diagnostics.return_value["settings"] = {**settings, "bucket": "staging-other"}
            self.assertIsNone(recovery_admin.status()["worker"]["job"])

    def test_fixture_worker_is_confined_to_its_namespace(self):
        settings = {"environment": "staging", "bucket": "staging-fixture", "enabled": True}
        cfg = {"bucket": "staging-fixture", "endpoint": "https://example.invalid",
               "access_key": "fictional", "secret_key": "fictional"}
        request = {"source": "fixture", "environment": "staging", "run_id": RUN,
                   "challenge_id": "a" * 32, "destination_id": fixture_destination(settings)}
        expected = f"recovery-fixtures/{request['destination_id']}/staging/{RUN}/"
        report = Mock()
        with patch.object(worker_module, "storage", return_value=(settings, cfg)) as storage, \
             patch.object(worker_module.shutil, "disk_usage", return_value=Mock(free=2**34)), \
             patch.object(worker_module.RecoveryStore, "list", return_value=[
                 expected + "manifest.json", expected + "database.dump.age", expected + "secrets.tar.age",
                 f"staging/{RUN}/manifest.json",
             ]) as listing, \
             patch.object(worker_module.backup, "fetch") as fetch, \
             patch.object(worker_module, "isolated_test") as restore:
            for invalid in ({**request, "environment": "production"}, {**request, "mode": "recover"}):
                with self.assertRaises(Refusal):
                    worker_module.perform(invalid, IDENTITY, self.controls, {}, self.root, report)
            storage.assert_not_called()
            worker_module.perform(request, IDENTITY, self.controls, {}, self.root, report)
            listing.assert_called_once_with(expected.removesuffix(RUN + "/"))
            store = fetch.call_args.args[0]
            self.assertEqual(store._key(f"staging/{RUN}/manifest.json"), expected + "manifest.json")
            with self.assertRaises(Refusal):
                store.delete(f"production/{RUN}/manifest.json")
            self.assertIsNone(restore.call_args.kwargs["prepare"])

    def test_admin_accepts_only_bound_inventory_and_single_use(self):
        self.clock = datetime.now(timezone.utc)
        run = (self.clock - timedelta(hours=1)).strftime("%Y%m%dT%H%M%SZ")
        settings = {"version": 1, "environment": ENVIRONMENT, "enabled": True,
                    "account_id": "a"*32, "bucket": "fixture-backups",
                    "recipient": "age1"+"q"*58, "retention_days": 30}
        target = destination_id(settings)
        snapshot = self.root / "host.json"
        snapshot.write_text(json.dumps({"environment": ENVIRONMENT, "collected_at_utc": self.clock.isoformat(),
            "backup": {"environment": ENVIRONMENT, "last_result": "success", "last_success_utc": self.clock.isoformat(),
            "last_success_run": run, "backup_destination_id": target, "settings": settings,
            "settings_revision": revision(settings), "inventory": {"observed_at_utc": self.clock.isoformat(),
            "destination_id": target, "runs": [run], "truncated": False}}}))
        challenge = self.execute()["challenge"]
        request = seal(challenge, self.root, run=run, destination=target)
        with patch.dict(os.environ, {"APP_ENV": ENVIRONMENT, "BACKUP_SETTINGS_DIR": str(self.controls),
                                    "DIAGNOSTICS_HOST_FILE": str(snapshot)}):
            self.assertEqual(recovery_admin.status()["worker"]["challenge"], challenge)
            with self.assertRaises(ValueError):
                recovery_admin.request_test({**request, "destination_id": TARGET})
            result = recovery_admin.request_test(request)
            self.assertEqual(result["job_id"], challenge["id"])
            with self.assertRaises(FileExistsError):
                recovery_admin.request_test(request)
            self.assertNotIn(IDENTITY.decode(), (self.controls / REQUEST).read_text())


if __name__ == "__main__":
    unittest.main()
