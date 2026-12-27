"""Serving commit identity: Railway's running commit beats a stale build var."""
import os
import re

from scaffold.railway_production import is_production_web
from services.railway_ledger import ENVIRONMENT_ID


def deployed_build(environ=None):
    env = os.environ if environ is None else environ
    railway_staging = env.get("APP_ENV") == "staging" and env.get("RAILWAY_ENVIRONMENT_ID") == ENVIRONMENT_ID
    if railway_staging or is_production_web(env):
        commit = env.get("RAILWAY_GIT_COMMIT_SHA", "")
        # Do not fall back to a stale configured value on Railway.
        return commit if re.fullmatch(r"[0-9a-f]{40}", commit) else None
    return env.get("COMMIT_SHA") or None
