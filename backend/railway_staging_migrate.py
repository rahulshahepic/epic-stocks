"""Railway web pre-deploy migration; never target another service/environment."""
import os
from pathlib import Path

from alembic import command
from alembic.config import Config

from services.railway_ledger import is_staging_web
from scaffold.railway_http import DIGEST, ORIGIN_DIGEST, PREVIOUS_DIGEST
from scaffold.redis_persistence import require_nonpersistent_redis


def migrate(environ=None, upgrade=None):
    env = os.environ if environ is None else environ
    if not is_staging_web(env):
        raise RuntimeError("Railway staging migrations require the staging web service.")
    if (not DIGEST.fullmatch(env.get(ORIGIN_DIGEST, ""))
            or (env.get(PREVIOUS_DIGEST) and not DIGEST.fullmatch(env[PREVIOUS_DIGEST]))):
        raise RuntimeError("Railway staging requires an enrolled origin verifier.")
    if env.get("STAGING_RAILWAY_PAUSED") == "1":
        # A frozen recovery candidate must remain read-only until activation.
        return
    require_nonpersistent_redis(env.get("REDIS_URL"))
    (upgrade or command.upgrade)(Config(str(Path(__file__).resolve().parent / "alembic.ini")), "head")


if __name__ == "__main__":
    migrate()
