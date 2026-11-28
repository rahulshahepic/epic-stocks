from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations

SENDER = '"Epic Stocks (Staging)" <noreply-staging@epic-stocks.com>'


@pytest.mark.parametrize(
    ("environment", "domain", "existing", "expected"),
    [
        ("staging", "staging.epic-stocks.com", None, SENDER),
        ("staging", "staging.epic-stocks.com", "operator@example.com", "operator@example.com"),
        ("staging", "staging.example.com", None, None),
        ("production", "epic-stocks.com", None, None),
        ("production", "staging.epic-stocks.com", None, None),
    ],
)
def test_initialize_staging_email_sender(db_session, monkeypatch, environment, domain, existing, expected):
    path = Path(__file__).parents[1] / "alembic/versions/d6e2b8f4a901_initialize_staging_email_sender.py"
    spec = spec_from_file_location("staging_email_sender_migration", path)
    migration = module_from_spec(spec)
    spec.loader.exec_module(migration)
    monkeypatch.setenv("APP_ENV", environment)
    monkeypatch.setenv("DOMAIN", domain)

    conn = db_session.connection()
    if existing is not None:
        conn.exec_driver_sql("INSERT INTO system_settings (key, value) VALUES ('email:resend_from', ?)", (existing,))
    with Operations.context(MigrationContext.configure(conn)):
        migration.upgrade()
        migration.upgrade()
        migration.downgrade()
    actual = conn.exec_driver_sql("SELECT value FROM system_settings WHERE key = 'email:resend_from'").scalar()
    assert actual == expected
