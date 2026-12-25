"""Readiness signal used by the staging deployment workflow."""

import re

from starlette.responses import JSONResponse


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
        if scope["type"] == "http" and scope["path"] != "/api/health":
            await JSONResponse({"detail": "Staging database move in progress"}, status_code=503)(scope, receive, send)
            return
        await app(scope, receive, send)

    return paused
