"""Upgrade keeps the existing grant and deletes verifier history with it."""
import importlib.util
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


def test_refresh_history_upgrade_and_downgrade(tmp_path):
    engine = sa.create_engine(f"sqlite:///{tmp_path}/refresh.db")
    with engine.begin() as conn:
        conn.execute(sa.text("PRAGMA foreign_keys=ON"))
        conn.execute(sa.text("CREATE TABLE oauth_grants (id INTEGER PRIMARY KEY, refresh_token TEXT)"))
        conn.execute(sa.text("INSERT INTO oauth_grants VALUES (1, 'current-verifier'), (2, 'other-verifier')"))
        path = Path(__file__).parents[1] / "alembic/versions/b991cb837d20_oauth_retired_refreshes.py"
        spec = importlib.util.spec_from_file_location("refresh_migration", path)
        migration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migration)
        with Operations.context(MigrationContext.configure(conn)):
            migration.upgrade()
            assert conn.execute(sa.text("SELECT * FROM oauth_grants ORDER BY id")).all() == [
                (1, "current-verifier"), (2, "other-verifier"),
            ]
            conn.execute(sa.text("INSERT INTO oauth_retired_refreshes VALUES ('retired-one', 1), ('retired-two', 2)"))
            conn.execute(sa.text("DELETE FROM oauth_grants WHERE id = 1"))
            assert conn.execute(sa.text("SELECT * FROM oauth_retired_refreshes")).all() == [("retired-two", 2)]
            migration.downgrade()
            assert "oauth_retired_refreshes" not in sa.inspect(conn).get_table_names()
            assert conn.execute(sa.text("SELECT * FROM oauth_grants")).all() == [(2, "other-verifier")]
    engine.dispose()
