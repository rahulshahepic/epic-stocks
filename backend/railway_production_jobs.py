"""Run the shared scheduler only from the enrolled active production Railway worker."""
import os
import re
from urllib.parse import urlsplit

from scaffold import railway_production


SERVICE_ID = "f09fb94e-5d28-4a5f-875f-46e598479ec0"


def main(env=None) -> int:
    env = os.environ if env is None else env
    if env.get("RAILWAY_PRODUCTION_JOBS_ENABLED") != "1":
        return 0
    expected = {
        "APP_ENV": "production",
        "RAILWAY_PROJECT_ID": railway_production.PROJECT_ID,
        "RAILWAY_ENVIRONMENT_ID": railway_production.ENVIRONMENT_ID,
        "RAILWAY_SERVICE_ID": SERVICE_ID,
        "RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "0",
        "RAILWAY_PRODUCTION_WRITES_ENABLED": "1",
    }
    if any(env.get(name) != value for name, value in expected.items()):
        raise SystemExit("The production Railway scheduler is not the active writer")
    try:
        database = urlsplit(env.get("DATABASE_URL", ""))
        valid = (database.scheme == "postgresql" and database.hostname == "postgres.railway.internal"
                 and database.port == 5432 and bool(database.username and database.password)
                 and re.fullmatch(r"/[a-z_][a-z0-9_]{0,62}", database.path)
                 and not database.query and not database.fragment)
    except ValueError:
        valid = False
    if not valid:
        raise SystemExit("The production Railway scheduler requires its private database")

    from scheduled_jobs import main as run_jobs

    return run_jobs()


if __name__ == "__main__":
    raise SystemExit(main())
