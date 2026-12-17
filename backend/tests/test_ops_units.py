"""The backup and diagnostics systemd units are part of the product
surface, like the jobs units in test_scheduler_units.py: the backup
timer/path/service are what actually move Admin backup settings to an
encrypted off-site copy, and the diagnostics timer is what feeds the
Admin host view. Nothing else in the suite referenced them, so drift
in a calendar, a PathChanged target or a hardening flag would only be
found on the host."""

from pathlib import Path

UNITS = Path(__file__).resolve().parents[2] / "ops" / "systemd"


def _read(name: str) -> str:
    path = UNITS / name
    assert path.exists(), f"missing ops unit {name}"
    return path.read_text()


def test_backup_timer_runs_nightly_with_jitter_and_catches_up():
    timer = _read("epic-stocks-backup.timer")
    assert "OnCalendar=*-*-* 03:17:00 UTC" in timer
    assert "RandomizedDelaySec=20m" in timer
    # Persistent: a backup missed while the host was off still happens.
    assert "Persistent=true" in timer
    assert "WantedBy=timers.target" in timer


def test_backup_path_watches_both_handoff_files_for_the_backup_service():
    path = _read("epic-stocks-backup.path")
    assert "PathChanged=/var/lib/epic-stocks-backup-config/settings.json" in path
    assert "PathChanged=/var/lib/epic-stocks-backup-config/request.json" in path
    assert "Unit=epic-stocks-backup.service" in path
    assert "WantedBy=multi-user.target" in path


def test_backup_service_is_a_hardened_oneshot_with_the_fixed_script_and_env_file():
    service = _read("epic-stocks-backup.service")
    assert "Type=oneshot" in service
    assert "Requires=docker.service" in service
    assert "EnvironmentFile=-/etc/epic-stocks/backup.env" in service
    assert "backup_database.py run --environment @APP_ENV@ --deploy-path @DEPLOY_PATH@" in service
    assert "StateDirectory=epic-stocks-backup" in service
    assert "UMask=0077" in service
    assert "TimeoutStartSec=1h" in service
    assert "NoNewPrivileges=true" in service
    assert "ProtectSystem=strict" in service
    assert "ProtectHome=read-only" in service
    assert "PrivateTmp=true" in service


def test_diagnostics_timer_collects_a_minute_after_boot_and_every_minute():
    timer = _read("epic-stocks-diagnostics.timer")
    assert "OnBootSec=30s" in timer
    assert "OnUnitActiveSec=60s" in timer
    assert "AccuracySec=5s" in timer
    assert "WantedBy=timers.target" in timer


def test_diagnostics_service_is_a_hardened_oneshot_with_the_fixed_script():
    service = _read("epic-stocks-diagnostics.service")
    assert "Type=oneshot" in service
    assert "collect_diagnostics.py --environment @APP_ENV@" in service
    assert "StateDirectory=epic-stocks-diagnostics" in service
    assert "UMask=0077" in service
    assert "TimeoutStartSec=30" in service
    assert "NoNewPrivileges=true" in service
    assert "ProtectSystem=strict" in service
    assert "ProtectHome=true" in service
    assert "PrivateTmp=true" in service
    assert "RestrictAddressFamilies=AF_UNIX" in service
