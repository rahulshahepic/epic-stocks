"""Identity and hold for the separate, private Railway production candidate.

Never infer eligibility from APP_ENV alone: the retained VPS is production too.
The hold is separate from the administrator's ordinary site-maintenance switch.
"""
import os

PROJECT_ID = "073aed40-7c2d-4dd8-808e-54735da1ac26"
ENVIRONMENT_ID = "3598448d-b8a5-4644-b7c5-7678393cc6c9"
WEB_SERVICE_ID = "bd4992ab-8711-48ae-a1ec-2b94982b9145"
LEDGER_SERVICE_ID = "19cd8530-e09e-4c6e-a582-fa7610e5b5a7"
CANONICAL_HOST = b"epic-stocks.com"
ORIGIN_DIGEST = "RAILWAY_PRODUCTION_ORIGIN_SHA256"
PREVIOUS_DIGEST = "RAILWAY_PRODUCTION_ORIGIN_PREVIOUS_SHA256"


def is_production_web(environ=None):
    env = os.environ if environ is None else environ
    return (env.get("APP_ENV"), env.get("RAILWAY_PROJECT_ID"),
            env.get("RAILWAY_ENVIRONMENT_ID"), env.get("RAILWAY_SERVICE_ID")) == (
        "production", PROJECT_ID, ENVIRONMENT_ID, WEB_SERVICE_ID,
    )


def candidate_paused(environ=None):
    env = os.environ if environ is None else environ
    return is_production_web(env) and (
        env.get("RAILWAY_PRODUCTION_CANDIDATE_PAUSED") != "0"
        or env.get("RAILWAY_PRODUCTION_WRITES_ENABLED") != "1"
    )
