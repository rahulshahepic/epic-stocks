"""Include site-wide notices by default for users with email notifications on."""
from alembic import op
import sqlalchemy as sa

revision = "a2e8c6f9041b"
down_revision = "f8b4e2c9015d"
branch_labels = depends_on = None


def upgrade():
    with op.batch_alter_table("users") as batch:
        batch.alter_column("announcement_email_enabled", existing_type=sa.Boolean(),
                           existing_nullable=False, server_default=sa.true())
    # The original default was false and the app did not record whether a
    # false value came from that default or a user action.
    users = sa.table("users", sa.column("announcement_email_enabled", sa.Boolean()))
    op.execute(users.update().where(users.c.announcement_email_enabled.is_(False))
               .values(announcement_email_enabled=True))


def downgrade():
    with op.batch_alter_table("users") as batch:
        batch.alter_column("announcement_email_enabled", existing_type=sa.Boolean(),
                           existing_nullable=False, server_default=sa.false())
