"""Preserve the selected automatic order without guessing legacy choices."""
from alembic import op
import sqlalchemy as sa

revision = "c82d6715df39"
down_revision = "b896c71ae204"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("sales", sa.Column("lot_selection_method", sa.String(), nullable=True))


def downgrade():
    op.drop_column("sales", "lot_selection_method")
