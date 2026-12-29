"""Production web pre-deploy: no schema writes while the candidate is held."""
import os
from pathlib import Path

from alembic import command
from alembic.config import Config

from scaffold import railway_production as production
from scaffold.railway_http import DIGEST
from scaffold.redis_persistence import require_nonpersistent_redis
from services import railway_ledger


def migrate(environ=None, upgrade=None, ledger_ready=None):
    env = os.environ if environ is None else environ
    if not production.is_production_web(env):
        raise RuntimeError("Railway production migrations require the enrolled production web service")
    if (not DIGEST.fullmatch(env.get(production.ORIGIN_DIGEST, ""))
            or (env.get(production.PREVIOUS_DIGEST) and not DIGEST.fullmatch(env[production.PREVIOUS_DIGEST]))):
        raise RuntimeError("Railway production requires an enrolled origin verifier")
    if production.candidate_paused(env):
        return
    if not (ledger_ready or railway_ledger.ready_for_epoch)(env.get("RECOVERY_LEDGER_EPOCH")):
        raise RuntimeError("Railway production requires the independent deletion ledger")
    require_nonpersistent_redis(env.get("REDIS_URL"))
    (upgrade or command.upgrade)(Config(str(Path(__file__).resolve().parent / "alembic.ini")), "head")


if __name__ == "__main__":
    migrate()
