"""Generic test access retains fictional fixtures and drops obsolete role fields."""
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


def test_generic_staging_pair_migration(tmp_path):
    # Load by file, since alembic is also the installed migration library.
    import importlib.util
    from pathlib import Path
    path = Path(__file__).parents[1] / "alembic/versions/f15a6b7c8d9e_generic_staging_test_access.py"
    spec = importlib.util.spec_from_file_location("generic_test_access_migration", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = sa.create_engine(f"sqlite:///{tmp_path}/migration.db")
    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE oauth_grants (id INTEGER PRIMARY KEY, scope VARCHAR(200))"))
        conn.execute(sa.text("INSERT INTO oauth_grants VALUES (1, 'admin:staging:test'), (2, 'admin:read admin:staging:test'), (3, 'admin:review:claude')"))
        conn.execute(sa.text("CREATE TABLE internal_test_accounts (id INTEGER PRIMARY KEY, review_pr INTEGER UNIQUE, review_implementer VARCHAR(20))"))
        conn.execute(sa.text("CREATE TABLE staging_review_pairs (id VARCHAR(64) PRIMARY KEY, account_id INTEGER REFERENCES internal_test_accounts(id), grant_id INTEGER, agent VARCHAR(20) NOT NULL, head VARCHAR(40), reviewer BOOLEAN NOT NULL)"))
        conn.execute(sa.text("INSERT INTO internal_test_accounts VALUES (1, 947, 'Codex')"))
        conn.execute(sa.text("INSERT INTO staging_review_pairs VALUES ('pair', 1, 3, 'Claude', 'head', 1)"))
        with Operations.context(MigrationContext.configure(conn)):
            migration.upgrade()
            assert conn.execute(sa.text("SELECT * FROM internal_test_accounts")).all() == [(1, 947)]
            assert conn.execute(sa.text("SELECT * FROM staging_review_pairs")).all() == [('pair', 1, 3, 'head')]
            migration.downgrade()
            # Cannot reconstruct an old role from the generic permission.
            assert conn.execute(sa.text("SELECT * FROM internal_test_accounts")).all() == [(1, 947, None)]
            assert conn.execute(sa.text("SELECT * FROM staging_review_pairs")).all() == []
            assert conn.execute(sa.text("SELECT scope FROM oauth_grants ORDER BY id")).scalars().all() == ["admin:review", "admin:read", "admin:review:claude"]
    engine.dispose()
