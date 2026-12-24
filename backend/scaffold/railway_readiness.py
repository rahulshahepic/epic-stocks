"""Readiness signal used by the staging deployment workflow."""

import re


def ready(commit, environ, check_postgres):
    if (
        environ.get("APP_ENV") != "staging"
        or re.fullmatch(r"[0-9a-f]{40}", commit) is None
        or environ.get("RAILWAY_GIT_COMMIT_SHA") != commit
    ):
        return False
    return check_postgres()
