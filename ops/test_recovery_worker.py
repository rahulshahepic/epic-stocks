"""Local and CI regression tests for the sealed host handoff; no real data."""
import base64
import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from recovery_worker import new_challenge, open_identity, process, rsa_label, Refusal, atomic_json
from services.backup_protocol import destination_id, revision
from services.recovery_protocol import STATUS, REQUEST, safe_status, validate_request
from services import recovery_admin

IDENTITY = b"AGE-SECRET-KEY-1" + b"A" * 58
ENVIRONMENT = "staging"
RUN = "20261220T031700Z"
TARGET = "a" * 64


def seal(challenge, root, run=RUN, destination=TARGET, environment=ENVIRONMENT):
    public = root / "public.der"
    public.write_bytes(base64.b64decode(challenge["public_key"]))
    request = {"version": 1, "environment": environment, "run_id": run,
               "destination_id": destination, "challenge_id": challenge["id"]}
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
