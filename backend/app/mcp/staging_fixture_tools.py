"""Scoped administration of registered fictional staging equity fixtures.

No session is minted and no ordinary User MCP grant changes target. All
financial operations use the normal record handlers and change-set service.
"""
from contextlib import contextmanager
from datetime import timedelta

from scaffold import reviewers, staging_review, test_users
from scaffold.errors import PublicValidationError
from scaffold.models import InternalTestAccount, MCPTestAccount, ReviewerAccount, User
from scaffold.oauth import admin_actions
from scaffold.synthetic_accounts import RETENTION_DAYS, account_lock, synthetic_key
from services import diagnostics

MODELS = {
    "workspace": MCPTestAccount,
    "internal": InternalTestAccount,
    "directory": ReviewerAccount,
}
SECTIONS = ("grants", "loans", "prices", "sales", "loan_payments", "interest_checkpoints")


def _model(kind):
    if not isinstance(kind, str) or kind not in MODELS:
        raise PublicValidationError("Choose a registered fictional fixture kind.")
    return MODELS[kind]


def _int(value, name, minimum=1, maximum=2147483647):
    if type(value) is not int or not minimum <= value <= maximum:
        raise PublicValidationError(f"Invalid {name}.")
    return value


def _user_for(db, kind, row):
    if row is None:
        return None
    uid = row.synthetic_id if kind == "workspace" else row.user_id
    user = db.get(User, uid, populate_existing=True)
    if not user or not user.is_synthetic or user.is_admin or user.is_content_admin:
        return None
    if kind == "workspace":
        if user.id == row.user_id or user.provider_name != "synthetic" or not user.email.endswith("@example.invalid"):
            return None
    elif kind == "internal" and not test_users.identity(user):
        return None
    elif kind == "directory" and not reviewers.identity(user):
        return None
    return user


def _receipt(kind, row):
    result = {"kind": kind, "fixture_id": row.id, "scenario": row.scenario,
              "fixture_version": row.fixture_version, "generation": row.generation}
    if kind == "workspace":
        result["source"] = "browser" if row.grant_id is None else "user_mcp"
        result["active"] = test_users.aware(row.last_used_at) > staging_review._now() - timedelta(days=RETENTION_DAYS)
    else:
        result["active"] = not row.revoked_at and bool(row.credential_hash) and test_users.aware(row.expires_at) > staging_review._now()
        result["expires_at"] = test_users.aware(row.expires_at).isoformat()
        if kind == "internal":
            result["pr"] = row.review_pr
    return result


def _response():
    return {"environment": "staging", "synthetic": True, "api_build": diagnostics.identity()["api_build"]}


def list_fixtures(ctx, args):
    staging_review._live_grant(ctx.db, ctx.connector.grant.id)
    if set(args) - {"kind", "after_id", "limit"}:
        raise PublicValidationError("Unexpected fixture list parameters.")
    kind = args.get("kind")
    model = _model(kind)
    after = _int(args.get("after_id", 0), "after_id", minimum=0)
    limit = _int(args.get("limit", 50), "limit", maximum=100)
    rows = ctx.db.query(model).filter(model.id > after).order_by(model.id).limit(limit + 1).all()
    page = rows[:limit]
    fixtures = [_receipt(kind, row) for row in page if _user_for(ctx.db, kind, row)]
    return {**_response(), "fixtures": fixtures, "next_after_id": page[-1].id if len(rows) > limit else None}


def _target(ctx, args):
    kind = args.get("kind")
    model = _model(kind)
    ident = _int(args.get("fixture_id"), "fixture_id")
    row = ctx.db.get(model, ident, populate_existing=True)
    user = _user_for(ctx.db, kind, row)
    if not user or not _receipt(kind, row)["active"]:
        raise PublicValidationError("Active fictional fixture not found.")
    if args.get("generation") != row.generation:
        raise PublicValidationError("Fixture generation changed; list fixtures again.")
    lock_id = row.user_id if kind == "workspace" else user.id
    return kind, row, user, lock_id


@contextmanager
def _locked_fixture(ctx, args, *, shared):
    grant, actor = staging_review._live_grant(ctx.db, ctx.connector.grant.id)
    kind, row, user, lock_id = _target(ctx, args)
    uid = user.id
    with account_lock(ctx.db, lock_id, shared=shared):
        grant, actor = staging_review._live_grant(ctx.db, ctx.connector.grant.id)
        kind, row, user, current_lock = _target(ctx, args)
        if current_lock != lock_id or user.id != uid:
            raise PublicValidationError("Fixture changed; list fixtures again.")
        yield grant, actor, _receipt(kind, row), uid


@contextmanager
def _financial_context(ctx, uid):
    previous = ctx.active_user
    with synthetic_key(ctx.db, uid):
        try:
            ctx.active_user = ctx.db.get(User, uid, populate_existing=True)
            if not ctx.active_user or not ctx.active_user.is_synthetic:
                raise PublicValidationError("Fictional fixture unavailable.")
            yield
        finally:
            ctx.active_user = previous
            ctx.db.rollback()


def read_records(ctx, args):
    from app.mcp import read_tools
    from scaffold.models import LoanPayment
    if set(args) - {"kind", "fixture_id", "generation", "section"}:
        raise PublicValidationError("Unexpected fixture read parameters.")
    section = args.get("section")
    if not isinstance(section, str) or section not in SECTIONS:
        raise PublicValidationError("Choose a supported equity record section.")
    # Fixed functions only. Never dispatch an arbitrary tool as this account.
    readers = {
        "grants": read_tools._list_grants, "loans": read_tools._list_loans,
        "prices": lambda c, _: read_tools._list_prices(c, {"include_projections": True}),
        "sales": read_tools._list_sales,
        "interest_checkpoints": read_tools._list_interest_checkpoints,
        "loan_payments": lambda c, _: {"loan_payments": read_tools._rows(LoanPayment, c.user, c.db, LoanPayment.date)},
    }
    with _locked_fixture(ctx, args, shared=True) as (_, _, receipt, uid):
        with _financial_context(ctx, uid):
            return {**_response(), "fixture": receipt, **readers[section](ctx, {})}


def change_records(ctx, args):
    from app.mcp.equity_tools import _apply
    if set(args) - {"kind", "fixture_id", "generation", "changes", "confirm"}:
        raise PublicValidationError("Unexpected fixture change parameters.")
    with _locked_fixture(ctx, args, shared=False) as (grant, actor, receipt, uid):
        def apply():
            with _financial_context(ctx, uid):
                return {**_response(), "fixture": receipt,
                        **_apply(ctx, {"changes": args.get("changes"), "confirm": args.get("confirm")})}
        if args.get("confirm") is None:
            return apply()
        # The underlying change confirmation is tied to the target account,
        # record versions, values, and expiring preview. Journal only the
        # fixture reference and applied status, not financial data or tokens.
        errors = []
        def change():
            try:
                result = apply()
            except ValueError as exc:
                errors.append(exc)
                raise ValueError("Fictional fixture change rejected.") from None
            return result, {"applied": result["applied"]}
        try:
            return admin_actions._run(ctx.db, staging_review._actor(grant, actor),
                                      "staging_fixture_change", "staging_" + receipt["kind"],
                                      receipt["fixture_id"], None, change)
        except ValueError:
            if errors:
                raise errors[0] from None
            raise
