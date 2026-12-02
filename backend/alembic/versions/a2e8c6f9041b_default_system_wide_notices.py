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
    # A recipient snapshot shows that an account previously opted in.
    # Preserve its current false value as an opt-out. For other accounts
    # the original default is indistinguishable from an explicit opt-out.
    users = sa.table("users", sa.column("id", sa.Integer()),
                     sa.column("announcement_email_enabled", sa.Boolean()))
    recipients = sa.table("email_announcement_recipients", sa.column("user_id", sa.Integer()))
    previously_enabled = sa.select(recipients.c.user_id).where(recipients.c.user_id == users.c.id).exists()
    op.execute(users.update().where(users.c.announcement_email_enabled.is_(False), ~previously_enabled)
               .values(announcement_email_enabled=True))


def downgrade():
    with op.batch_alter_table("users") as batch:
        batch.alter_column("announcement_email_enabled", existing_type=sa.Boolean(),
                           existing_nullable=False, server_default=sa.false())
