"""Fictional staging test account access, independent of ordinary admin permissions."""
from scaffold import staging_review
from scaffold.oauth.scopes import ADMIN_STAGING_TEST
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
