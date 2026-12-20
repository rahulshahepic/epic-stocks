"""Host cleanup tests using only temporary metadata and a fake Docker CLI."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("redis_cache_cleanup", ROOT / "ops/redis_cache_cleanup.py")
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)

CACHE = "a" * 64
ORPHAN = "b" * 64
ATTACHED = "c" * 64
OTHER = "d" * 64
CID = "e" * 64


class RedisCleanupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.pending = self.root / "pending.json"
        self.calls = []
        self.mounts = [{"Destination": "/data", "Type": "volume", "Name": CACHE, "Driver": "local"}]
        self.tmpfs = {}
        self.live_config = "true"
        self.local = {CACHE, ORPHAN, ATTACHED, OTHER, "pg_data", "caddy_appdata"}
        self.detached = {CACHE, ORPHAN, OTHER}
        self.fail_rm = False
        for name in (CACHE, ORPHAN, ATTACHED, OTHER):
            (self.root / "volumes" / name / "_data").mkdir(parents=True)
        self.patch = patch.object(cleanup, "docker", self.fake_docker)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def fake_docker(self, *args):
        self.calls.append(args)
        if args[:2] == ("compose", "ps"):
            return CID
        if args[0] == "inspect":
            return json.dumps(self.mounts) + "|" + json.dumps(self.tmpfs)
        if args[:2] == ("volume", "ls"):
            return "\n".join(sorted(self.detached if "dangling=true" in args else self.local))
        if args[:2] == ("volume", "inspect"):
            name = args[2]
            return json.dumps([{"Name": name, "Driver": "local", "Options": None,
                                "Mountpoint": str(self.root / "volumes" / name / "_data")}])
        if args[:2] == ("volume", "rm"):
            if self.fail_rm or args[2] not in self.detached:
                raise cleanup.AuditError("operation unavailable")
            self.local.remove(args[2])
            self.detached.remove(args[2])
            return args[2]
        if args[:2] == ("compose", "exec"):
            return self.live_config
        if args[0] == "info":
            return str(self.root)
        raise AssertionError(args)

    def set_ephemeral(self):
        self.mounts = []
        self.tmpfs = {"/data": ""}

    def test_captured_volume_only_and_unknown_legacy_is_measured_not_removed(self):
        cleanup.capture(self.pending)
        self.assertEqual(json.loads(self.pending.read_text()), [CACHE])
        self.assertEqual(self.pending.stat().st_mode & 0o777, 0o600)
        self.set_ephemeral()
        (self.root / "volumes" / ORPHAN / "_data" / "dump.rdb").write_bytes(b"fictional")
        (self.root / "volumes" / OTHER / "_data" / "other-data").write_bytes(b"unrelated")
        result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["removed_captured_cache_volumes"], 1)
        self.assertEqual(result["active_persistent_volume_bytes"], 0)
        self.assertEqual(result["unattributed_legacy_candidate_volumes"], 1)
        self.assertEqual(result["unattributed_legacy_snapshot_bytes"], 9)
        self.assertGreaterEqual(result["elapsed_ms"], 0)
        self.assertEqual([c for c in self.calls if c[:2] == ("volume", "rm")],
                         [("volume", "rm", CACHE)])
        self.assertTrue({ORPHAN, OTHER, ATTACHED, "pg_data", "caddy_appdata"} <= self.local)
        self.assertEqual(json.loads(self.pending.read_text()), [])
        self.assertNotIn(ORPHAN, json.dumps(result))

    def test_staging_legacy_removes_only_detached_single_snapshots(self):
        self.set_ephemeral()
        for name in (CACHE, ORPHAN, ATTACHED, OTHER):
            (self.root / "volumes" / name / "_data" / "dump.rdb").write_bytes(b"synthetic")
        (self.root / "volumes" / ORPHAN / "_data" / "private").write_bytes(b"synthetic")
        (self.root / "volumes" / OTHER / "_data" / "dump.rdb").unlink()
        (self.root / "volumes" / OTHER / "_data" / "dump.rdb").symlink_to(
            self.root / "volumes" / ATTACHED / "_data" / "dump.rdb")
        result = cleanup.assess(self.pending, "staging", "f" * 40, staging_legacy=True)
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual([call for call in self.calls if call[:2] == ("volume", "rm")],
                         [("volume", "rm", CACHE)])
        self.assertTrue({ORPHAN, OTHER, ATTACHED, "pg_data", "caddy_appdata"} <= self.local)

    def test_staging_legacy_can_verify_and_never_runs_in_production(self):
        self.set_ephemeral()
        (self.root / "volumes" / CACHE / "_data" / "dump.rdb").write_bytes(b"synthetic")
        with self.assertRaises(cleanup.AuditError):
            cleanup.assess(self.pending, "production", "f" * 40, staging_legacy=True)
        self.assertIn(CACHE, self.local)
        self.live_config = "false"
        cleanup.assess(self.pending, "staging", "f" * 40, staging_legacy=True)
        self.assertIn(CACHE, self.local)
        self.live_config = "true"
        for _ in range(2):
            self.assertEqual(cleanup.assess(self.pending, "staging", "f" * 40,
                                            staging_legacy=True)["state"], "verified")
        self.assertNotIn(CACHE, self.local)

    def test_production_cleanup_requires_exact_approved_inventory_and_environment(self):
        self.set_ephemeral()
        (self.root / "volumes" / CACHE / "_data" / "dump.rdb").write_bytes(b"synthetic")
        with self.assertRaises(cleanup.AuditError):
            cleanup.assess(self.pending, "staging", "f" * 40, production_legacy=(1, 9))
        result = cleanup.assess(self.pending, "production", "f" * 40, production_legacy=(1, 8))
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["cleanup_failures"], 1)
        self.assertIn(CACHE, self.local)
        result = cleanup.assess(self.pending, "production", "f" * 40, production_legacy=(1, 9))
        self.assertEqual(result["state"], "verified")
        self.assertEqual(result["unattributed_legacy_candidate_volumes"], 0)
        self.assertEqual([c for c in self.calls if c[:2] == ("volume", "rm")], [("volume", "rm", CACHE)])
        self.assertTrue({ORPHAN, OTHER, ATTACHED, "pg_data", "caddy_appdata"} <= self.local)

    def test_production_cleanup_preflights_entire_batch_before_removal(self):
        self.set_ephemeral()
        for name in (CACHE, ORPHAN):
            (self.root / "volumes" / name / "_data" / "dump.rdb").write_bytes(b"synthetic")
        (self.root / "volumes" / ORPHAN / "_data" / "unrelated").write_bytes(b"keep")
        result = cleanup.assess(self.pending, "production", "f" * 40, production_legacy=(2, 18))
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["cleanup_failures"], 1)
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))
        self.assertTrue({CACHE, ORPHAN} <= self.local)

    def test_production_cleanup_refuses_uninspectable_inventory_and_unsafe_runtime(self):
        self.set_ephemeral()
        (self.root / "volumes" / CACHE / "_data" / "dump.rdb").write_bytes(b"synthetic")
        (self.root / "volumes" / ORPHAN / "_data").rmdir()
        result = cleanup.assess(self.pending, "production", "f" * 40, production_legacy=(1, 9))
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["uninspectable_volumes"], 1)
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))
        self.live_config = "false"
        cleanup.assess(self.pending, "production", "f" * 40, production_legacy=(1, 9))
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))

    def test_default_production_and_modified_candidate_never_remove_legacy(self):
        self.set_ephemeral()
        snapshot = self.root / "volumes" / CACHE / "_data" / "dump.rdb"
        snapshot.write_bytes(b"synthetic")
        result = cleanup.assess(self.pending, "production", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertIn(CACHE, self.local)
        identity = cleanup.production_snapshot_identity
        def changed_identity(name, directory):
            result = identity(name, directory)
            snapshot.write_bytes(b"changed snapshot")
            return result
        with patch.object(cleanup, "production_snapshot_identity", side_effect=changed_identity):
            result = cleanup.assess(self.pending, "production", "f" * 40, production_legacy=(1, 9))
        self.assertEqual(result["state"], "attention_required")
        self.assertIn(CACHE, self.local)
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))

    def test_production_cleanup_rejects_application_labeled_volume(self):
        self.set_ephemeral()
        (self.root / "volumes" / CACHE / "_data" / "dump.rdb").write_bytes(b"synthetic")
        def docker_with_label(*args):
            output = self.fake_docker(*args)
            if args[:2] == ("volume", "inspect"):
                data = json.loads(output)
                data[0]["Labels"] = {"com.docker.compose.project": "another-app"}
                return json.dumps(data)
            return output
        with patch.object(cleanup, "docker", side_effect=docker_with_label):
            result = cleanup.assess(self.pending, "production", "f" * 40, production_legacy=(1, 9))
        self.assertEqual(result["state"], "attention_required")
        self.assertIn(CACHE, self.local)
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))

    def test_production_cleanup_cli_refuses_wrong_environment_and_fails_incomplete_run(self):
        self.set_ephemeral()
        (self.root / "volumes" / CACHE / "_data" / "dump.rdb").write_bytes(b"synthetic")
        status = self.root / "redis-cache.json"
        args = ["cleanup", "verify", str(self.pending), "--environment", "production", "--commit", "f" * 40,
                "--remove-production-legacy", "1", "8"]
        with patch.object(cleanup, "STATUS", status), patch("sys.argv", args), patch("builtins.print"):
            self.assertEqual(cleanup.main(), 1)
        self.assertEqual(json.loads(status.read_text())["state"], "attention_required")
        args[4] = "staging"
        with patch("sys.argv", args), self.assertRaises(SystemExit), patch("sys.stderr"):
            cleanup.main()
        self.assertIn(CACHE, self.local)

    def test_zero_candidate_inventory_verifies_and_is_idempotent(self):
        cleanup.capture(self.pending)
        self.set_ephemeral()
        first = cleanup.assess(self.pending, "staging", "f" * 40)
        second = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(first["state"], "verified")
        self.assertEqual(second["state"], "verified")
        self.assertEqual(second["removed_captured_cache_volumes"], 0)
        self.assertEqual(second["unattributed_legacy_snapshot_bytes"], 0)

    def test_failed_or_interrupted_cleanup_retains_capture(self):
        cleanup.capture(self.pending)
        self.set_ephemeral()
        cleanup.capture(self.pending)  # Host restarted; pending identity survives.
        self.fail_rm = True
        failed = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(failed["state"], "attention_required")
        self.assertEqual(failed["cleanup_failures"], 1)
        self.assertEqual(json.loads(self.pending.read_text()), [CACHE])
        self.fail_rm = False
        self.assertEqual(cleanup.assess(self.pending, "staging", "f" * 40)["state"], "verified")

    def test_bad_runtime_or_unexpected_mount_never_removes_anything(self):
        cleanup.capture(self.pending)
        self.set_ephemeral()
        self.live_config = "false"
        result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertIsNone(result["active_persistent_volume_bytes"])
        self.assertTrue(CACHE in self.local)
        self.mounts = [{"Destination": "/data", "Type": "bind", "Source": "/unrelated"}]
        with self.assertRaises(cleanup.AuditError):
            cleanup.capture(self.pending)
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))

    def test_empty_inventory_does_not_require_docker_root(self):
        self.set_ephemeral()
        self.detached = {"unrelated_named_volume"}
        result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "verified")
        self.assertEqual(result["detached_anonymous_volumes_checked"], 0)
        self.assertNotIn(("info", "--format", "{{.DockerRootDir}}"), self.calls)

    def test_inventory_bound_reports_reason_and_leaves_counts_unknown(self):
        self.set_ephemeral()
        with patch.object(cleanup, "MAX_INVENTORY_VOLUMES", 1):
            result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["inventory_failure"], "volume_limit_exceeded")
        self.assertIsNone(result["detached_anonymous_volumes_checked"])
        self.assertIsNone(result["unattributed_legacy_snapshot_bytes"])
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))

    def test_large_read_only_inventory_does_not_expand_removal_authority(self):
        self.set_ephemeral()
        names = {f"{i:064x}" for i in range(513)}
        self.local.update(names)
        self.detached.update(names)
        for name in names:
            (self.root / "volumes" / name / "_data").mkdir(parents=True)
        (self.root / "volumes" / OTHER / "_data" / "dump.rdb").write_bytes(b"fixture")
        result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["detached_anonymous_volumes_checked"], len(self.detached))
        self.assertEqual(result["unattributed_legacy_candidate_volumes"], 1)
        self.assertEqual(result["unattributed_legacy_snapshot_bytes"], 7)
        self.assertIsNone(result["inventory_failure"])
        self.assertEqual(result["uninspectable_volumes"], 0)
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))
        self.pending.write_text(json.dumps(sorted(names)))
        with self.assertRaises(cleanup.AuditError):
            cleanup.pending(self.pending)

    def test_inventory_time_limit_reports_no_partial_counts(self):
        self.set_ephemeral()
        with patch.object(cleanup, "MAX_INVENTORY_SECONDS", 0):
            result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["inventory_failure"], "inventory_time_limit_exceeded")
        for key in ("detached_anonymous_volumes_checked", "unattributed_legacy_candidate_volumes",
                    "unattributed_legacy_snapshot_bytes", "uninspectable_volumes"):
            self.assertIsNone(result[key])
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))

    def test_inventory_docker_root_failure_is_redacted(self):
        self.set_ephemeral()
        fake_root = self.root / "fictional-private-path"
        with patch.object(cleanup, "docker", side_effect=lambda *args: (
            str(fake_root) if args[0] == "info" else self.fake_docker(*args)
        )):
            result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["inventory_failure"], "docker_root_unavailable")
        self.assertIsNone(result["uninspectable_volumes"])
        self.assertNotIn(str(fake_root), json.dumps(result))

    def test_inventory_listing_failure_is_redacted_after_captured_cleanup(self):
        self.set_ephemeral()
        def fail_listing(*args):
            if args[0] == "volume":
                raise cleanup.AuditError("fictional private error")
            return self.fake_docker(*args)

        with (
            patch.object(cleanup, "remove_captured", return_value=(1, 0)),
            patch.object(cleanup, "docker", side_effect=fail_listing),
        ):
            result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["removed_captured_cache_volumes"], 1)
        self.assertEqual(result["inventory_failure"], "volume_list_unavailable")
        self.assertIsNone(result["unattributed_legacy_candidate_volumes"])
        self.assertNotIn("fictional private error", json.dumps(result))

    def test_missing_inventory_is_not_clean(self):
        cleanup.capture(self.pending)
        self.set_ephemeral()
        (self.root / "volumes" / ORPHAN / "_data").rmdir()
        result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["state"], "attention_required")
        self.assertEqual(result["uninspectable_volumes"], 1)

    def test_attached_volume_is_preserved(self):
        cleanup.capture(self.pending)
        self.set_ephemeral()
        self.detached.remove(CACHE)
        result = cleanup.assess(self.pending, "staging", "f" * 40)
        self.assertEqual(result["cleanup_failures"], 1)
        self.assertEqual(result["state"], "attention_required")
        self.assertIn(CACHE, self.local)
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))


    def test_verify_creates_missing_diagnostics_directory(self):
        cleanup.capture(self.pending)
        self.set_ephemeral()
        status = self.root / "missing-diagnostics" / "redis-cache.json"
        with patch.object(cleanup, "STATUS", status), patch("sys.argv", [
            "redis_cache_cleanup.py", "verify", str(self.pending),
            "--environment", "staging", "--commit", "f" * 40,
        ]), patch("builtins.print"):
            self.assertEqual(cleanup.main(), 0)
        self.assertEqual(json.loads(status.read_text())["state"], "verified")

    def test_verify_reports_publication_failure_without_traceback(self):
        cleanup.capture(self.pending)
        self.set_ephemeral()
        # Simulate a diagnostics destination that cannot be created.
        blocked = self.root / "not-a-directory"
        blocked.write_text("fictional")
        status = blocked / "redis-cache.json"
        with patch.object(cleanup, "STATUS", status), patch("sys.argv", [
            "redis_cache_cleanup.py", "verify", str(self.pending),
            "--environment", "staging", "--commit", "f" * 40,
        ]), patch("builtins.print") as report:
            self.assertEqual(cleanup.main(), 1)
        self.assertTrue(any("publication failed" in str(call) for call in report.call_args_list))
        self.assertFalse(any('"state": "verified"' in str(call) for call in report.call_args_list))
        self.assertFalse(status.exists())

if __name__ == "__main__":
    unittest.main()
