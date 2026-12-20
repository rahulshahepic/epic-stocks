"""The read tools.

Each one is a thin call through to the service function the matching HTTP
endpoint uses — mostly the `_get_*_data(user, db)` helpers in app/routers/,
which already take an arbitrary user because the sharing feature needed that
first. That is deliberate: an assistant and the web app must not be able to
disagree about what a user's vesting schedule says.

Tool names are verbs and nouns, one job each, because that is what a model
picks correctly from a list.
"""
from bisect import bisect_right
from datetime import date
import math

from scaffold.models import Grant, Loan, Price, Sale
from scaffold.oauth.scopes import COMP_READ, EQUITY_READ
from scaffold.errors import PublicValidationError
from .accounts import ACCOUNT_PROPERTY, resolve_account
from .tools import Tool, ToolContext, object_schema, register
from services.price_state import price_metadata
from app.loan_state import loan_is_drawn
from app.financial_literacy import TERMS as _PLAIN_TERMS

MAX_EVENTS = 2000
DEFAULT_EVENT_LIMIT = 500


# ── argument handling ───────────────────────────────────────────────────────
#
# Arguments arrive from a language model, so every one of them is untrusted and
# possibly the wrong type. A bad argument raises PublicValidationError, which the transport
# reports as a failed tool call the model can read and correct — never as an
# exception, which would be a 500 and an error_logs row.

def _account(ctx: ToolContext, args: dict):
    return resolve_account(ctx.user, args.get("account"), ctx.db)


def _opt_date(args: dict, key: str) -> date | None:
    raw = args.get(key)
    if raw in (None, ""):
        return None
    if not isinstance(raw, str):
        raise PublicValidationError(f"'{key}' must be a date string like 2027-03-31")
    try:
        return date.fromisoformat(raw.strip())
    except ValueError:
        raise PublicValidationError(f"'{raw}' is not a valid date — use YYYY-MM-DD") from None


def _opt_int(args: dict, key: str) -> int | None:
    raw = args.get(key)
    if raw in (None, ""):
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
        raise PublicValidationError(f"'{key}' must be a whole number")
    try:
        value = int(str(raw).strip())
    except ValueError:
        raise PublicValidationError(f"'{raw}' is not a whole number") from None
    return value


def _opt_float(args: dict, key: str) -> float | None:
    raw = args.get(key)
    if raw in (None, ""):
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
        raise PublicValidationError(f"'{key}' must be a number")
    try:
        return float(str(raw).strip())
    except ValueError:
        raise PublicValidationError(f"'{raw}' is not a number") from None


def _flag(args: dict, key: str) -> bool:
    value = args.get(key)
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in ("true", "yes", "1")
    return bool(value)


def _as_date(value) -> date | None:
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value:
        try:
            return date.fromisoformat(value[:10])
        except ValueError:
            return None
    return None


def _rows(model, owner, db, order):
    return [
        {c.name: getattr(row, c.name) for c in model.__table__.columns if c.name not in {"user_id", "announcement_notified_at"}}
        for row in db.query(model).filter(model.user_id == owner.id).order_by(order).all()
    ]


_ACCOUNT_ONLY = object_schema({"account": ACCOUNT_PROPERTY})


# ── equity ──────────────────────────────────────────────────────────────────

def _get_dashboard(ctx: ToolContext, args: dict):
    from app.routers.events import _get_dashboard_data

    # Bounded to today. Left unbounded this reports the *end* of the timeline,
    # which on an account carrying price projections is years out — an assistant
    # read `current_price` as the current price and it was a projected 2034 one.
    payload = _get_dashboard_data(_account(ctx, args), ctx.db, as_of=date.today())
    # An estimate whose date has since passed with no real valuation behind it
    # is still the price in effect. The flag alone is easy to skim past.
    if payload.get("price_is_estimate"):
        payload["projection_warning"] = (
            "The applicable price is tentative pending an actual announcement. It is a planning assumption, "
            "not a real valuation, so every figure here is derived from it. "
            "Say so before quoting any of them."
        )
    return payload


register(Tool(
    name="get_dashboard",
    financial_output=True,
    title="Equity summary",
    description=(
        "Today's direct stock position: `total_stock_value` includes held vested "
        "shares at `stock_valuation_price` and already-purchased unvested shares "
        "at cost; `net_equity` subtracts `outstanding_loan_balance` and "
        "`accrued_unbooked_interest`. `interest_reconciliation` says whether interest is calculated, "
        "partially reconciled, or reconciled through a statement cutoff and estimated afterward. Use these directly "
        "for net worth, not vested_shares times price or future scheduled shares. "
        "Read `basis`: `vested_shares` includes shares since sold or exchanged; "
        "`held_vested_shares` is what remains. `shares_at_end_of_schedule` "
        "is the full scheduled count, not current holdings. "
        "`total_loan_principal` is gross live principal; `outstanding_loan_balance` "
        "also nets early payments and settled loans. If "
        "`price_is_estimate` is true these figures rest on a price the user "
        "projected rather than a real valuation, and you must say so. When no "
        "price exists, stock value and net equity are null, not zero."
    ),
    input_schema=_ACCOUNT_ONLY,
    scope=EQUITY_READ,
    handler=_get_dashboard,
))


def _list_events(ctx: ToolContext, args: dict):
    from app.routers.events import _get_events_data

    owner = _account(ctx, args)
    start, end = _opt_date(args, "from_date"), _opt_date(args, "to_date")
    if start and end and start > end:
        raise PublicValidationError("'from_date' is after 'to_date'")

    kinds = args.get("event_types")
    if kinds is not None:
        if not isinstance(kinds, list) or not all(isinstance(k, str) for k in kinds):
            raise PublicValidationError("'event_types' must be a list of strings")
        kinds = {k.strip().lower() for k in kinds}

    limit = _opt_int(args, "limit") or DEFAULT_EVENT_LIMIT
    limit = max(1, min(limit, MAX_EVENTS))

    today = date.today()
    prices = (ctx.db.query(Price).filter(Price.user_id == owner.id)
              .order_by(Price.effective_date).all())
    price_dates = [p.effective_date for p in prices]
    priced_to = max((p.effective_date for p in prices
                     if not p.is_estimate and p.effective_date <= today), default=None)

    events = _get_events_data(owner, ctx.db)
    selected = []
    for event in events:
        when = event.get("date")
        if start and (not when or when < start.isoformat()):
            continue
        if end and (not when or when > end.isoformat()):
            continue
        if kinds and str(event.get("event_type", "")).lower() not in kinds:
            continue
        when_date = _as_date(when)
        event = dict(event)
        # Match the shared timeline: the first row supplies its initial price,
        # then each effective date replaces it, including on that date itself.
        price = None
        if prices and when_date:
            price = prices[max(0, bisect_right(price_dates, when_date) - 1)]
        if price:
            event.update(price_metadata(price))
        event["price_is_estimate"] = bool(price and price_metadata(price)["price_is_estimate"])
        event["valuation_is_projected"] = bool(
            when_date and (when_date > today or event["price_is_estimate"])
        )
        selected.append(event)

    shown = selected[:limit]
    projected = sum(1 for e in shown if e["valuation_is_projected"])
    payload = {
        "events": shown,
        "returned": len(shown),
        "matched": len(selected),
        # Say so rather than letting the model total a truncated list and
        # present the answer as complete.
        "truncated": len(selected) > limit,
        "priced_to": priced_to.isoformat() if priced_to else None,
    }
    if projected:
        payload["projection_warning"] = (
            f"{projected} of these events are future-dated or use an estimated "
            "price. Future monetary values are projections even when carrying "
            "forward a real price; price_is_estimate identifies prices the user "
            "assumed for planning, including estimates whose dates have passed. "
            "The scheduled dates and share counts are known; the money is not "
            "a confirmed future valuation. Say which is which, and do not total "
            "projected figures into a headline number."
        )
    return payload


register(Tool(
    name="list_events",
    financial_output=True,
    title="Vesting and cash-flow timeline",
    description=(
        "The computed timeline: vesting tranches, share price changes, loan "
        "payments and payoffs, sales, and the running totals after each. These "
        "are calculated from grants, prices and loans on every request, never "
        "stored, so this is always current. Filter by date range or event type "
        "rather than pulling everything. valuation_is_projected flags future "
        "events or an estimated price; price_is_estimate identifies the latter. "
        "priced_to is the newest real price effective date, not its expiry."
    ),
    input_schema=object_schema({
        "from_date": {"type": "string", "description": "Only events on or after this date (YYYY-MM-DD)."},
        "to_date": {"type": "string", "description": "Only events on or before this date (YYYY-MM-DD)."},
        "event_types": {
            "type": "array",
            "items": {"type": "string"},
            "description": (
                "Filter to these event types, e.g. ['Vesting'], ['Share Price'], "
                "['Sale']. Case-insensitive. Omit for all types."
            ),
        },
        "limit": {
            "type": "integer",
            "description": f"Maximum events to return. Default {DEFAULT_EVENT_LIMIT}, ceiling {MAX_EVENTS}.",
        },
        "account": ACCOUNT_PROPERTY,
    }),
    scope=EQUITY_READ,
    handler=_list_events,
))


def _list_grants(ctx: ToolContext, args: dict):
    from services.vesting import schedule_of
    owner = _account(ctx, args)
    rows = _rows(Grant, owner, ctx.db, Grant.year)
    stored = {g.id: g for g in ctx.db.query(Grant).filter(Grant.user_id == owner.id)}
    for r in rows:
        r["vesting"] = [{"date": d.isoformat(), "shares": n} for d, n in schedule_of(stored[r["id"]])]
    return {"grants": rows}


register(Tool(
    name="list_grants",
    financial_output=True,
    title="Equity grants",
    description=(
        "Every grant on the account: id and version (for apply_changes), year, "
        "type, share count, purchase price per share, exercise date, and its "
        "vesting schedule as dated rows (`vesting`; vest_start/periods are its "
        "first date and count). Use "
        "`explain` with topic 'grant_types' for what each type means for tax."
    ),
    input_schema=_ACCOUNT_ONLY,
    scope=EQUITY_READ,
    handler=_list_grants,
))


def _list_loans(ctx: ToolContext, args: dict):
    """Every loan on file, each saying whether it is still owed.

    A refinance chain keeps every link as a row. Listed flat with a balance on
    each, the four links of one 76k debt read as four debts — and a reader
    totalling the column gets 305k. History is worth keeping, so the rows stay;
    what changes is that a row now says which of the four states it is in and
    carries a balance that matches.
    """
    from scaffold.models import LoanPayment
    from app.routers.events import _compute_outstanding_principal

    owner = _account(ctx, args)
    today = date.today()
    loans_db = ctx.db.query(Loan).filter(Loan.user_id == owner.id).order_by(Loan.due_date).all()
    payments = ctx.db.query(LoanPayment).filter(LoanPayment.user_id == owner.id).all()
    sales = ctx.db.query(Sale).filter(Sale.user_id == owner.id).all()

    paid: dict[int, float] = {}
    for payment in payments:
        if payment.date <= today:
            paid[payment.loan_id] = paid.get(payment.loan_id, 0.0) + payment.amount
    # `ln.id != ln.refinances_loan_id`: a row pointing at itself supersedes
    # nothing, and reading it as superseded marked a live loan settled.
    successor = {
        ln.refinances_loan_id: ln.id for ln in loans_db
        if ln.refinances_loan_id and ln.refinances_loan_id != ln.id and loan_is_drawn(ln, today)
    }
    settled_by_sale = {s.loan_id for s in sales if s.loan_id is not None and s.date <= today}

    loans = _rows(Loan, owner, ctx.db, Loan.due_date)
    for loan in loans:
        already = paid.get(loan["id"], 0.0)
        loan["paid_early"] = round(already, 2)
        loan["superseded_by_loan_id"] = successor.get(loan["id"])
        if loan["id"] in successor:
            loan["status"] = "refinanced"
        elif loan["id"] in settled_by_sale:
            loan["status"] = "settled"
        elif not loan_is_drawn(loan, today):
            loan["status"] = "not_yet_drawn"
        else:
            loan["status"] = "outstanding"
        loan["balance"] = (
            round(max(0.0, (loan.get("amount") or 0.0) - already), 2)
            if loan["status"] == "outstanding" else 0.0
        )

    return {
        "loans": loans,
        # The app's own figure, not a second opinion computed here.
        "total_outstanding": round(
            _compute_outstanding_principal(loans_db, payments, sales, today), 2
        ),
        "note": (
            "`status` says whether a loan is still owed. Only `outstanding` rows "
            "carry a balance; `refinanced` ones were settled by the loan named in "
            "`superseded_by_loan_id`, `settled` ones by a sale, and "
            "`not_yet_drawn` ones have a future disbursement date or loan year. Refinance history is "
            "kept, so never total `amount` across rows — that counts one debt "
            "once per link in its chain. total_outstanding nets early payments; "
            "get_dashboard's total_loan_principal is the gross principal of the "
            "same live loans, so the two differ by whatever has been paid early."
        ),
    }


register(Tool(
    name="list_loans",
    financial_output=True,
    title="Loans against equity",
    description=(
        "Loans tied to grants — the ones that funded a purchase, plus interest "
        "and tax loans: amount, interest rate, due date, early payments made and "
        "the balance outstanding. Refinanced loans stay on the list as history "
        "with `status: refinanced` and a zero balance; read `status` before "
        "treating any row as money owed, and use `total_outstanding` rather than "
        "adding the rows up."
    ),
    input_schema=_ACCOUNT_ONLY,
    scope=EQUITY_READ,
    handler=_list_loans,
))


def _list_prices(ctx: ToolContext, args: dict):
    """Report the applicable price and its certainty separately from future projections."""
    owner = _account(ctx, args)
    today = date.today()
    rows = _rows(Price, owner, ctx.db, Price.effective_date)

    actual = [p for p in rows if not p.get("is_estimate")]
    projected = [p for p in rows if p.get("is_estimate")]

    in_effect = next((p for p in reversed(rows) if _as_date(p.get("effective_date"))
                      and _as_date(p["effective_date"]) <= today), None)
    last_confirmed = next((p for p in reversed(actual) if _as_date(p.get("effective_date"))
                           and _as_date(p["effective_date"]) <= today), None)

    payload = {
        "current_price": in_effect.get("price") if in_effect else None,
        "current_price_date": in_effect.get("effective_date") if in_effect else None,
        "price_is_estimate": bool(in_effect and in_effect.get("is_estimate")),
        "expected_announcement_date": in_effect.get("expected_announcement_date") if in_effect else None,
        "last_confirmed_price": last_confirmed.get("price") if last_confirmed else None,
        "last_confirmed_price_date": last_confirmed.get("effective_date") if last_confirmed else None,
        "prices": actual,
        "note": (
            "current_price is the price applicable today in the app. Check "
            "price_is_estimate before calling it a confirmed valuation. "
            "prices contains confirmed valuations only."
        ),
    }
    if in_effect is None:
        payload["note"] += " This account has no current price dated on or before today."
    elif in_effect.get("is_estimate"):
        payload["note"] += " The applicable price is tentative until an actual announcement is recorded."

    if _flag(args, "include_projections"):
        payload["projected_prices"] = projected
        payload["projection_warning"] = (
            "These are the user's own assumptions entered into the app's "
            "planner, not confirmed valuations and not a forecast by anyone else. "
            "Past-dated assumptions apply to current app figures but remain tentative. "
            "Never use a future-dated projection as today's price or total "
            "assumed figures without saying they are tentative."
        )
    elif projected:
        payload["note"] += (
            f" The account also holds {len(projected)} projected price(s) the "
            "user entered for planning; pass include_projections to see them."
        )
    return payload


register(Tool(
    name="list_prices",
    financial_output=True,
    title="Share price history",
    description=(
        "The share price history the account's figures are computed from: an "
        "applicable date and price per share, each applying until the next "
        "entry. current_price is the applicable price today, which may be "
        "tentative; price_is_estimate distinguishes it from a confirmed valuation."
    ),
    input_schema=object_schema({"account": ACCOUNT_PROPERTY, "include_projections": {"type": "boolean", "description": "Include tentative planning prices, including those already applicable."}}),
    scope=EQUITY_READ,
    handler=_list_prices,
))


def _list_sales(ctx: ToolContext, args: dict):
    owner = _account(ctx, args)
    return {"sales": _rows(Sale, owner, ctx.db, Sale.date)}


register(Tool(
    name="list_sales",
    financial_output=True,
    title="Share sales",
    description=(
        "Sales recorded on the account, past and planned: date, shares, price "
        "per share, and which lots were used. A future-dated sale is a plan, "
        "not something that happened."
    ),
    input_schema=_ACCOUNT_ONLY,
    scope=EQUITY_READ,
    handler=_list_sales,
))


def _estimate_sale(ctx: ToolContext, args: dict):
    from app.routers.sales import estimate_sale

    owner = _account(ctx, args)
    price = _opt_float(args, "price_per_share")
    if price is None:
        raise PublicValidationError("'price_per_share' is required — the price to model the sale at")
    if price <= 0:
        raise PublicValidationError("'price_per_share' must be greater than zero")

    shares = _opt_int(args, "shares")
    target = _opt_float(args, "target_net_cash")
    if shares is None and target is None:
        raise PublicValidationError(
            "Give either 'shares' (how many to sell) or 'target_net_cash' "
            "(how much cash is needed after tax)"
        )
    if shares is not None and target is not None:
        raise PublicValidationError("Give 'shares' or 'target_net_cash', not both")
    if shares is not None and shares <= 0:
        raise PublicValidationError("'shares' must be greater than zero")

    sale_date = _opt_date(args, "sale_date")
    niit_filing_status = args.get("niit_filing_status") or None
    allowed_statuses = {
        "single", "married_filing_jointly", "married_filing_separately",
        "head_of_household", "qualifying_surviving_spouse",
    }
    if niit_filing_status is not None and (
        not isinstance(niit_filing_status, str) or niit_filing_status not in allowed_statuses
    ):
        raise PublicValidationError(
            "'niit_filing_status' must be single, married_filing_jointly, "
            "married_filing_separately, head_of_household, or "
            "qualifying_surviving_spouse"
        )
    niit_pre_sale_magi = _opt_float(args, "niit_pre_sale_magi")
    if niit_pre_sale_magi is not None and (
        not math.isfinite(niit_pre_sale_magi) or not 0 <= niit_pre_sale_magi <= 100_000_000
    ):
        raise PublicValidationError("'niit_pre_sale_magi' must be between zero and 100,000,000")
    loan_id = _opt_int(args, "loan_id")
    if loan_id is not None and not ctx.db.query(Loan).filter(
        Loan.id == loan_id, Loan.user_id == owner.id,
    ).first():
        raise PublicValidationError(f"Loan {loan_id} was not found for this account")
    return estimate_sale(
        price_per_share=price,
        target_net_cash=target,
        shares=shares,
        sale_date=sale_date,
        loan_id=loan_id,
        grant_year=None,
        grant_type=None,
        niit_filing_status=niit_filing_status,
        niit_pre_sale_magi=niit_pre_sale_magi,
        user=owner,
        db=ctx.db,
    )


register(Tool(
    name="estimate_sale",
    financial_output=True,
    title="Estimate a sale",
    description=(
        "Model a sale without recording it: gross proceeds, estimated tax and "
        "net cash. Give 'shares' to price a specific number, or "
        "'target_net_cash' to work backwards to how many shares are needed to "
        "clear that much after tax. Nothing is saved. You supply "
        "price_per_share, so the answer is only as real as that price — use "
        "current_price from list_prices unless the user asks for a "
        "what-if, and say which you used. If price_is_estimate is true, "
        "describe the result as tentative."
    ),
    input_schema=object_schema({
        "price_per_share": {"type": "number", "description": "Price per share to model the sale at."},
        "shares": {"type": "integer", "description": "How many shares to sell."},
        "target_net_cash": {
            "type": "number",
            "description": "Cash needed after tax; the tool works out the share count.",
        },
        "sale_date": {"type": "string", "description": "Date of the sale (YYYY-MM-DD). Defaults to today."},
        "loan_id": {"type": "integer", "description": "Check whether the proceeds would clear this loan."},
        "niit_filing_status": {
            "type": "string",
            "enum": [
                "single", "married_filing_jointly", "married_filing_separately",
                "head_of_household", "qualifying_surviving_spouse",
            ],
            "description": "Tax filing status used for the federal NIIT threshold.",
        },
        "niit_pre_sale_magi": {
            "type": "number",
            "description": (
                "Estimated household modified adjusted gross income before this sale. "
                "The sale's net gain is added exactly once. Omit for a conservative maximum-NIIT quote."
            ),
        },
        "account": ACCOUNT_PROPERTY,
    }, required=["price_per_share"]),
    scope=EQUITY_READ,
    handler=_estimate_sale,
))


def _get_tax_breakdown(ctx: ToolContext, args: dict):
    from fastapi import HTTPException

    from app.routers.sales import get_sale_tax

    owner = _account(ctx, args)
    sale_id = _opt_int(args, "sale_id")
    if sale_id is None:
        raise PublicValidationError("'sale_id' is required — get it from list_sales")
    try:
        return get_sale_tax(sale_id, owner, ctx.db)
    except HTTPException as exc:
        # A missing sale is the model citing a stale id, not a server fault.
        raise PublicValidationError(f"No sale with id {sale_id} on this account") from exc


register(Tool(
    name="get_tax_breakdown",
    financial_output=True,
    title="Tax on a sale",
    description=(
        "The estimated tax working for one recorded sale: which lots it consumes, "
        "ordinary income, short- and long-term capital gains, and the tax on "
        "each. Get the sale id from list_sales."
    ),
    input_schema=object_schema({
        "sale_id": {"type": "integer", "description": "Which sale, from list_sales."},
        "account": ACCOUNT_PROPERTY,
    }, required=["sale_id"]),
    scope=EQUITY_READ,
    handler=_get_tax_breakdown,
))


# ── explanation ─────────────────────────────────────────────────────────────
#
# Without this an assistant guesses at how the scheme works, and equity schemes
# are exactly the thing a general model guesses wrong. The prose describes the
# data model, which is stable; every specific figure comes from the content
# tables at request time and none of it is hardcoded.

_TOPICS: dict[str, str] = {
    "vesting": (
        "Vesting is how ownership is earned over time. Until a tranche vests the "
        "shares cannot be sold. Each grant has a vesting start date and a number "
        "of periods; the timeline from list_events is computed from those, never "
        "stored, so it always reflects the current grants and prices."
    ),
    "grant_types": (
        "Purchase grants are bought at the grant-time fair market value, usually "
        "funded by a loan, and vesting only lifts the sale restriction. Catch-up, "
        "Free and Developer Bonus Shares grants have a zero cost basis, so the "
        "market value of each tranche is ordinary income at vest. Bonus grants "
        "are either kind: the earliest were pre-tax with a zero basis, later ones "
        "post-tax at market value and so behave like a purchase."
    ),
    "taxes": (
        "Two taxable moments. First, for zero-basis grants, the market value of "
        "each vesting tranche is ordinary income on the vest date, and that value "
        "becomes the cost basis; Epic withholds it through a Tax loan, which the "
        "app projects at the account's withholding rate until a statement books "
        "the real one. A purchase or post-tax bonus grant with an 83(b) election "
        "is no tax event at vest: its basis is what was paid (less any gain "
        "deferred by shares exchanged as a down payment) and its holding period "
        "starts at exercise. Without the election, the spread at each vest is "
        "ordinary income and the basis steps up to the vest price. Second, "
        "selling above the cost basis is a capital gain. A gain is long-term if "
        "the lot is held more than one calendar year (sold after the acquisition "
        "anniversary) under the default setting, or for at least the configured "
        "number of days for a custom setting. Otherwise, the gain is short-term. "
        "Epic Stocks estimates the interest deduction using the saved "
        "projection method: accrual counts interest as it accrues, and cash counts it "
        "when paid. The app models offsets against realized Epic gains and carryforward."
    ),
    "lots": (
        "A lot is the shares from one vesting event — one grant, one vest date, "
        "one cost basis. A sale consumes lots in the order set by the account's "
        "lot selection method, and which lots are consumed changes the tax, which "
        "is why estimate_sale and get_tax_breakdown report the allocation."
    ),
    "prices": (
        "Two prices are always in play: the grant or purchase price, fixed when "
        "the grant was made and zero for zero-basis grants, and the share price "
        "or fair market value, which changes over time. The spread between them "
        "drives every tax figure. This is a private company, so the market price "
        "is set periodically rather than quoted continuously."
    ),
    "data_model": (
        "Everything derives from four tables at request time — grants, prices, "
        "loans and sales. Vesting and payoff events are computed on every "
        "request and never saved, so a changed price or date recalculates the "
        "whole timeline immediately and nothing goes stale."
    ),
}


for _term, _entry in _PLAIN_TERMS.items():
    _TOPICS.setdefault(_term, f"{_entry['definition']} {_entry['meaning']}")


def _explain(ctx: ToolContext, args: dict):
    topic = args.get("topic")
    if not isinstance(topic, str) or topic.strip().lower() not in _TOPICS:
        raise PublicValidationError(
            f"Unknown topic. Choose one of: {', '.join(sorted(_TOPICS))}"
        )
    topic = topic.strip().lower()

    payload: dict = {"topic": topic, "explanation": _TOPICS[topic]}
    if topic in _PLAIN_TERMS:
        payload['plain_language'] = _PLAIN_TERMS[topic]
        entry = _PLAIN_TERMS[topic]
        payload['explanation'] = f"{entry['definition']} {entry['meaning']}"
        if payload['explanation'] != _TOPICS[topic]:
            payload['scheme_details'] = _TOPICS[topic]

    if topic in ("grant_types", "vesting"):
        from app.content_service import load_content
        content = load_content(ctx.db)
        payload["grant_schedule"] = content.get("grantTemplates") or content.get("grant_templates")
    return payload


register(Tool(
    name="explain",
    financial_output=True,
    title="How this equity scheme works",
    description=(
        "How this particular scheme works — vesting, grant types, how tax is "
        "computed, what a lot is, and why two prices matter. Read the relevant "
        "topic before reasoning about someone's numbers rather than assuming "
        "the usual RSU rules; several of them do not apply here."
    ),
    input_schema=object_schema({
        "topic": {
            "type": "string",
            "enum": sorted(_TOPICS),
            "description": "Which topic to explain.",
        },
    }, required=["topic"]),
    scope=EQUITY_READ,
    handler=_explain,
))


# ── compensation ────────────────────────────────────────────────────────────

def _get_compensation(ctx: ToolContext, args: dict):
    owner = _account(ctx, args)
    return {
        "entries": owner.comp_entries or [],
        "note": "Salary and bonus history the user entered for the comp calculator.",
    }


register(Tool(
    name="get_compensation",
    financial_output=True,
    title="Salary and bonus history",
    description=(
        "The salary and bonus entries the user keeps for the total-compensation "
        "calculator. Use calculate_compensation for annual results or "
        "show_compensation for interactive results. The website’s calculator is in "
        "Planning → Compensation Calculator."
    ),
    input_schema=_ACCOUNT_ONLY,
    scope=COMP_READ,
    handler=_get_compensation,
))


def _get_retirement_params(ctx: ToolContext, args: dict):
    owner = _account(ctx, args)
    from app.expense_funding import retirement_params_without_funding
    return {"params": retirement_params_without_funding(owner.retirement_params) or {}}


register(Tool(
    name="get_retirement_params",
    financial_output=True,
    title="Retirement plan settings",
    description=(
        "The saved inputs to the retirement simulator — target retirement age, "
        "spending assumptions, growth rates and the rest of the scenario the "
        "user last modelled."
    ),
    input_schema=_ACCOUNT_ONLY,
    scope=COMP_READ,
    handler=_get_retirement_params,
))



def _list_interest_checkpoints(ctx: ToolContext, args: dict):
    from app.routers.interest_checkpoints import list_checkpoints
    from schemas import LoanInterestCheckpointOut
    owner = _account(ctx, args)
    return {"checkpoints": [LoanInterestCheckpointOut.model_validate(row).model_dump(mode="json")
                            for row in list_checkpoints(user=owner, db=ctx.db)]}


register(Tool(
    name="list_interest_checkpoints", title="Statement interest checkpoints", scope=EQUITY_READ,
    financial_output=True,
    description=("Statement-reconciled interest by loan: id, version, statement_date, accrued_through "
                 "and accrued_interest. Read before saving a monthly statement; update an existing "
                 "loan/cutoff instead of duplicating it. Other loans remain calculated estimates."),
    input_schema=_ACCOUNT_ONLY, handler=_list_interest_checkpoints,
))
