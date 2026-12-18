"""add invalidated_sessions for authoritative local sign-out

A local sign-out records the session lineage (user + sid) here so
the server refuses that session wherever it is later presented —
a refresh in flight in another tab can otherwise rewrite the shared
cookie after the clear. Rows live until the lineage's absolute
session expiry.

Revision ID: c1d2e3f4a5b6
Revises: f15a6b7c8d9e
Create Date: 2026-12-18 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'c1d2e3f4a5b6'
down_revision: Union[str, Sequence[str], None] = 'f15a6b7c8d9e'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'invalidated_sessions',
        sa.Column('user_id', sa.Integer(), nullable=False),
        sa.Column('sid', sa.String(length=32), nullable=False),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('user_id', 'sid'),
    )
    op.create_index(
        'ix_invalidated_sessions_expires_at', 'invalidated_sessions', ['expires_at'],
    )


def downgrade() -> None:
    op.drop_index('ix_invalidated_sessions_expires_at', table_name='invalidated_sessions')
    op.drop_table('invalidated_sessions')
