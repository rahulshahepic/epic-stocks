from services.deployment_identity import deployed_build
from services.railway_ledger import ENVIRONMENT_ID


def test_railway_staging_reports_running_commit_not_stale_config():
    env = {"APP_ENV": "staging", "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT_ID,
           "COMMIT_SHA": "b" * 40, "RAILWAY_GIT_COMMIT_SHA": "a" * 40}
    assert deployed_build(env) == "a" * 40
    assert deployed_build({**env, "RAILWAY_GIT_COMMIT_SHA": "wrong"}) is None
    assert deployed_build({**env, "RAILWAY_ENVIRONMENT_ID": "other"}) == "b" * 40
    assert deployed_build({**env, "APP_ENV": "production"}) == "b" * 40
