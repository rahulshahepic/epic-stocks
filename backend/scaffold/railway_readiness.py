"""Commit-bound readiness for the enrolled Railway web services."""

import re

from scaffold.railway_http import READINESS_PATH, maintenance_response, provider_probe
from scaffold.railway_production import candidate_paused, is_production_web


def ready(commit, environ, check_postgres):
    if (
        (environ.get("APP_ENV") != "staging" and not is_production_web(environ))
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


def pause_production_http(app):
    """Only the provider probe may enter the held production candidate."""
    async def paused(scope, receive, send):
        if candidate_paused() and scope["type"] == "http" and not provider_probe(scope):
            await maintenance_response(scope, "Production migration candidate is paused")(scope, receive, send)
            return
        await app(scope, receive, send)

    return paused
