"""Round-trip the Railway key archive through the actual host recovery reader."""
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

import railway_production_backup
import railway_staging_backup as worker
from backup_database import encrypted_dump, fetch
from recovery_worker import recovered_key


@unittest.skipUnless(shutil.which("age") and shutil.which("age-keygen"), "requires age and age-keygen")
class RailwayRecoveryArchiveTests(unittest.TestCase):
    def test_encrypted_key_archive_can_be_read_by_the_real_recovery_worker(self):
        env = {"JWT_SECRET": "a" * 32, "KEY_ENCRYPTION_KEY": "b" * 64}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary)
            identity = subprocess.run(["age-keygen"], capture_output=True, check=True).stdout
            recipient = subprocess.run(["age-keygen", "-y"], input=identity, capture_output=True,
                                       check=True).stdout.decode().strip()
            ciphertext, _ = worker.archive.secret_archive(recipient, env)
            (path / "secrets.tar.age").write_bytes(ciphertext)
            self.assertEqual(recovered_key(path, identity), env["KEY_ENCRYPTION_KEY"].encode())

    @unittest.skipUnless(os.environ.get("RUN_RAILWAY_PG18_DRILL") == "1", "requires isolated PostgreSQL 18 container")
    def test_railway_archive_restores_with_postgresql_18(self):
        for job, environment, database in (
            (worker, "staging", "epic_stocks_rehearsal_197_2"),
            (railway_production_backup, "production", "vesting"),
        ):
            with self.subTest(environment=environment):
                self.assert_restores(job, environment, database)

    def assert_restores(self, job, environment, database):
        # The previous CI step loads this tagged image into Docker. BuildKit may
        # leave its untagged postgres base in the build cache only.
        started = subprocess.run(["docker", "run", "--detach", "--rm", "--pull", "never", "--network", "none",
                                  "--user", "root", "--entrypoint", "/usr/local/bin/docker-entrypoint.sh",
                                  "-e", "POSTGRES_HOST_AUTH_METHOD=trust", f"{environment}-r2-backup:check", "postgres"],
                                 capture_output=True, text=True)
        self.assertEqual(started.returncode, 0, started.stderr)
        container = started.stdout.strip()
        self.addCleanup(subprocess.run, ["docker", "rm", "-f", "-v", container], capture_output=True)
        pg = ["docker", "exec", "-i", "-u", "postgres", container]
        for _ in range(45):
            # The entrypoint may briefly start a socket-only initialization server.
            if subprocess.run([*pg, "pg_isready", "-h", "127.0.0.1"], capture_output=True).returncode == 0:
                break
            time.sleep(1)
        else:
            self.fail("Isolated PostgreSQL 18 did not start")
        subprocess.run([*pg, "createdb", database], check=True, capture_output=True)
        subprocess.run([*pg, "psql", "-v", "ON_ERROR_STOP=1", "-d", database], check=True, capture_output=True,
                       input=b"CREATE TABLE oauth_grants (id integer PRIMARY KEY); INSERT INTO oauth_grants VALUES (7);")

        def dump(command, recipient, path, **_):
            return encrypted_dump([*pg, *command], recipient, path)

        store = Mock()
        objects = {}

        def put(method, key, *, body, **_options):
            self.assertEqual(method, "PUT")
            self.assertNotIn(key, objects)
            objects[key] = body.read() if hasattr(body, "read") else body
            return None, None, Mock()

        store._request.side_effect = put
        store.verify.side_effect = lambda key, length: self.assertEqual(len(objects[key]), length)
        store.list.side_effect = lambda prefix: [key for key in objects if key.startswith(prefix)]
        store.download.side_effect = lambda key, target: target.write_bytes(objects[key])
        identity = subprocess.run(["age-keygen"], capture_output=True, check=True).stdout
        recipient = subprocess.run(["age-keygen", "-y"], input=identity, capture_output=True,
                                   check=True).stdout.decode().strip()
        token_prefix = f"RAILWAY_{environment.upper()}_BACKUP_"
        env = {
            "APP_ENV": environment, "RAILWAY_PROJECT_ID": job.PROJECT, "RAILWAY_ENVIRONMENT_ID": job.ENVIRONMENT,
            "RAILWAY_SERVICE_ID": job.SERVICE, "RAILWAY_GIT_COMMIT_SHA": "a" * 40,
            token_prefix + "TOKEN": "x" * 43, token_prefix + "ENABLED": "1", "RECOVERY_LEDGER_EPOCH": "e" * 32,
            "BACKUP_R2_ACCOUNT_ID": "a" * 32, "BACKUP_BUCKET": "fixture-backups", "BACKUP_AGE_RECIPIENT": recipient,
            "BACKUP_ACCESS_KEY_ID": "fixture-id", "BACKUP_SECRET_ACCESS_KEY": "fixture-secret",
            "PGHOST": "postgres.railway.internal", "PGPORT": "5432", "PGDATABASE": database,
            "PGUSER": "postgres", "PGPASSWORD": "fictional", "JWT_SECRET": "a" * 32, "KEY_ENCRYPTION_KEY": "b" * 64,
        }
        date = datetime(2026, 12, 24, 22, 0, tzinfo=timezone.utc)
        with (patch.object(job.backup, "Store", return_value=store),
              patch.object(job.backup, "encrypted_dump", side_effect=dump),
              patch.object(job, "anchor_run") as anchor):
            run = job.run(env, date)
        with tempfile.TemporaryDirectory() as temporary:
            bundle = Path(temporary) / "backup"
            fetch(store, environment, run, bundle, source="railway")
            anchor.assert_called_once()
            self.assertEqual(anchor.call_args.args[-1], (bundle / "manifest.json").read_bytes())
            self.assertEqual(recovered_key(bundle, identity), env["KEY_ENCRYPTION_KEY"].encode())
            plaintext = subprocess.run(["age", "-d", "-i", "-", str(bundle / "database.dump.age")],
                                       input=identity, capture_output=True, check=True).stdout
            subprocess.run([*pg, "createdb", "restore_fixture"], check=True, capture_output=True)
            subprocess.run([*pg, "pg_restore", "--exit-on-error", "--single-transaction", "--no-owner",
                            "-d", "restore_fixture"], input=plaintext, check=True, capture_output=True)
        observed = subprocess.run([*pg, "psql", "-At", "-d", "restore_fixture", "-c", "SELECT id FROM oauth_grants"],
                                  check=True, capture_output=True).stdout
        self.assertEqual(observed, b"7\n")
