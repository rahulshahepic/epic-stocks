"""A separately consented staging review connection cannot operate Site Admin."""
from scaffold import staging_review
from scaffold.oauth.scopes import ADMIN_REVIEW
from .tools import Tool, object_schema, register

_ID = {"type": "integer", "minimum": 1, "maximum": 2147483647}
_HEAD = {"type": "string", "pattern": "^[0-9a-f]{40}$"}


def _prepare(ctx, args):
    return staging_review.prepare(ctx.db, ctx.connector.grant.id, args.get("pr"), args.get("head"),
                                  args.get("scenario", "established"))


def _pair(ctx, args):
    return staging_review.authorize(ctx.db, ctx.connector.grant.id, args.get("account_id"), args.get("head"),
                                    args.get("pairing_id"), reviewer=args.get("reviewer"))


register(Tool(name="admin_prepare_review_account", title="Prepare fictional staging PR review account",
              description="Provision an expiring internal fictional account for a live staging feature PR that this named assistant implemented. Returns the account ID only, never a password. Open a draft PR before preparing. Use the resulting browser URL in your normal separate browser.",
              input_schema=object_schema({"pr": _ID, "head": _HEAD, "scenario": {"type": "string", "enum": ["early", "established", "exit", "empty"]}}, ["pr", "head"]),
              scope=ADMIN_REVIEW, handler=_prepare, read_only=False, idempotent=True, blocking_io=True, staging_only=True))
register(Tool(name="admin_pair_review_browser", title="Pair browser with fictional staging review account",
              description="Open the staging review browser URL in your own signed-out browser. Send its public pairing ID with the PR's fictional account ID and current head. Select reviewer=true only if you own the live independent claim, otherwise false only for the preparing implementer. Continue in that same browser after approval. No credentials are returned.",
              input_schema=object_schema({"account_id": _ID, "head": _HEAD, "pairing_id": {"type": "string", "pattern": "^[0-9a-f]{64}$"}, "reviewer": {"type": "boolean"}}, ["account_id", "head", "pairing_id", "reviewer"]),
              scope=ADMIN_REVIEW, handler=_pair, read_only=False, idempotent=False, blocking_io=True, staging_only=True))
