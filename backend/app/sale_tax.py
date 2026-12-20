"""
The single place a user's sales get taxed.

Four call sites used to compute a sale's capital-gains tax their own way:
the timeline (/api/events, which drives the Dashboard), the per-sale
breakdown (/api/sales/{id}/tax and the bulk /api/sales/tax), payoff-sale
sizing (_compute_payoff_sale), and dashboard aggregation
(_get_dashboard_data). They disagreed, sometimes wildly, for two
independent reasons:

1. Two of them (the timeline, payoff sizing) tracked exactly which lots
   each earlier sale consumed, via compute_sale_tax's own lots_consumed,
   and removed precisely those before taxing the next sale. The other two
   (the per-sale breakdown, dashboard aggregation) approximated "prior
   sales" as a same-order reduction regardless of what those sales
   actually used — wrong the moment two sales use different lot orders
   (e.g. one same-tranche, one not), which is the common case.
2. A payoff sale (Sale.loan_id set) defaults to same-tranche — restricted
   to its own loan's grant — unless flexible payoff is enabled for the
   account and loan_payoff_method names an explicit order. Some call sites
   checked the wrong setting (lot_selection_method, which only governs
   ordinary sales) or didn't apply the restriction at all.

compute_all_sale_taxes and resolve_sale_lot_order are that one place.
Every caller listed above goes through them now, so a sale's tax can never
differ depending on which endpoint is asked.
"""
import bisect
import math
from datetime import date, datetime

from app.sales_engine import compute_sale_tax, resolve_manual_lots
from scaffold.models import DEFAULT_SALE_LOT_ORDER


def effective_tax(record: dict) -> float:
    actual = record.get("actual_tax_paid")
    return actual if actual is not None else (record.get("estimated_tax") or 0.0)


def _sort_key(e: dict):
    d = e["date"]
    d = d.date() if isinstance(d, datetime) else d
    return (d, 0 if e.get("event_type") == "Vesting" else 1)


def sale_order(spec: dict) -> tuple:
    """Chronological, and within a day the order the sales were recorded in.

    Same-day sales draw on the same lots, so which goes first changes both
    results. A recorded sale's id fixes its place; a sale not yet saved (a
    preview, a create being validated, a scenario) goes after every recorded
    sale of its day, where saving it would put it.
    """
    sale_id = spec.get("id")
    return (spec["date"], sale_id if type(sale_id) is int and sale_id >= 0 else math.inf)


def resolve_ordinary_sale_lot_order(method: str | None) -> str:
    if method is None:
        return DEFAULT_SALE_LOT_ORDER
    return method if method in ('fifo', 'lifo', 'epic_lifo') else 'epic_lifo'


def resolve_sale_lot_order(
    loan_id: int | None,
    loan_payoff_method: str | None,
    lot_selection_method: str | None,
    flexible_payoff_enabled: bool,
    loan_grant_by_id: dict,
) -> tuple[str, int | None, int | None]:
    """(lot_order, grant_year, grant_type) for one sale.

    A payoff sale (loan_id set) draws only from its own loan's grant —
    same-tranche — unless flexible payoff is on for the account and
    loan_payoff_method names an explicit fifo/lifo/epic_lifo order. Ordinary sales use their saved order or the account default.
    """
    if loan_id is not None:
        method = loan_payoff_method if flexible_payoff_enabled else 'same_tranche'
        if method in ('fifo', 'lifo', 'epic_lifo'):
            return method, None, None
        gy, gt = loan_grant_by_id.get(loan_id, (None, None))
        return 'epic_lifo', gy, gt
    return resolve_ordinary_sale_lot_order(lot_selection_method), None, None


def compute_all_sale_taxes(
    timeline: list,
    sale_specs: list[dict],
    loan_grant_by_id: dict,
    loan_payoff_method: str | None,
    lot_selection_method: str | None,
    flexible_payoff_enabled: bool,
) -> tuple[dict, list]:
    """Tax every sale in `sale_specs` against a shared, mutating view of the
    timeline's lots.

    Each sale_spec: {id, date, shares, price_per_share, loan_id,
    lot_overrides, rates, optional lot_selection_method}. Processed in chronological order; each sale
    removes precisely the lots compute_sale_tax says it consumed
    (lots_consumed) before the next sale is evaluated, so lot availability
    never depends on which sale is asked about first.

    Returns ({sale_id: TaxBreakdown}, final_timeline) — final_timeline is
    the fully lot-sentinel-annotated timeline after every sale, for callers
    (a projected liquidation) that need to price one more hypothetical sale
    against everything real that came before it.
    """
    sorted_tl = sorted(timeline, key=_sort_key)
    sort_keys = [_sort_key(e) for e in sorted_tl]

    results: dict = {}
    for spec in sorted(sale_specs, key=sale_order):
        lot_order, gy, gt = resolve_sale_lot_order(
            spec.get("loan_id"), spec.get("lot_selection_method") or loan_payoff_method,
            spec.get("lot_selection_method") or lot_selection_method,
            flexible_payoff_enabled, loan_grant_by_id,
        )
        prebuilt = None
        missing: list = []
        if spec.get("lot_overrides"):
            # Resolved against the lots left after every earlier sale, never
            # trusted from the stored payload (#1101).
            prebuilt, missing = resolve_manual_lots(
                sorted_tl, spec["lot_overrides"], spec["date"], limit=int(spec["shares"]))
        result = compute_sale_tax(
            sorted_tl,
            {"date": spec["date"], "shares": spec["shares"], "price_per_share": spec["price_per_share"]},
            spec["rates"], lot_order=lot_order, grant_year=gy, grant_type=gt, prebuilt_lots=prebuilt,
        )
        result["manual_lot_shortfall"] = sum(m[3] for m in missing)
        result["manual_lot_missing"] = [
            {"vest_date": vest.isoformat(), "grant_year": gy, "grant_type": gt, "shares": count}
            for vest, gy, gt, count in missing
        ]
        actual = spec.get("actual_tax_paid")
        result["actual_tax_paid"] = actual if spec["date"] <= date.today() else None
        if result["actual_tax_paid"] is not None:
            result["net_proceeds"] = round(result["gross_proceeds"] - actual, 2)
        results[spec["id"]] = result

        sale_date = spec["date"]
        for lot in result.get("lots_consumed", []):
            sentinel = {
                "date": datetime.combine(sale_date, datetime.min.time()) if not isinstance(sale_date, datetime) else sale_date,
                "event_type": "Prior Sale Lot",
                "target_vest_date": lot["vest_date"],
                "target_grant_year": lot["grant_year"],
                "target_grant_type": lot["grant_type"],
                "shares_consumed": lot["shares"],
                "vested_shares": 0,
                "grant_price": None,
                "share_price": 0.0,
            }
            key = _sort_key(sentinel)
            idx = bisect.bisect_right(sort_keys, key)
            sorted_tl.insert(idx, sentinel)
            sort_keys.insert(idx, key)

    return results, sorted_tl
