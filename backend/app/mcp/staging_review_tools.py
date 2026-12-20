"""Fictional staging test account access, independent of ordinary admin permissions."""
from app.changes import KINDS, MAX_CHANGES
from scaffold import staging_review
from scaffold.oauth.scopes import ADMIN_STAGING_TEST
from . import staging_fixture_tools
from .tools import Tool, object_schema, register

_ID = {"type": "integer", "minimum": 1, "maximum": 2147483647}
_HEAD = {"type": "string", "pattern": "^[0-9a-f]{40}$"}


def _prepare(ctx, args):
    return staging_review.prepare(ctx.db, ctx.connector.grant.id, args.get("pr"), args.get("head"),
                                  args.get("scenario", "established"))


def _pair(ctx, args):
    return staging_review.authorize(ctx.db, ctx.connector.grant.id, args.get("account_id"), args.get("head"),
                                    args.get("pairing_id"))


register(Tool(name="admin_prepare_review_account", title="Prepare fictional staging PR test account",
              description="Prepare or reuse one expiring fictional staging account per PR. PR number and full head identify the test evidence, not an approval. Returns the account ID and browser page, never a credential.",
              input_schema=object_schema({"pr": _ID, "head": _HEAD, "scenario": {"type": "string", "enum": ["early", "established", "exit", "empty"]}}, ["pr", "head"]),
              scope=ADMIN_STAGING_TEST, handler=_prepare, read_only=False, idempotent=True, blocking_io=True, staging_only=True))
register(Tool(name="admin_pair_review_browser", title="Pair browser with fictional staging test account",
              description="Open the staging pairing page in your own signed-out browser. Send its public pairing ID with the fictional PR account ID and full head. Continue in the same browser after pairing. No credentials are returned.",
              input_schema=object_schema({"account_id": _ID, "head": _HEAD, "pairing_id": {"type": "string", "pattern": "^[0-9a-f]{64}$"}}, ["account_id", "head", "pairing_id"]),
              scope=ADMIN_STAGING_TEST, handler=_pair, read_only=False, idempotent=False, blocking_io=True, staging_only=True))


# The separate staging-test permission also covers the registered fictional
# equity workspaces; ordinary User MCP grants remain bound to their own fixture.
_KIND = {"type": "string", "enum": list(staging_fixture_tools.MODELS)}
_TARGET = {"kind": _KIND, "fixture_id": _ID, "generation": {"type": "string"}}
_TARGET_REQUIRED = list(_TARGET)

register(Tool(name="admin_list_staging_fixtures", title="List fictional staging fixtures",
              description="List registered fictional staging fixtures by kind (workspace includes User MCP and browser demo, internal includes shared PR accounts, directory includes reviewer fixtures). No credentials or financial values. Page with next_after_id.",
              input_schema=object_schema({"kind": _KIND, "after_id": {"type": "integer", "minimum": 0},
                                          "limit": {"type": "integer", "minimum": 1, "maximum": 100}}, ["kind"]),
              scope=ADMIN_STAGING_TEST, handler=staging_fixture_tools.list_fixtures, staging_only=True))
register(Tool(name="admin_read_staging_fixture", title="Read fictional staging equity records",
              description="Read equity records, including IDs and versions, from an explicitly selected active fictional fixture. Use only the kind, fixture_id and generation from admin_list_staging_fixtures.",
              input_schema=object_schema({**_TARGET, "section": {"type": "string", "enum": list(staging_fixture_tools.SECTIONS)}},
                                         [*_TARGET_REQUIRED, "section"]),
              scope=ADMIN_STAGING_TEST, handler=staging_fixture_tools.read_records, blocking_io=True, staging_only=True))
register(Tool(name="admin_change_staging_fixture", title="Preview or apply fictional staging equity changes",
              description="Restore or edit equity records on a selected fictional fixture. First omit confirm to preview; inspect and confirm only intended changes using the returned token. Read record IDs and versions first. This never edits real accounts or changes ordinary connector isolation.",
              input_schema=object_schema({**_TARGET, "changes": {"type": "array", "maxItems": MAX_CHANGES,
                  "items": {"type": "object", "properties": {"kind": {"type": "string", "enum": list(KINDS)},
                            "action": {"type": "string", "enum": ["create", "update", "delete"]},
                            "id": {"type": "integer"}, "version": {"type": "integer"}, "values": {"type": "object"},
                            "note": {"type": "string"}}, "required": ["kind", "action"]}},
                  "confirm": {"type": "string"}}, [*_TARGET_REQUIRED, "changes"]),
              scope=ADMIN_STAGING_TEST, handler=staging_fixture_tools.change_records, read_only=False,
              destructive=True, idempotent=False, blocking_io=True, staging_only=True))
