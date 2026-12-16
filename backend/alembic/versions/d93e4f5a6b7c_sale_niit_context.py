"""Store sale NIIT filing status and pre-sale household MAGI.

Revision ID: d93e4f5a6b7c
Revises: c82d6715df39
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "d93e4f5a6b7c"
down_revision: Union[str, Sequence[str], None] = "c82d6715df39"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("sales", sa.Column("niit_filing_status", sa.String(length=40), nullable=True))
    # EncryptedFloat persists ciphertext in a VARCHAR column.
    op.add_column("sales", sa.Column("niit_pre_sale_magi", sa.String(), nullable=True))
    op.add_column("sales", sa.Column("niit_income_source", sa.String(length=20), nullable=True))


def downgrade() -> None:
    op.drop_column("sales", "niit_income_source")
    op.drop_column("sales", "niit_pre_sale_magi")
    op.drop_column("sales", "niit_filing_status")
