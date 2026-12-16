"""Bind internal staging review accounts and one-use browser pairings.

Revision ID: e04f5a6b7c8d
Revises: d93e4f5a6b7c
"""
from alembic import op
import sqlalchemy as sa

revision = "e04f5a6b7c8d"
down_revision = "d93e4f5a6b7c"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("internal_test_accounts") as batch:
        batch.add_column(sa.Column("review_pr", sa.Integer(), nullable=True))
        batch.add_column(sa.Column("review_implementer", sa.String(20), nullable=True))
        batch.create_unique_constraint("uq_internal_test_review_pr", ["review_pr"])
    op.create_table(
        "staging_review_pairs",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("account_id", sa.Integer(), sa.ForeignKey("internal_test_accounts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("grant_id", sa.Integer(), sa.ForeignKey("oauth_grants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("agent", sa.String(20), nullable=False),
        sa.Column("generation", sa.String(32), nullable=False),
        sa.Column("head", sa.String(40), nullable=False),
        sa.Column("reviewer", sa.Boolean(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("session_expires_at", sa.DateTime(timezone=True), nullable=True),
    )
    for column in ("account_id", "grant_id", "expires_at"):
        op.create_index(f"ix_staging_review_pairs_{column}", "staging_review_pairs", [column])


def downgrade():
    op.drop_table("staging_review_pairs")
    with op.batch_alter_table("internal_test_accounts") as batch:
        batch.drop_constraint("uq_internal_test_review_pr", type_="unique")
        batch.drop_column("review_implementer")
        batch.drop_column("review_pr")
