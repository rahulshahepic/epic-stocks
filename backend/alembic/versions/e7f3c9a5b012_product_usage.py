"""Add aggregate product usage and short-lived account-day markers."""
from datetime import datetime, timezone

from alembic import op
import sqlalchemy as sa

revision = 'e7f3c9a5b012'
down_revision = 'd6e2b8f4a901'
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        'product_usage_days',
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('day', sa.Date(), primary_key=True),
        sa.Column('job', sa.String(24), primary_key=True),
    )
    op.create_index('ix_product_usage_days_day', 'product_usage_days', ['day'])
    op.create_table(
        'product_public_usage_days',
        sa.Column('day', sa.Date(), primary_key=True),
        sa.Column('event', sa.String(32), primary_key=True),
        sa.Column('count', sa.Integer(), nullable=False),
    )
    settings = sa.table('system_settings', sa.column('key', sa.String), sa.column('value', sa.String))
    op.execute(settings.insert().values(key='product_usage_started_at', value=datetime.now(timezone.utc).isoformat()))


def downgrade():
    settings = sa.table('system_settings', sa.column('key', sa.String))
    op.execute(settings.delete().where(settings.c.key == 'product_usage_started_at'))
    op.drop_table('product_public_usage_days')
    op.drop_index('ix_product_usage_days_day', table_name='product_usage_days')
    op.drop_table('product_usage_days')
