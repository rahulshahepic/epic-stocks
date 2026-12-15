"""Rewrap the operational and support keys without changing their plaintext."""
import base64
import hashlib
import os

from alembic import op
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import sqlalchemy as sa

revision = "b896c71ae204"
down_revision = "b991cb837d20"
branch_labels = depends_on = None


def _convert(db, forward):
    from scaffold import crypto

    def convert(blob, binding):
        if not crypto.encryption_enabled():
            raise RuntimeError("KEY_ENCRYPTION_KEY required to rewrap stored keys")
        raw = crypto._open_key(blob, binding)
        if blob.startswith("v2:") == forward:
            return blob
        if forward:
            return crypto._seal_key(raw, binding)
        nonce = os.urandom(12)
        cipher = AESGCM(hashlib.sha256(crypto._KEK.encode()).digest())
        return base64.b64encode(nonce + cipher.encrypt(nonce, raw, binding)).decode()

    settings = sa.table("system_settings", sa.column("key"), sa.column("value"))
    reports = sa.table("sensitive_reports", sa.column("report_id"), sa.column("wrapped_key"))
    for table, ident, wrapped in (
        (settings, settings.c.key, settings.c.value),
        (reports, reports.c.report_id, reports.c.wrapped_key),
    ):
        query = sa.select(ident, wrapped)
        if table is settings:
            query = query.where(ident == "master_key")
        for key, blob in db.execute(query.with_for_update()):
            binding = None if table is settings else f"epic-stocks:report:v1:{key}:key:0".encode()
            replacement = convert(blob, binding)
            if replacement != blob:
                db.execute(table.update().where(ident == key).values({wrapped: replacement}))


def upgrade():
    _convert(op.get_bind(), True)


def downgrade():
    _convert(op.get_bind(), False)
