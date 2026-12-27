"""Commit-bound readiness for the enrolled Railway web services."""

import re
from urllib.parse import parse_qs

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
    """Allow the provider and the one-time operator probe through the hold."""
    async def paused(scope, receive, send):
        if (candidate_paused() and scope["type"] == "http" and not provider_probe(scope)
                and not production_cutover_probe(scope)):
            await maintenance_response(scope, "Production migration candidate is paused")(scope, receive, send)
            return
        await app(scope, receive, send)

    return paused


def production_cutover_probe(scope, environ=None):
    """Recognize only the enrolled web service's configured move and health path."""
    import os

    env = os.environ if environ is None else environ
    move = env.get("RAILWAY_PRODUCTION_MOVE", "")
    if (not is_production_web(env) or not re.fullmatch(r"[a-f0-9]{32}", move)
            or scope.get("path") != READINESS_PATH or scope.get("method") != "GET"):
        return None
    query = scope.get("query_string", b"")
    if len(query) > 256:
        return None
    params = parse_qs(query.decode("ascii", errors="replace"))
    if params.get("production_move") == [move]:
        return move
    return None
