"""Which error messages an MCP tool caller is allowed to see (#1105, #1108).

Only an explicit PublicValidationError may show its message to the caller:
it is written for them. A plain ValueError raised anywhere inside tool
execution or result construction is an unexpected failure — the caller gets
the generic answer and the detail stays in the server log. Both dispatch
paths (user tools and admin tools) follow the same rule.

The same file covers the admin audit-journal bounds: the shared block-email
service enforces the MCP schema's 254-character email limit itself, and the
journal bounds redaction work at its input boundary.
"""
import os
from unittest.mock import patch

import pytest

from app.mcp.tools import REGISTRY, Tool, object_schema, register
from scaffold.errors import PublicValidationError
from scaffold.oauth import admin_actions, admin_journal
from scaffold.oauth.admin_actions import Actor
from tests.conftest import register_user
from tests.test_mcp_admin import _connect_admin, _rpc
from tests.test_mcp_tools import Mcp

PUBLIC_MESSAGE = "That date does not exist in the statement"
INTERNAL_MESSAGE = "row 4417 of pg_catalog said something private"


def _raising(error):
    def handler(ctx, arguments):
        raise error
    return handler


@pytest.fixture
def probe_tools():
    names = []
    for suffix, scope, error in (
        ("public", "equity:read", PublicValidationError(PUBLIC_MESSAGE)),
        ("internal", "equity:read", ValueError(INTERNAL_MESSAGE)),
        ("admin_public", "admin:read", PublicValidationError(PUBLIC_MESSAGE)),
        ("admin_internal", "admin:read", ValueError(INTERNAL_MESSAGE)),
    ):
        name = f"probe_{suffix}"
        register(Tool(
            name=name, title=name, description="Error-path probe.",
            input_schema=object_schema({}), scope=scope,
            handler=_raising(error),
        ))
        names.append(name)
    yield
    for name in names:
        REGISTRY.pop(name, None)


def test_user_dispatch_shows_only_public_validation_messages(client, probe_tools):
    register_user(client)
    mcp = Mcp(client, scope="equity:read")
    assert mcp.error("probe_public") == PUBLIC_MESSAGE
    message = mcp.error("probe_internal")
    assert message == "The server could not complete that request"
    assert INTERNAL_MESSAGE not in message


def test_admin_dispatch_shows_only_public_validation_messages(client, probe_tools):
    with patch.dict(os.environ, {"ADMIN_EMAIL": "admin@example.com"}):
        register_user(client, "admin@example.com")
        tokens = _connect_admin(client)

        def call(name):
            result = _rpc(client, tokens["access_token"], "tools/call",
                          {"name": name, "arguments": {}})
            return result["content"][0]["text"]

        assert call("probe_admin_public") == PUBLIC_MESSAGE
        message = call("probe_admin_internal")
        assert message == "The server could not complete that request"
        assert INTERNAL_MESSAGE not in message


def test_admin_dispatch_shows_shared_service_public_errors(client, db_session):
    """The bespoke refusal types of the shared services the admin tools call
    are public errors: their messages reach the caller verbatim (#1105
    re-review — these subclasses were easy to miss in the conversion)."""
    from scaffold import email_settings, sensitive_reports

    def missing_report(ctx, arguments):
        return sensitive_reports._report(ctx.db, 999_999)

    def stale_sender(ctx, arguments):
        return email_settings.set_sender(
            ctx.db, "Sender", "sender@example.com",
            expected_from="stale-sender@example.com")

    names = []
    for name, handler in (("probe_missing_report", missing_report),
                          ("probe_stale_sender", stale_sender)):
        register(Tool(
            name=name, title=name, description="Error-path probe.",
            input_schema=object_schema({}), scope="admin:read",
            handler=handler,
        ))
        names.append(name)
    try:
        with patch.dict(os.environ, {"ADMIN_EMAIL": "admin@example.com"}):
            register_user(client, "admin@example.com")
            tokens = _connect_admin(client)

            def call(name):
                result = _rpc(client, tokens["access_token"], "tools/call",
                              {"name": name, "arguments": {}})
                return result["content"][0]["text"]

            assert call("probe_missing_report") == \
                "Private report material is unavailable or expired"
            assert call("probe_stale_sender") == \
                "The email sender changed. Reload the current sender and try again."
    finally:
        for name in names:
            REGISTRY.pop(name, None)


def test_block_email_limit_lives_in_the_shared_service(db_session):
    actor = Actor(via="browser", email="admin@example.com")
    with pytest.raises(PublicValidationError, match="254"):
        admin_actions.block_email(db_session, actor, "a" * 245 + "@example.com", None)
    # Exactly at the limit still works, and the row is the journal's subject.
    entry = admin_actions.block_email(db_session, actor, "a" * 242 + "@example.com", None)
    assert entry.email == "a" * 242 + "@example.com"


def test_journal_scrub_bounds_input_and_keeps_redaction():
    secret_url = "https://hooks.example.com/callback?token=raw-secret-value"
    # A URL inside the bound is still redacted to its safe form.
    scrubbed = admin_journal.scrub(f"see {secret_url} for details")
    assert "raw-secret-value" not in scrubbed
    assert "hooks.example.com" in scrubbed
    # An oversized value is cut at the input boundary: bounded output, and a
    # secret sitting past the cut is dropped rather than retained raw.
    oversized = "x" * (admin_journal.MAX_SCRUB_LEN + 100) + " " + secret_url
    scrubbed = admin_journal.scrub(oversized)
    assert len(scrubbed) <= admin_journal.MAX_SCRUB_LEN
    assert "raw-secret-value" not in scrubbed
    # An already-safe historical entry passes through unchanged.
    safe = admin_journal.safe_url(secret_url)
    assert admin_journal.scrub(safe, "redirect_uri") == safe
    # Collections are bounded too.
    many = admin_journal.scrub([secret_url] * (admin_journal.MAX_SCRUB_ITEMS + 50))
    assert len(many) == admin_journal.MAX_SCRUB_ITEMS
    assert all("raw-secret-value" not in item for item in many)
