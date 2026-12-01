"""Add opt-in email announcements and their delivery queue."""
from alembic import op
import sqlalchemy as sa

revision = "f8b4e2c9015d"
down_revision = "e7f3c9a5b012"
branch_labels = depends_on = None


def upgrade():
    op.add_column("users", sa.Column("announcement_email_enabled", sa.Boolean(), server_default=sa.false(), nullable=False))
    op.create_table(
        "email_announcements",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("subject", sa.String(160), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("sender", sa.String(), nullable=False),
        sa.Column("audience", sa.String(8), nullable=False),
        sa.Column("recipient_count", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("approved_at", sa.DateTime(timezone=True)),
        sa.Column("send_round", sa.Integer(), server_default="0", nullable=False),
    )
    table = "email_announcement_recipients"
    op.create_table(
        table,
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("announcement_id", sa.Integer(),
                  sa.ForeignKey("email_announcements.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("email_fingerprint", sa.String(64)),
        sa.Column("status", sa.String(12), nullable=False),
        sa.Column("claimed_at", sa.DateTime(timezone=True)),
    )
    for field in ("announcement_id", "user_id", "status"):
        op.create_index(f"ix_{table}_{field}", table, [field])


def downgrade():
    op.drop_table("email_announcement_recipients")
    op.drop_table("email_announcements")
    op.drop_column("users", "announcement_email_enabled")
