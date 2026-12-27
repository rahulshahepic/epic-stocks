from unittest.mock import Mock

import pytest

import railway_production_jobs as runner
import scheduled_jobs


ACTIVE = {
    "APP_ENV": "production",
    "RAILWAY_PROJECT_ID": runner.railway_production.PROJECT_ID,
    "RAILWAY_ENVIRONMENT_ID": runner.railway_production.ENVIRONMENT_ID,
    "RAILWAY_SERVICE_ID": runner.SERVICE_ID,
    "RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "0",
    "RAILWAY_PRODUCTION_WRITES_ENABLED": "1",
    "RAILWAY_PRODUCTION_JOBS_ENABLED": "1",
    "DATABASE_URL": "postgresql://fictional:fictional@postgres.railway.internal:5432/vesting",
}


def test_only_active_private_production_runs_shared_jobs(monkeypatch):
    run = Mock(return_value=1)
    monkeypatch.setattr(scheduled_jobs, "main", run)
    assert runner.main({**ACTIVE, "RAILWAY_PRODUCTION_JOBS_ENABLED": "0"}) == 0
    run.assert_not_called()
    assert runner.main(ACTIVE) == 1
    run.assert_called_once_with()


@pytest.mark.parametrize("overrides", [
    {"APP_ENV": "staging"}, {"RAILWAY_PROJECT_ID": "other"},
    {"RAILWAY_ENVIRONMENT_ID": "other"}, {"RAILWAY_SERVICE_ID": "other"},
    {"RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "1"}, {"RAILWAY_PRODUCTION_WRITES_ENABLED": "0"},
    {"DATABASE_URL": "postgresql://fictional:fictional@other.railway.internal:5432/vesting"},
    {"DATABASE_URL": ACTIVE["DATABASE_URL"] + "?host=other.example"},
])
def test_pre_cutover_and_foreign_jobs_fail_before_dispatch(overrides, monkeypatch):
    run = Mock()
    monkeypatch.setattr(scheduled_jobs, "main", run)
    with pytest.raises(SystemExit):
        runner.main({**ACTIVE, **overrides})
    run.assert_not_called()
