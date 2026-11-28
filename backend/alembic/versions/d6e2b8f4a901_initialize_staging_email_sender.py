"""Initialize the Epic Stocks staging Resend sender once."""
import os

from alembic import op

revision = "d6e2b8f4a901"
down_revision = "a9b0c1d2e3f4"
branch_labels = depends_on = None


def upgrade():
    if os.getenv("APP_ENV") == "staging" and os.getenv("DOMAIN") == "staging.epic-stocks.com":
        op.execute("""
            INSERT INTO system_settings (key, value)
            VALUES ('email:resend_from', '"Epic Stocks (Staging)" <noreply-staging@epic-stocks.com>')
            ON CONFLICT (key) DO NOTHING
        """)


def downgrade():
    # Keep the deployment's current sender, which an admin may have since edited.
    pass
