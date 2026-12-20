"""Re-apply deletion tombstones after a database restore (#819).

Run from the backend directory:  python -m tombstone_reapply

Re-deletes any account a restore resurrected after its owner deleted it
(the markers live outside the database; see services/tombstones.py) and
prints how many. The app also applies them at startup; this is the
explicit step the restore procedure in OPERATIONS.md calls for, and its
exit code is non-zero when the tombstone store exists but cannot be
read, so a restore script stops rather than opening the service with
the check unrun.
"""
import argparse
import logging
import sys

import database
from services.tombstones import apply_tombstones

logger = logging.getLogger(__name__)


def main(expected_sha256=None):
    db = database.SessionLocal()
    try:
        removed = apply_tombstones(db, expected_sha256=expected_sha256)
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("Could not apply deletion tombstones")
        return 1
    finally:
        db.close()
    print(f"Deletion tombstones applied: {removed} resurrected account(s) re-deleted.")
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--expected-ledger-sha256", help="Digest obtained independently of the restored host")
    args = parser.parse_args()
    sys.exit(main(args.expected_ledger_sha256))
