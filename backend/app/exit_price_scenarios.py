"""Request-local pricing and payoff sales for a hypothetical Epic exit."""

from dataclasses import replace
from datetime import date
import math
from types import SimpleNamespace

from app.calculation_inputs import load_calculation_inputs
from services.price_state import price_metadata
from scaffold.errors import PublicValidationError


MIN_RATE = -0.99
MAX_RATE = 1.0


def validate_annual_appreciation(rate):
    if type(rate) not in (int, float) or not MIN_RATE <= rate <= MAX_RATE:
        raise PublicValidationError("annual_appreciation must be a fraction between -0.99 and 1")
    return rate


def preview(user, db, exit_date: date, *, annual_appreciation=None):
    from app.routers.events import _preview_exit_data

    inputs = load_calculation_inputs(user, db)
    today = inputs.today or date.today()
    base = None
    if annual_appreciation is not None:
        inputs, base = _scenario_inputs(inputs, exit_date, today, annual_appreciation)
    rows = [p for p in inputs.prices if p.effective_date <= exit_date]
    result = _preview_exit_data(user, db, exit_date.isoformat(), inputs=inputs)
    if result is None:
        return None
    if annual_appreciation is None:
        base = next((p for p in reversed(rows) if not price_metadata(p, today)["price_is_estimate"]), None)
    start = base.effective_date if base else date.min
    return {
        **result,
        "price_path": [_quote(row, today) for row in rows if row.effective_date >= start],
        "base_price": _quote(base, today) if base else None,
        "annual_appreciation": annual_appreciation,
    }


def _quote(row, today):
    return {"price": row.price, **price_metadata(row, today)}


def _scenario_inputs(inputs, exit_date, today, rate):
    validate_annual_appreciation(rate)
    if not today <= exit_date <= date(2100, 12, 31):
        raise PublicValidationError("Hypothetical appreciation requires an exit from today through 2100")
    confirmed = [p for p in inputs.prices if not price_metadata(p, today)["price_is_estimate"]]
    base = next((p for p in reversed(confirmed) if p.effective_date <= today), None)
    if base is None:
        raise PublicValidationError("Add a confirmed Epic valuation before simulating appreciation")

    rows = [p for p in inputs.prices if p.effective_date <= today or p in confirmed]
    for year in range(today.year + 1, exit_date.year + 1):
        effective = date(year, 1, 1)
        anchor = next((p for p in reversed(confirmed) if p.effective_date <= effective), base)
        if anchor.effective_date.year == year:
            continue
        price = round(anchor.price * (1 + rate) ** (year - anchor.effective_date.year), 2)
        if not math.isfinite(price) or price <= 0:
            raise PublicValidationError("The modeled share price is outside the supported range")
        rows.append(SimpleNamespace(price=price, effective_date=effective, is_estimate=True,
                                    announced_date=None, expected_announcement_date=None))
    scenario = replace(inputs, prices=sorted(rows, key=lambda p: p.effective_date), account_id=None)
    return _resize_payoffs(scenario, exit_date, today), base


def _resize_payoffs(inputs, exit_date, today):
    from app.routers.events import _project, _projection_settings, _sale_overrides, _ts_dict
    from app.routers.loans import _price_at_date, _size_payoff_sale
    from app.sale_tax import compute_all_sale_taxes

    loans = {loan.id: loan for loan in inputs.loans}
    selected = sorted(
        (sale for sale in inputs.sales if sale.is_generated and sale.actual_tax_paid is None
         and sale.loan_id in loans and today <= sale.date <= exit_date),
        key=lambda sale: (sale.date, sale.id),
    )
    if not selected:
        return inputs

    grants, prices, _, loan_rows, *_ = inputs.source_data()
    timeline = inputs.timeline()
    tax = inputs.tax
    settings = _projection_settings(tax)
    rates = _ts_dict(tax)
    loan_grants = {loan.id: (loan.grant_year, loan.grant_type) for loan in loan_rows}
    overrides, _, lot_overrides = _sale_overrides(inputs.sales, tax)
    sales = {sale.id: sale for sale in inputs.sales}
    for sale in selected:
        loan = loans[sale.loan_id]
        sales.pop(sale.id)
        prior = [s for s in sales.values()
                 if (s.date, s.id) < (sale.date, sale.id)]
        specs = [{
            "id": s.id, "date": s.date, "shares": s.shares, "price_per_share": s.price_per_share,
            "lot_selection_method": s.lot_selection_method, "actual_tax_paid": s.actual_tax_paid,
            "loan_id": s.loan_id, "lot_overrides": lot_overrides.get(s.id),
            "rates": overrides.get(s.id, rates),
        } for s in prior]
        _, remaining = compute_all_sale_taxes(
            timeline, specs, loan_grants, tax.loan_payoff_method,
            tax.lot_selection_method, inputs.flexible_payoff,
        )
        projection = _project(grants, prices, loan_rows, inputs.payments, list(sales.values()),
                              settings, inputs.tax_due, today=today, settle_on=sale.date)
        extra = (projection.early_payoff_extra(loan.id) if sale.date < loan.due_date
                 else projection.extra_for(loan.id))
        paid = sum(p.amount for p in inputs.payments
                   if p.loan_id == loan.id and p.date <= sale.date)
        cash_due = max(0.0, loan.amount - paid) + extra
        price = _price_at_date(timeline, sale.date)
        method = tax.loan_payoff_method if inputs.flexible_payoff else "same_tranche"
        shares = _size_payoff_sale(loan, remaining, cash_due, price, sale.date,
                                  overrides.get(sale.id, rates), method)
        if shares > 0 and price > 0:
            values = {field: getattr(sale, field) for field in (
                "id", "date", "loan_id", "notes", "is_generated", "lot_selection_method", "actual_tax_paid", "lot_overrides",
                "niit_filing_status", "niit_pre_sale_magi", "niit_income_source",
                *overrides.get(sale.id, rates),
            )}
            sales[sale.id] = SimpleNamespace(**values, shares=shares, price_per_share=price)
    return replace(inputs, sales=[sales[sale.id] for sale in inputs.sales if sale.id in sales])
