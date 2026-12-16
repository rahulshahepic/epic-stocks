"""Remove named agent identity from staging test pairings.

Revision ID: f15a6b7c8d9e
Revises: e04f5a6b7c8d
"""
from alembic import op
import sqlalchemy as sa

revision = "f15a6b7c8d9e"
down_revision = "e04f5a6b7c8d"
branch_labels = None
depends_on = None


def upgrade():
    op.drop_column("internal_test_accounts", "review_implementer")
    op.drop_column("staging_review_pairs", "agent")
    op.drop_column("staging_review_pairs", "reviewer")


def downgrade():
    # Generic pairings cannot be assigned a historical identity: fail closed.
    op.execute("DELETE FROM staging_review_pairs")
    # The older server does not recognize the new generic scope as admin.
    # Keep the admin-resource boundary without granting a named identity.
    grants = sa.table("oauth_grants", sa.column("id", sa.Integer()), sa.column("scope", sa.String()))
    conn = op.get_bind()
    for grant_id, scope in conn.execute(sa.select(grants.c.id, grants.c.scope).where(
            grants.c.scope.contains("admin:staging:test"))):
        remaining = [s for s in scope.split() if s != "admin:staging:test"]
        conn.execute(grants.update().where(grants.c.id == grant_id).values(
            scope=" ".join(remaining) or "admin:review"))
    op.add_column("internal_test_accounts", sa.Column("review_implementer", sa.String(20), nullable=True))
    op.add_column("staging_review_pairs", sa.Column("agent", sa.String(20), nullable=False))
    op.add_column("staging_review_pairs", sa.Column("reviewer", sa.Boolean(), nullable=False))
