"""Retain superseded refresh-token verifiers for grant-family replay detection."""
from alembic import op
import sqlalchemy as sa

revision = "b991cb837d20"
down_revision = "a2e8c6f9041b"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "oauth_retired_refreshes",
        sa.Column("verifier", sa.String(64), primary_key=True),
        sa.Column("grant_id", sa.Integer(),
                  sa.ForeignKey("oauth_grants.id", ondelete="CASCADE"), nullable=False),
    )
    op.create_index("ix_oauth_retired_refreshes_grant_id", "oauth_retired_refreshes", ["grant_id"])


def downgrade():
    op.drop_table("oauth_retired_refreshes")
