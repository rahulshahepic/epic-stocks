"""Exercise the checked-in Railway Redis start command with a stub entrypoint."""

import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

import pytest

COMMAND = Path(__file__).resolve().parents[2] / "ops" / "railway-redis-start-command.txt"


def _start_redis(tmp_path, *, volume="", password="test redis password"):
    entrypoint = tmp_path / "docker-entrypoint.sh"
    entrypoint.write_text(
        f"#!{sys.executable}\nimport json, sys\nprint(json.dumps(sys.argv[1:]))\n"
    )
    entrypoint.chmod(0o700)
    env = {
        **os.environ,
        "PATH": f"{tmp_path}{os.pathsep}{os.environ.get('PATH', '')}",
        "RAILWAY_VOLUME_MOUNT_PATH": volume,
        "REDIS_PASSWORD": password,
    }
    return subprocess.run(
        shlex.split(COMMAND.read_text()), env=env, capture_output=True, text=True,
        timeout=10, check=False,
    )


def test_railway_redis_starts_with_persistence_disabled_and_restricted_acl(tmp_path):
    result = _start_redis(tmp_path)
    assert result.returncode == 0, result.stderr
    argv = json.loads(result.stdout)
    assert argv[0] == "redis-server"
    assert [argv[i + 1] for i, arg in enumerate(argv) if arg == "--save"] == [""]
    assert [argv[i + 1] for i, arg in enumerate(argv) if arg == "--appendonly"] == ["no"]
    acl = argv[argv.index("--user") + 1:]
    assert acl[:4] == ["default", "reset", "on", ">test redis password"]
    assert acl.index("+@all") < acl.index("-@admin") < acl.index("+config|get")
    assert {"-save", "-bgsave", "-bgrewriteaof", "-replicaof", "-sync", "-psync"} <= set(acl)


@pytest.mark.parametrize(
    ("volume", "password"),
    [("/data", "test redis password"), ("", "")],
    ids=["mounted-volume", "empty-password"],
)
def test_railway_redis_refuses_unsafe_start(tmp_path, volume, password):
    result = _start_redis(tmp_path, volume=volume, password=password)
    assert result.returncode != 0
    assert result.stdout == ""
