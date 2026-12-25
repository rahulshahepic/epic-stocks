"""Readiness signal used by the staging deployment workflow."""

import re

from scaffold.railway_http import READINESS_PATH, maintenance_response


def ready(commit, environ, check_postgres):
    if (
        environ.get("APP_ENV") != "staging"
        or re.fullmatch(r"[0-9a-f]{40}", commit) is None
        or environ.get("RAILWAY_GIT_COMMIT_SHA") != commit
    ):
        return False
    return check_postgres()


def pause_http(app):
    """Restrict a prepared but inactive staging deployment to its health probe."""
    async def paused(scope, receive, send):
        if scope["type"] == "http" and scope["path"] != READINESS_PATH:
            await maintenance_response(scope)(scope, receive, send)
            return
        await app(scope, receive, send)

    return paused
