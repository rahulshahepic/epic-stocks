"""Redis holds decrypted timelines (app/event_cache.py), so it must never
write them to disk. Redis 7 snapshots to /data/dump.rdb by default, and the
image declares /data a volume, so without these flags the plaintext cache
lands on the host disk and outlives every container."""
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]


def _redis_command(compose_file: str) -> list[str]:
    services = yaml.safe_load((ROOT / compose_file).read_text())["services"]
    command = services["redis"]["command"]
    return command.split() if isinstance(command, str) else list(command)


def test_production_redis_never_persists():
    command = _redis_command("docker-compose.yml")
    assert command[0] == "redis-server"
    save = command.index("--save")
    assert command[save + 1] in ('""', "''"), "RDB snapshots must be disabled"
    appendonly = command.index("--appendonly")
    assert command[appendonly + 1] == "no", "AOF must be disabled"


def test_redis_data_mount_is_ephemeral_and_cleanup_runs_in_deploy():
    services = yaml.safe_load((ROOT / "docker-compose.yml").read_text())["services"]
    assert "/data" in services["redis"]["tmpfs"]
    workflow = (ROOT / ".github/workflows/deploy.yml").read_text()
    assert workflow.index("redis_cache_cleanup.py capture") < workflow.index("docker compose down --remove-orphans")
    assert workflow.index("redis_cache_cleanup.py verify") > workflow.index("rm -f /appdata/epic-stocks/full_maintenance")
    assert "docker volume prune" not in workflow
