"""A restore must wait for the account's User row lock, like the import.

The restore's delete-then-insert is only coherent against one writer.
This PostgreSQL-gated regression holds the lock in one session and
proves a restore in another session cannot complete — let alone
interleave — until the holder releases it, and that the committed
state afterwards is exactly the restored backup, not a mixture.
Skipped without TEST_POSTGRES_URL (CI provides a postgres service).
"""
import json
import os
import threading

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from database import Base
from scaffold.crypto import initialize_master_key
from scaffold.models import Grant, ImportBackup, User
from tests.conftest import user_key

from app.routers.import_export import restore_import_backup


def _grant_payload(year, grant_type):
    return {
        "year": year, "type": grant_type, "shares": 30000, "price": 1.5,
        "vest_start": "2021-06-15", "periods": 6,
        "exercise_date": "2019-12-31", "dp_shares": 0, "election_83b": False,
        "vesting": [["2021-06-15", 5000], ["2022-06-15", 5000],
                    ["2023-06-15", 5000], ["2024-06-15", 5000],
                    ["2025-06-15", 5000], ["2026-06-15", 5000]],
    }


@pytest.mark.skipif(not os.getenv("TEST_POSTGRES_URL"),
                    reason="requires TEST_POSTGRES_URL (CI postgres service)")
def test_restore_waits_for_the_account_lock_and_lands_exactly():
    engine = create_engine(os.environ["TEST_POSTGRES_URL"])
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    try:
        with factory() as db:
            initialize_master_key(db)
            owner = User(email="restore-race@example.invalid",
                         provider_name="test", google_id="restore-race")
            db.add(owner)
            db.flush()
            owner_id = owner.id
            owner_key = owner.encrypted_key
            backup_ids = {}
            with user_key(owner):
                for name, grants in (
                    ("a", [_grant_payload(2018, "Purchase")]),
                    ("b", [_grant_payload(2020, "Purchase"),
                           _grant_payload(2021, "Option")]),
                ):
                    row = ImportBackup(user_id=owner_id, data_json=json.dumps({
                        "schema_version": 2,
                        "included": {"grants": True, "prices": False,
                                     "loans": False, "loan_payments": False,
                                     "sales": False},
                        "grants": grants, "prices": [], "loans": [],
                        "loan_payments": [], "sales": [],
                    }))
                    db.add(row)
                    db.flush()
                    backup_ids[name] = row.id
            db.commit()

        class _User:
            id = owner_id
            encrypted_key = owner_key

        # Hold the account lock in one session, as an in-flight import
        # would, and start a restore of backup B in another.
        holder = factory()
        holder.query(User).filter(User.id == owner_id).with_for_update().first()
        done = threading.Event()
        failure: list[BaseException] = []

        def run_restore():
            try:
                with factory() as db:
                    with user_key(_User()):
                        restore_import_backup(backup_ids["b"], _User(), db)
                    db.commit()
            except BaseException as exc:  # surfaced by the assertions below
                failure.append(exc)
            finally:
                done.set()

        worker = threading.Thread(target=run_restore)
        worker.start()
        # Without the restore-side lock this completes almost immediately;
        # with it, the restore is still queued behind the holder.
        assert not done.wait(timeout=3), (
            "restore completed while the account lock was held — it does "
            "not take the User row lock")
        holder.commit()  # release the lock
        holder.close()
        assert done.wait(timeout=15), "restore never completed after release"
        worker.join(timeout=5)
        assert failure == []

        # The committed state is exactly backup B's grants — one serial
        # outcome, not a mixture of writers.
        with factory() as db:
            grants = db.query(Grant).filter(Grant.user_id == owner_id).all()
            assert sorted((g.year, g.type) for g in grants) == [
                (2020, "Purchase"), (2021, "Option")]

        # And a following restore of A lands exactly as well.
        with factory() as db:
            with user_key(_User()):
                restore_import_backup(backup_ids["a"], _User(), db)
            db.commit()
        with factory() as db:
            grants = db.query(Grant).filter(Grant.user_id == owner_id).all()
            assert [(g.year, g.type) for g in grants] == [(2018, "Purchase")]
    finally:
        Base.metadata.drop_all(engine)
        engine.dispose()
