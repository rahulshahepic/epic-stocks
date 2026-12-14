import math
from datetime import datetime, date
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from database import get_db
from scaffold.models import DEFAULT_LT_HOLDING_DAYS, DEFAULT_SALE_LOT_ORDER, User, Loan, Sale, LoanPayment, Price, Grant, TaxSettings
from schemas import (LoanCreate, LoanUpdate, LoanOut, LoanPaymentCreate, LoanPaymentUpdate,
                     LoanPaymentOut, SaleOut, MAX_BULK_ITEMS, PayoffSaleOptions,
                     LoanWithPayoffCreate, LoanWithPayoffUpdate)
from scaffold.quota import check_row_quota
from scaffold.auth import get_current_user
from app import event_cache
from scaffold.crud import apply_update, get_owned, version_conflict
from services.vesting import core_grant

router = APIRouter(prefix="/api/loans", tags=["loans"])
lp_router = APIRouter(prefix="/api/loan-payments", tags=["loan-payments"])

WI_DEFAULTS = {
    "federal_income_rate": 0.37,
    "federal_lt_cg_rate": 0.20,
    "federal_st_cg_rate": 0.37,
    "niit_rate": 0.038,
    "state_income_rate": 0.0765,
    "state_lt_cg_rate": 0.0536,
    "state_st_cg_rate": 0.0765,
    "lt_holding_days": DEFAULT_LT_HOLDING_DAYS,
    "lot_selection_method": DEFAULT_SALE_LOT_ORDER,
    "prefer_stock_dp": 0,
}


def _get_tax_settings_dict(user: User, db: Session) -> dict:
    ts = db.query(TaxSettings).filter(TaxSettings.user_id == user.id).first()
    if ts:
        return {
            "federal_income_rate": ts.federal_income_rate,
            "federal_lt_cg_rate": ts.federal_lt_cg_rate,
            "federal_st_cg_rate": ts.federal_st_cg_rate,
            "niit_rate": ts.niit_rate,
            "state_income_rate": ts.state_income_rate,
            "state_lt_cg_rate": ts.state_lt_cg_rate,
            "state_st_cg_rate": ts.state_st_cg_rate,
            "lt_holding_days": ts.lt_holding_days,
        }
    return WI_DEFAULTS


def _get_lot_selection_method(user: User, db: Session) -> str:
    ts = db.query(TaxSettings).filter(TaxSettings.user_id == user.id).first()
    return ts.lot_selection_method if ts else DEFAULT_SALE_LOT_ORDER


def _tax_rate_fields(ts: dict) -> dict:
    """Extract per-sale tax rate fields from a TaxSettings dict."""
    return {k: ts[k] for k in (
        "federal_income_rate", "federal_lt_cg_rate", "federal_st_cg_rate",
        "niit_rate", "state_income_rate", "state_lt_cg_rate", "state_st_cg_rate",
        "lt_holding_days",
    )}


def _build_timeline_for_user(user: User, db: Session) -> list:
    from services.timeline_cache import get_timeline
    grants_db = db.query(Grant).filter(Grant.user_id == user.id).order_by(Grant.year).all()
    prices_db = db.query(Price).filter(Price.user_id == user.id).order_by(Price.effective_date).all()
    loans_db = db.query(Loan).filter(Loan.user_id == user.id).order_by(Loan.due_date).all()

    grants = [core_grant(g) for g in grants_db]
    prices = [{"date": datetime.combine(p.effective_date, datetime.min.time()), "price": p.price} for p in prices_db]
    loans = [{
        "grant_yr": ln.grant_year, "grant_type": ln.grant_type,
        "loan_type": ln.loan_type, "loan_year": ln.loan_year,
        "amount": ln.amount, "interest_rate": ln.interest_rate,
        "due": datetime.combine(ln.due_date, datetime.min.time()),
        "loan_number": ln.loan_number,
    } for ln in loans_db]

    if not grants and not prices:
        return []
    initial_price = prices[0]["price"] if prices else 0
    return get_timeline(user.id, grants, prices, loans, initial_price)


def _is_flexible_payoff_enabled(db: Session) -> bool:
    from scaffold.models import GrantProgramSettings
    row = db.query(GrantProgramSettings).filter(GrantProgramSettings.id == 1).one_or_none()
    return bool(row.flexible_payoff_enabled) if row else False


def _price_at_date(timeline: list, as_of) -> float:
    """Return the share price from the timeline at or just before as_of date."""
    if isinstance(as_of, datetime):
        as_of = as_of.date()
    price = 0.0
    for e in timeline:
        edate = e.get("date")
        if edate is None:
            continue
        if isinstance(edate, datetime):
            edate = edate.date()
        if edate <= as_of:
            p = e.get("share_price")
            if p is not None and p > 0:
                price = p
        else:
            break
    return price


def _payoff_tax_settings(
    user: User, db: Session, options: PayoffSaleOptions | None = None,
) -> dict:
    """Settings used both to size and persist a generated payoff sale."""
    settings = dict(_get_tax_settings_dict(user, db))
    if options is not None:
        settings.update(options.model_dump(exclude={"enabled"}, exclude_none=True))
    return settings


def _projected_payoff_extra(loan: Loan, user: User, db: Session, payoff_date) -> float:
    """The projection's addition to this loan's payoff, on its own due date.

    Paying early (execute-payoff, a payoff_date before the due date) stops
    accrual on that date; paying a past-due loan late accrues to that date.
    """
    from app.routers.events import _user_source_data, _project, _projection_settings, _tax_due_dates
    grants, prices, _loans, loans_db, _ip, _m, _e = _user_source_data(user, db)
    payments = db.query(LoanPayment).filter(LoanPayment.user_id == user.id).all()
    sales = [s for s in db.query(Sale).filter(Sale.user_id == user.id).all() if s.loan_id != loan.id]
    ts_row = db.query(TaxSettings).filter(TaxSettings.user_id == user.id).first()
    stop = payoff_date if payoff_date and payoff_date < loan.due_date else None
    proj = _project(grants, prices, loans_db, payments, sales, _projection_settings(ts_row),
                    _tax_due_dates(db), stop=stop, settle_on=payoff_date if payoff_date and payoff_date >= loan.due_date else None)
    if stop is None:
        # On or after its due date. Past due and unconfirmed, it accrued to
        # the confirmation date (`today` above), and that is what is owed.
        return proj.extra_for(loan.id)
    # Early payoff repays this loan alone, not the grant's other loans.
    return proj.early_payoff_extra(loan.id)


def _compute_payoff_sale(
    loan: Loan,
    user: User,
    db: Session,
    payoff_date=None,
    tax_settings: dict | None = None,
) -> dict:
    """Compute the suggested payoff sale for a loan (gross-up shares to cover cash_due after tax)."""
    payoff_date = payoff_date or loan.due_date
    early_paid = sum(
        lp.amount for lp in db.query(LoanPayment).filter(LoanPayment.loan_id == loan.id, LoanPayment.date <= payoff_date).all()
    )
    cash_due = max(0.0, loan.amount - early_paid)
    # What the statements have not booked yet but this payoff will owe:
    # projected Interest loans, interest since the last 31 December, and
    # projected Tax loans due the same day (app/loan_projection.py).
    projected_extra = _projected_payoff_extra(loan, user, db, payoff_date)
    cash_due += projected_extra

    timeline = _build_timeline_for_user(user, db)
    # Use the price at the loan due date, not the final timeline price.
    # Using a far-future price (which may be lower) would compute too many shares.
    price = _price_at_date(timeline, payoff_date)
    if price <= 0:
        # Fall back to most recent DB price
        latest = db.query(Price).filter(Price.user_id == user.id).order_by(Price.effective_date.desc()).first()
        price = latest.price if latest else 0.0

    ts = tax_settings or _get_tax_settings_dict(user, db)
    ts_row = db.query(TaxSettings).filter(TaxSettings.user_id == user.id).first()
    flexible_enabled = _is_flexible_payoff_enabled(db)

    from app.routers.sales import sale_aware_timeline
    existing_payoff = db.query(Sale).filter(Sale.loan_id == loan.id).first()
    sorted_tl = sale_aware_timeline(user, db, payoff_date, existing_payoff.id if existing_payoff else None)

    # Determine lot selection method for THIS loan's own payoff sale — same
    # resolution /api/events and /api/sales/{id}/tax will apply once this sale
    # is persisted.
    payoff_method = 'same_tranche'
    if ts_row and flexible_enabled:
        # Persisted payoff sales are taxed with this account-level method by
        # resolve_sale_lot_order. Size the generated sale with that exact same
        # method so creation and later validation cannot disagree.
        payoff_method = ts_row.loan_payoff_method

    shares = _size_payoff_sale(loan, sorted_tl, cash_due, price, payoff_date, ts, payoff_method)
    loan_label = loan.loan_number or f"{loan.grant_year}/{loan.loan_type}"
    return {
        "date": payoff_date,
        "shares": shares,
        "price_per_share": price,
        "loan_id": loan.id,
        "notes": f"Auto-generated payoff sale for loan {loan_label}",
        "cash_due": round(cash_due, 2),
        "projected_extra": round(projected_extra, 2),
    }


def _size_payoff_sale(loan, sorted_tl, cash_due, price, payoff_date, ts, payoff_method):
    from app.sales_engine import build_fifo_lots, compute_grossup_shares, compute_sale_tax

    lt_days = int(ts.get("lt_holding_days", DEFAULT_LT_HOLDING_DAYS))
    if payoff_method == 'same_tranche':
        tax_lot_order, tranche_gy, tranche_gt = 'epic_lifo', loan.grant_year, loan.grant_type
    else:
        tax_lot_order = payoff_method if payoff_method in ('fifo', 'lifo', 'epic_lifo') else 'epic_lifo'
        tranche_gy, tranche_gt = None, None

    lots = build_fifo_lots(sorted_tl, payoff_date, order=tax_lot_order,
                           grant_year=tranche_gy, grant_type=tranche_gt, lt_holding_days=lt_days)
    shares = compute_grossup_shares(lots, cash_due, price, payoff_date, ts)

    # Self-correct against the actual tax calc, under the SAME lot order and
    # tranche restriction this sale will be taxed under everywhere else once
    # persisted, so sizing can never under- or over-shoot what it actually owes.
    if shares > 0 and price > 0:
        for _ in range(20):
            verify = compute_sale_tax(
                sorted_tl,
                {"date": payoff_date, "shares": shares, "price_per_share": price},
                ts, lot_order=tax_lot_order, grant_year=tranche_gy, grant_type=tranche_gt,
            )
            net = shares * price - verify["estimated_tax"]
            if net >= cash_due:
                break
            shortfall = cash_due - net
            shares += max(1, math.ceil(shortfall / price))

    return shares


def _upsert_generated_payoff_sale(
    loan: Loan,
    user: User,
    db: Session,
    options: PayoffSaleOptions | None = None,
    *,
    payoff_date=None,
) -> Sale | None:
    """Create or refresh the app-owned payoff sale without committing.

    A user-owned row is deliberately left alone. Callers can therefore update a
    loan and request maintenance without accidentally reclaiming figures the
    user edited on the Sales page.
    """
    existing = db.query(Sale).filter(
        Sale.loan_id == loan.id, Sale.user_id == user.id,
    ).first()
    if existing and not existing.is_generated:
        return existing
    if (payoff_date or loan.due_date) < date.today():
        # A due date already behind us is not settled automatically: Epic
        # often extends these loans, and a sale on a past date reads as
        # something that happened. The timeline marks the payoff
        # past_due_unconfirmed; execute-payoff is the explicit confirmation.
        return existing

    rates = _payoff_tax_settings(user, db, options)
    suggestion = _compute_payoff_sale(
        loan, user, db, payoff_date=payoff_date, tax_settings=rates,
    )
    if suggestion["shares"] <= 0 or suggestion["price_per_share"] <= 0:
        if existing:
            db.delete(existing)
        return None

    if existing is None:
        existing = Sale(user_id=user.id, loan_id=loan.id, is_generated=True)
        db.add(existing)
    existing.date = suggestion["date"]
    existing.shares = suggestion["shares"]
    existing.price_per_share = suggestion["price_per_share"]
    existing.notes = suggestion["notes"]
    existing.is_generated = True
    for key, value in _tax_rate_fields(rates).items():
        setattr(existing, key, value)
    db.flush()
    return existing


def _company_grant_types(grant_year: int, db: Session) -> list[str]:
    """The grant types the company issued that year, per the same company
    schedule `get_import_guide` serves, so the two cannot drift.

    Used to say what a rejected loan *could* have attached to. Empty when the
    schedule has nothing for that year, or nothing at all — a fork, a fresh
    install, unseeded content tables, or simply a grant year newer than the
    templates, which lag.
    """
    from app.content_service import load_content
    from app.epic_import.skeleton import build_skeleton

    schedule, _ = build_skeleton(load_content(db))
    return sorted({t.type for t in schedule.templates if t.year == grant_year})


def _check_grant_exists(grant_year: int, grant_type: str, user: User, db: Session) -> None:
    """Refuse a loan whose (grant_year, grant_type) matches no grant of this user's.

    A loan is debt against a specific grant, and every figure that walks loans —
    the payoff schedule, the interest pool, the cost basis — looks the grant up
    by that pair. A row that resolves to nothing is invisible to all of them and
    still counts toward the dashboard's totals, so it reads as real money owed
    against equity that does not exist. A loan tagged "2019 Bonus" was found on
    a real account; 2019 has Catch-Up and Purchase only.

    The account's own grants are the authority, not the company schedule:
    `create_grant` does not check the type against that schedule either, so
    enforcing it here would make a grant the app accepted impossible to attach a
    loan to — and a fork with its own content tables could attach none at all.
    The schedule's job is the error message, which can name what that year
    actually had when this cannot.
    """
    exists = db.query(Grant.id).filter(
        Grant.user_id == user.id, Grant.year == grant_year, Grant.type == grant_type,
    ).first()
    if exists:
        return
    detail = f"No {grant_year} {grant_type} grant to attach this loan to"
    company_types = _company_grant_types(grant_year, db)
    if company_types and grant_type not in company_types:
        detail += f". {grant_year} grant types: " + ", ".join(company_types)
    raise HTTPException(status_code=400, detail=detail)


def _check_refinance_target(loan_id: int | None, user: User, db: Session, self_id: int | None = None) -> None:
    """Refuse a refinances_loan_id that is not this user's own loan.

    A cross-account reference is not just a data leak: refinances_loan_id is a
    plain FK, so a row pointing at someone else's loan makes *their* account
    deletion and data reset fail on the constraint. Every path that accepts the
    field goes through here — single create, bulk create and update alike.
    """
    if loan_id is None:
        return
    if self_id is not None and loan_id == self_id:
        raise HTTPException(status_code=400, detail="A loan cannot refinance itself")
    ref = db.query(Loan).filter(Loan.id == loan_id, Loan.user_id == user.id).first()
    if not ref:
        raise HTTPException(status_code=400, detail="refinances_loan_id references a loan that does not exist or belongs to another user")
    visited = set()
    while ref is not None:
        if ref.id == self_id or ref.id in visited:
            raise HTTPException(status_code=422, detail="Refinance links cannot form a cycle")
        visited.add(ref.id)
        target = ref.refinances_loan_id
        if target is None or target == ref.id:
            break
        ref = db.get(Loan, target)



def _remove_generated_payoff_for_refinance(
    refinanced_loan_id: int | None, user: User, db: Session,
) -> None:
    """Remove only an app-owned payoff plan when its loan is refinanced.

    A manually entered or edited linked sale is user data. Silently deleting it
    would violate the ownership boundary represented by is_generated; make the
    user resolve that conflict explicitly instead.
    """
    if refinanced_loan_id is None:
        return
    payoff = db.query(Sale).filter(
        Sale.loan_id == refinanced_loan_id,
        Sale.user_id == user.id,
    ).first()
    if not payoff:
        return
    if not payoff.is_generated:
        raise HTTPException(
            status_code=409,
            detail=(
                "The refinanced loan has a payoff sale you entered or edited. "
                "Edit or delete that sale before refinancing the loan."
            ),
        )
    db.delete(payoff)


# --- Loans CRUD ---

@router.get("", response_model=list[LoanOut])
def list_loans(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return db.query(Loan).filter(Loan.user_id == user.id).order_by(Loan.grant_year, Loan.grant_type, Loan.loan_year, Loan.loan_type).all()


@router.post("", response_model=LoanOut, status_code=201)
def create_loan(
    body: LoanCreate,
    generate_payoff_sale: bool = Query(default=True),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    check_row_quota(db, Loan, user.id)
    _check_grant_exists(body.grant_year, body.grant_type, user, db)
    _check_refinance_target(body.refinances_loan_id, user, db)
    _remove_generated_payoff_for_refinance(body.refinances_loan_id, user, db)
    loan = Loan(**body.model_dump(), user_id=user.id)
    db.add(loan)
    db.flush()
    if generate_payoff_sale:
        _upsert_generated_payoff_sale(loan, user, db)
    db.commit()
    db.refresh(loan)

    event_cache.schedule_recompute(user.id)
    return loan


@router.post("/with-payoff", response_model=LoanOut, status_code=201)
def create_loan_with_payoff(
    body: LoanWithPayoffCreate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Atomically create a loan and its server-computed payoff sale."""
    loan_body = body.loan
    check_row_quota(db, Loan, user.id)
    _check_grant_exists(loan_body.grant_year, loan_body.grant_type, user, db)
    _check_refinance_target(loan_body.refinances_loan_id, user, db)
    _remove_generated_payoff_for_refinance(loan_body.refinances_loan_id, user, db)
    loan = Loan(**loan_body.model_dump(), user_id=user.id)
    db.add(loan)
    db.flush()
    if body.payoff_sale.enabled:
        _upsert_generated_payoff_sale(loan, user, db, body.payoff_sale)
    db.commit()
    db.refresh(loan)
    event_cache.schedule_recompute(user.id)
    return loan


@router.post("/bulk", response_model=list[LoanOut], status_code=201)
def bulk_create_loans(items: list[LoanCreate], user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if len(items) > MAX_BULK_ITEMS:
        raise HTTPException(status_code=422, detail=f"At most {MAX_BULK_ITEMS} loans can be created in one request")
    check_row_quota(db, Loan, user.id, adding=len(items))
    # Every reference is checked before anything is written, so a bad one in
    # the middle of the batch does not leave the earlier rows behind.
    for item in items:
        _check_grant_exists(item.grant_year, item.grant_type, user, db)
        _check_refinance_target(item.refinances_loan_id, user, db)
        _remove_generated_payoff_for_refinance(item.refinances_loan_id, user, db)
    loans = [Loan(**l.model_dump(), user_id=user.id) for l in items]
    db.add_all(loans)
    db.commit()
    for l in loans:
        db.refresh(l)
    event_cache.schedule_recompute(user.id)
    return loans


@router.get("/{loan_id}", response_model=LoanOut)
def get_loan(loan_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    loan = get_owned(db, Loan, loan_id, user, "Loan")
    return loan


@router.get("/{loan_id}/payoff-sale-suggestion")
def get_payoff_sale_suggestion(loan_id: int, payoff_date: date | None = None, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    loan = get_owned(db, Loan, loan_id, user, "Loan")
    return _compute_payoff_sale(loan, user, db, payoff_date)


@router.post("/{loan_id}/execute-payoff", response_model=SaleOut, status_code=201)
def execute_payoff(
    loan_id: int,
    payoff_date: date | None = Query(default=None, description="When it was (or is) paid; not in the future"),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Record a loan's payoff: compute the suggested sale and persist it.

    `payoff_date` is when it was paid. A loan past its due date defaults to
    that due date — the usual case is that Epic collected it then and the
    sale simply was never recorded; pass a later date for one that was
    extended. Otherwise it defaults to today (an early payoff).
    Idempotent — if a payoff sale already exists for this loan, returns it unchanged.
    """
    loan = get_owned(db, Loan, loan_id, user, "Loan")
    today = date.today()
    if payoff_date is None:
        payoff_date = loan.due_date if loan.due_date < today else today
    if payoff_date > today:
        raise HTTPException(status_code=422, detail="A payoff can be recorded for today or an earlier date")

    existing = db.query(Sale).filter(Sale.loan_id == loan.id, Sale.user_id == user.id).first()
    if existing and existing.date <= today:
        return existing

    suggestion = _compute_payoff_sale(loan, user, db, payoff_date)
    if suggestion["shares"] <= 0 or suggestion["price_per_share"] <= 0:
        raise HTTPException(status_code=400, detail="Loan balance is zero — no sale needed")

    ts = _get_tax_settings_dict(user, db)
    if existing:
        if not existing.is_generated:
            raise HTTPException(
                status_code=409,
                detail="This loan already has a payoff sale you entered. Edit or delete it on the Sales page first.",
            )
        # Moving the sale to today re-prices it, so the rates and the note that
        # describe it have to move with it. Leaving the rates behind kept
        # whatever was stamped when the future-dated sale was first computed and
        # taxed today's sale at them.
        existing.date = suggestion["date"]
        existing.shares = suggestion["shares"]
        existing.price_per_share = suggestion["price_per_share"]
        existing.notes = suggestion["notes"]
        for k, v in _tax_rate_fields(ts).items():
            setattr(existing, k, v)
        db.commit()
        db.refresh(existing)
        event_cache.schedule_recompute(user.id)
        return existing
    sale = Sale(
        user_id=user.id,
        date=suggestion["date"],
        shares=suggestion["shares"],
        price_per_share=suggestion["price_per_share"],
        loan_id=loan.id,
        notes=suggestion["notes"],
        is_generated=True,
        **_tax_rate_fields(ts),
    )
    db.add(sale)
    db.commit()
    db.refresh(sale)
    event_cache.schedule_recompute(user.id)
    return sale


@router.put("/{loan_id}", response_model=LoanOut)
def update_loan(
    loan_id: int,
    body: LoanUpdate,
    regenerate_payoff_sale: bool = Query(default=False),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    loan = get_owned(db, Loan, loan_id, user, "Loan")
    # Only when the caller re-points the loan. Checking unconditionally would trap
    # an already-orphaned row: its owner could not edit the amount to fix anything,
    # only delete it.
    sent = body.model_dump(exclude_unset=True)
    if "grant_year" in sent or "grant_type" in sent:
        _check_grant_exists(sent.get("grant_year", loan.grant_year),
                            sent.get("grant_type", loan.grant_type), user, db)
    _check_refinance_target(body.refinances_loan_id, user, db, self_id=loan_id)
    if (body.refinances_loan_id is not None
            and loan.refinances_loan_id != body.refinances_loan_id):
        _remove_generated_payoff_for_refinance(body.refinances_loan_id, user, db)
    stale = version_conflict(loan, body.version)
    if stale:
        return stale
    apply_update(loan, body)
    db.flush()
    if regenerate_payoff_sale:
        _upsert_generated_payoff_sale(loan, user, db)
    db.commit()
    db.refresh(loan)

    event_cache.schedule_recompute(user.id)
    return loan


@router.put("/{loan_id}/with-payoff", response_model=LoanOut)
def update_loan_with_payoff(
    loan_id: int,
    body: LoanWithPayoffUpdate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Atomically update a loan and maintain or remove its payoff sale."""
    loan = get_owned(db, Loan, loan_id, user, "Loan")
    sent = body.loan.model_dump(exclude_unset=True)
    if "grant_year" in sent or "grant_type" in sent:
        _check_grant_exists(
            sent.get("grant_year", loan.grant_year),
            sent.get("grant_type", loan.grant_type), user, db,
        )
    _check_refinance_target(body.loan.refinances_loan_id, user, db, self_id=loan_id)
    if (body.loan.refinances_loan_id is not None
            and loan.refinances_loan_id != body.loan.refinances_loan_id):
        _remove_generated_payoff_for_refinance(body.loan.refinances_loan_id, user, db)
    stale = version_conflict(loan, body.loan.version)
    if stale:
        return stale
    apply_update(loan, body.loan)
    db.flush()

    existing = db.query(Sale).filter(
        Sale.loan_id == loan.id, Sale.user_id == user.id,
    ).first()
    if body.payoff_sale.enabled:
        _upsert_generated_payoff_sale(loan, user, db, body.payoff_sale)
    elif existing is not None:
        if not existing.is_generated:
            raise HTTPException(
                status_code=409,
                detail=(
                    "This payoff sale has been edited and is now user-owned; "
                    "delete it from Sales if you want to remove it"
                ),
            )
        db.delete(existing)

    db.commit()
    db.refresh(loan)
    event_cache.schedule_recompute(user.id)
    return loan


def _regenerate_future_payoff_sales(user: User, db: Session, create_missing: bool = True, *, commit: bool = True) -> dict:
    """Recompute payoff sale share counts and prices for all future loans.

    Shared by the manual regenerate endpoint and by anything that changes a
    projection input (e.g. a new price point) that existing future payoff
    sales were sized against — otherwise those sales keep selling at
    whatever price was current when they were generated, even after a newer
    price makes that stale.

    create_missing controls whether a loan with no payoff sale yet gets one:
    True for the explicit "regenerate all" action, False when this runs as a
    side effect of a price change — a loan the user deliberately left without
    an auto-generated sale (e.g. plenty of accounts import loans without
    payoff sales at all) shouldn't suddenly grow one just because a price was
    added; only sales that already exist get kept in sync.
    """
    from datetime import date as date_type
    today = date_type.today()
    future_loans = db.query(Loan).filter(Loan.user_id == user.id, Loan.due_date >= today).order_by(Loan.due_date, Loan.id).all()
    # Skip refinanced loans — they show as $0 "Refinanced" events. None, not
    # today: a loan due 2028 that a 2028 refinance replaces never reaches its own
    # payoff date, so generating a sale for it here would contradict the $0
    # event the timeline shows and charge the debt twice.
    from app.loan_state import refinanced_loan_ids
    refinanced_ids = refinanced_loan_ids(
        db.query(Loan).filter(Loan.user_id == user.id).all(), None
    )
    ts = _get_tax_settings_dict(user, db)
    updated = 0
    created = 0
    skipped_user_owned = 0
    for loan in future_loans:
        if loan.id in refinanced_ids:
            continue
        existing_sale = db.query(Sale).filter(Sale.loan_id == loan.id, Sale.user_id == user.id).first()
        if not existing_sale and not create_missing:
            continue
        # Never rewrite a figure that is not ours: a past sale, one with recorded
        # actual tax, or one the user has edited. `is_generated` is what makes
        # the last of those knowable — this runs on every loan and loan-payment
        # write, so without it recording a payment silently discarded whatever
        # the user had tuned the payoff sale to.
        if existing_sale and (existing_sale.date < today
                              or existing_sale.actual_tax_paid is not None
                              or not existing_sale.is_generated):
            # A future sale left alone only because the app does not own it is
            # the one case the caller cannot infer from the counts, and it is
            # the common one after the is_generated migration, which marks every
            # pre-existing row user-owned rather than guess. Reported so a run
            # that changes nothing does not read as "nothing needed changing".
            if (existing_sale.date >= today
                    and existing_sale.actual_tax_paid is None
                    and not existing_sale.is_generated):
                skipped_user_owned += 1
            continue
        suggestion = _compute_payoff_sale(loan, user, db)
        if existing_sale and suggestion["shares"] <= 0:
            db.delete(existing_sale)
            db.flush()
            updated += 1
            continue
        if existing_sale:
            existing_sale.date = suggestion["date"]
            existing_sale.shares = suggestion["shares"]
            existing_sale.price_per_share = suggestion["price_per_share"]
            existing_sale.notes = suggestion["notes"]
            existing_sale.is_generated = True
            for k, v in _tax_rate_fields(ts).items():
                setattr(existing_sale, k, v)
            updated += 1
        elif suggestion["shares"] > 0 and suggestion["price_per_share"] > 0:
            db.add(Sale(
                user_id=user.id,
                date=suggestion["date"],
                shares=suggestion["shares"],
                price_per_share=suggestion["price_per_share"],
                loan_id=loan.id,
                notes=suggestion["notes"],
                is_generated=True,
                **_tax_rate_fields(ts),
            ))
            created += 1
        db.flush()
    if commit:
        db.commit()
    return {"updated": updated, "created": created,
            "skipped_user_owned": skipped_user_owned}


PAYOFF_RESIZE_MARKER = "payoff_sales_sized:loan_projection_v2"


def resize_generated_payoff_sales(db: Session) -> int:
    """Once per deploy of a payoff-sizing change: re-size every account's
    app-owned future payoff sales. Sales sized before unbooked interest and
    tax loans were projected cover too little, and nothing else would touch
    them until the account's next loan, price or settings write. User-owned
    sales are left alone, as on every other path.

    Progress is kept per account (the marker row holds the ids done), so an
    account that fails — a transient error, or no data key yet — is retried
    on the next run rather than written off. Returns accounts refreshed."""
    import json
    import logging
    from scaffold.crypto import decrypt_user_key, encryption_enabled, set_current_key
    from scaffold.models import SystemSettings
    marker = db.get(SystemSettings, PAYOFF_RESIZE_MARKER)
    state = json.loads(marker.value) if marker else {"done": []}
    if state.get("complete"):
        return 0
    done_ids = set(state.get("done", []))
    user_ids = [uid for (uid,) in db.query(Sale.user_id).filter(
        Sale.is_generated.is_(True), Sale.date >= date.today()).distinct().all()
        if uid not in done_ids]
    refreshed = 0
    pending = False
    for user_id in user_ids:
        user = db.get(User, user_id)
        try:
            if encryption_enabled():
                if not user or not user.encrypted_key:
                    pending = True
                    continue
                set_current_key(decrypt_user_key(user.encrypted_key))
            _regenerate_future_payoff_sales(user, db, create_missing=False)
            event_cache.schedule_recompute(user_id)
            done_ids.add(user_id)
            refreshed += 1
        except Exception:
            db.rollback()
            pending = True
            logging.getLogger(__name__).exception("Could not re-size payoff sales for user %s", user_id)
        finally:
            set_current_key(None)
    value = json.dumps({"done": sorted(done_ids), "complete": not pending})
    marker = db.get(SystemSettings, PAYOFF_RESIZE_MARKER)
    if marker is None:
        db.add(SystemSettings(key=PAYOFF_RESIZE_MARKER, value=value))
    else:
        marker.value = value
    db.commit()
    return refreshed


@router.post("/regenerate-all-payoff-sales")
def regenerate_all_payoff_sales(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Recompute payoff sale share counts for all future loans, creating missing sales."""
    result = _regenerate_future_payoff_sales(user, db, create_missing=True)
    event_cache.schedule_recompute(user.id)
    return result


@router.delete("/{loan_id}", status_code=204)
def delete_loan(loan_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    loan = get_owned(db, Loan, loan_id, user, "Loan")
    # Its own computed payoff sale goes with it; a sale the user owns is kept
    # and unlinked. A loan that refinanced this one stops pointing at it.
    db.query(Sale).filter(Sale.user_id == user.id, Sale.loan_id == loan.id,
                          Sale.is_generated.is_(True)).delete(synchronize_session=False)
    db.query(Loan).filter(Loan.user_id == user.id, Loan.refinances_loan_id == loan.id).update(
        {Loan.refinances_loan_id: None}, synchronize_session=False)
    db.delete(loan)
    db.commit()
    event_cache.schedule_recompute(user.id)


# --- Loan Payments CRUD ---

@lp_router.get("", response_model=list[LoanPaymentOut])
def list_loan_payments(
    loan_id: Optional[int] = Query(default=None),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    q = db.query(LoanPayment).filter(LoanPayment.user_id == user.id)
    if loan_id is not None:
        q = q.filter(LoanPayment.loan_id == loan_id)
    return q.order_by(LoanPayment.date).all()


@lp_router.post("", response_model=LoanPaymentOut, status_code=201)
def create_loan_payment(body: LoanPaymentCreate, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    get_owned(db, Loan, body.loan_id, user, "Loan")  # 404s if it is not theirs
    check_row_quota(db, LoanPayment, user.id)
    lp = LoanPayment(**body.model_dump(), user_id=user.id)
    db.add(lp)
    db.flush()
    _regenerate_future_payoff_sales(user, db, create_missing=False, commit=False)
    db.commit()
    db.refresh(lp)
    return lp


@lp_router.put("/{lp_id}", response_model=LoanPaymentOut)
def update_loan_payment(
    lp_id: int, body: LoanPaymentUpdate,
    user: User = Depends(get_current_user), db: Session = Depends(get_db),
):
    lp = get_owned(db, LoanPayment, lp_id, user, "Loan payment")
    stale = version_conflict(lp, body.version)
    if stale:
        return stale
    apply_update(lp, body)
    db.flush()
    _regenerate_future_payoff_sales(user, db, create_missing=False, commit=False)
    db.commit()
    db.refresh(lp)
    return lp


@lp_router.delete("/{lp_id}", status_code=204)
def delete_loan_payment(lp_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    lp = get_owned(db, LoanPayment, lp_id, user, "Loan payment")
    db.delete(lp)
    db.flush()
    _regenerate_future_payoff_sales(user, db, create_missing=False, commit=False)
    db.commit()
