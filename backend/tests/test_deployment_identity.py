import pytest

from scaffold import railway_production as production
from services.deployment_identity import deployed_build
from services.railway_ledger import ENVIRONMENT_ID


def test_railway_staging_reports_running_commit_not_stale_config():
    env = {"APP_ENV": "staging", "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT_ID,
           "COMMIT_SHA": "b" * 40, "RAILWAY_GIT_COMMIT_SHA": "a" * 40}
    assert deployed_build(env) == "a" * 40
    assert deployed_build({**env, "RAILWAY_GIT_COMMIT_SHA": "wrong"}) is None
    assert deployed_build({**env, "RAILWAY_ENVIRONMENT_ID": "other"}) == "b" * 40
    assert deployed_build({**env, "APP_ENV": "production"}) == "b" * 40


@pytest.mark.parametrize("configured_commit", [None, "b" * 40])
def test_railway_production_reports_running_commit_not_configured_build(configured_commit):
    env = {
        "APP_ENV": "production",
        "RAILWAY_PROJECT_ID": production.PROJECT_ID,
        "RAILWAY_ENVIRONMENT_ID": production.ENVIRONMENT_ID,
        "RAILWAY_SERVICE_ID": production.WEB_SERVICE_ID,
        "RAILWAY_GIT_COMMIT_SHA": "a" * 40,
    }
    if configured_commit is not None:
        env["COMMIT_SHA"] = configured_commit
    assert deployed_build(env) == "a" * 40
    assert deployed_build({**env, "RAILWAY_GIT_COMMIT_SHA": ""}) is None
    assert deployed_build({**env, "RAILWAY_GIT_COMMIT_SHA": "wrong"}) is None
    for key in ("RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID", "RAILWAY_SERVICE_ID"):
        assert deployed_build({**env, key: "other"}) == configured_commit
