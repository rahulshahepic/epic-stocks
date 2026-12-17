"""The scheduler's systemd units are part of the product surface: the
timer is what actually runs the daily jobs and announcement delivery on
the host. Nothing else in the suite referenced them, so a renamed unit
or a broken ExecStart would only be found on the server."""

from pathlib import Path

UNITS = Path(__file__).resolve().parents[2] / "ops" / "systemd"


def _read(name: str) -> str:
    path = UNITS / name
    assert path.exists(), f"missing scheduler unit {name}"
    return path.read_text()


def test_jobs_timer_fires_the_jobs_service_every_15_minutes():
    timer = _read("epic-stocks-jobs.timer")
    assert "Unit=epic-stocks-jobs.service" in timer
    assert "OnCalendar=*:0/15" in timer
    # Persistent: a run missed while the host was off still happens.
    assert "Persistent=true" in timer
    assert "WantedBy=timers.target" in timer


def test_jobs_service_runs_the_scheduled_jobs_module_via_compose():
    service = _read("epic-stocks-jobs.service")
    assert "Type=oneshot" in service
    assert "docker compose run --rm --no-deps app python -m scheduled_jobs" in service
    assert "Requires=docker.service" in service
