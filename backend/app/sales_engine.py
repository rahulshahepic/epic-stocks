"""
Sales tax computation engine.
FIFO cost basis allocation for vested share lots.
Does NOT modify core.py.
"""
import math
from collections import deque
from datetime import date

from app.date_utils import to_date as _to_date
from scaffold.models import DEFAULT_LT_HOLDING_DAYS


def is_long_term_holding(acquired: date, sold: date, holding_days: int = DEFAULT_LT_HOLDING_DAYS) -> bool:
    """Apply the calendar-year rule for the stored default; retain custom day counts."""
    if holding_days != DEFAULT_LT_HOLDING_DAYS:
        return (sold - acquired).days >= holding_days

    years = sold.year - acquired.year
    if years != 1:
        return years > 1
    # A February 29 lot crosses the boundary on March 1 of the following year.
    return (sold.month, sold.day) > (acquired.month, acquired.day)


def build_fifo_lots(
    timeline_events,
    as_of: date,
    order: str = 'fifo',
    grant_year: int | None = None,
    grant_type: str | None = None,
    lt_holding_days: int = DEFAULT_LT_HOLDING_DAYS,
) -> deque:
    """
    Build a lot queue from timeline events up to as_of date.

    Each lot item: [vest_date, shares_remaining, basis_price, grant_year, grant_type, hold_start_date]

    basis_price:
      - Purchase grants (grant_price > 0): original purchase price (no step-up at vest).
      - Income/RSU grants (grant_price = 0/None): FMV at vest (basis after income recognition).

    hold_start_date: date used for LT/ST holding period calculation.
      - Purchase grants (grant_price > 0): exercise date (employee bought shares at grant time).
      - RSU/income grants (grant_price = 0/None): vesting date (shares received at vest).

    order: 'fifo' (oldest first), 'lifo' (newest first), or 'epic_lifo' (LIFO but LTCG-qualifying
    lots consumed before STCG lots — Epic's preferred lot selection to minimise short-term gains).
    Loan repayments and other reductions are always applied oldest-first regardless of order.
    Down payment exchanges consume Bonus lots first, then other lots, oldest first within each group.

    lt_holding_days: threshold for long-term classification; used only by 'epic_lifo'.

    grant_year / grant_type: when both provided, only lots from that grant are returned
    (same-tranche selection). Falls back gracefully if no matching lots exist.
    """
    lots: deque = deque()  # [vest_date, shares_remaining, basis_price, grant_year, grant_type, hold_start_date]

    # Pre-scan for exercise dates on Purchase grants (grant_price > 0).
    # For these grants the employee bought shares at exercise; the holding period
    # clock starts then, not at vesting (mirrors 83(b) restricted-stock treatment).
    # A zero-basis grant with an 83(b) election was taxed on its value at
    # grant: that value is its basis and the holding period starts then.
    exercise_dates: dict = {}
    granted: dict = {}
    basis_at_grant: dict = {}
    for e in timeline_events:
        if e.get("event_type") != "Exercise":
            continue
        key = (e.get("grant_year"), e.get("grant_type"))
        if (e.get("grant_price") or 0) > 0:
            granted[key] = e.get("granted_shares") or 0
            exercise_dates[key] = _to_date(e["date"])
        elif e.get("election_83b") is True:
            exercise_dates[key] = _to_date(e["date"])
            basis_at_grant[key] = e.get("share_price", 0.0)

    # Shares exchanged as a down payment carry their basis into the new grant
    # (a like-kind exchange of stock for stock): the gain they had is deferred,
    # so the new grant's basis is its price less that gain, spread per share.
    basis_carryover: dict = {}

    for e in timeline_events:
        edate = _to_date(e["date"])
        if edate > as_of:
            break

        if e["event_type"] == "Prior Sale Lot":
            # Precisely remove specific lot shares consumed by a prior sale (preserves
            # correct lot identity across multi-sale sequences regardless of lot_order).
            target_date = _to_date(e["target_vest_date"])
            target_gy = e["target_grant_year"]
            target_gt = e["target_grant_type"]
            to_remove = int(e["shares_consumed"])
            for lot in lots:
                if _to_date(lot[0]) == target_date and lot[3] == target_gy and lot[4] == target_gt:
                    consumed = min(lot[1], to_remove)
                    lot[1] -= consumed
                    to_remove -= consumed
                    if to_remove == 0:
                        break
            lots = deque(l for l in lots if l[1] > 0)
            continue

        vs = e.get("vested_shares") or 0

        if e["event_type"] == "Vesting" and vs > 0:
            gy = e.get("grant_year")
            gt = e.get("grant_type")
            if (e.get("grant_price") or 0) > 0:
                basis = max(0.0, e["grant_price"] - basis_carryover.get((gy, gt), 0.0))
            elif (gy, gt) in basis_at_grant:
                basis = basis_at_grant[(gy, gt)]
            else:
                basis = e.get("share_price", 0.0)
            hold_start = exercise_dates.get((gy, gt), edate)
            lots.append([edate, vs, basis, gy, gt, hold_start])
        elif vs < 0:
            to_reduce = abs(vs)
            if e["event_type"] == "Down payment exchange":
                # Consume Bonus lots first, then other lots, oldest first within each group.
                ordered = sorted(lots, key=lambda l: (l[4] != 'Bonus', l[0]))
                new_lots = []
                given_basis = 0.0
                given_shares = 0
                for lot in ordered:
                    if to_reduce <= 0:
                        new_lots.append(lot)
                        continue
                    take = min(lot[1], to_reduce)
                    given_basis += take * lot[2]
                    given_shares += take
                    if lot[1] <= to_reduce:
                        to_reduce -= lot[1]
                    else:
                        lot[1] -= to_reduce
                        to_reduce = 0
                        new_lots.append(lot)
                key = (e.get("grant_year"), e.get("grant_type"))
                deferred = given_shares * (e.get("share_price") or 0.0) - given_basis
                if granted.get(key) and deferred > 0:
                    basis_carryover[key] = basis_carryover.get(key, 0.0) + deferred / granted[key]
                # Restore FIFO order for remaining lots
                new_lots.sort(key=lambda l: l[0])
                lots = deque(new_lots)
            else:
                # Other reductions consume oldest lots first (historical order)
                while to_reduce > 0 and lots:
                    if lots[0][1] <= to_reduce:
                        to_reduce -= lots[0][1]
                        lots.popleft()
                    else:
                        lots[0][1] -= to_reduce
                        to_reduce = 0

    # FIFO = "first acquired" not "first vested".  For Purchase grants, hold_start
    # (exercise date) predates vest_date by years, so lots built in vest_date timeline
    # order are not in acquisition order.  Re-sort by (hold_start, vest_date) so that
    # Purchase lots exercised in 2018 sort before RSU lots that vested in 2021, even if
    # those Purchase tranches have a later vest_date.
    if order == 'fifo':
        lots = deque(sorted(lots, key=lambda l: (_to_date(l[5]), _to_date(l[0]))))
    elif order in ('lifo', 'epic_lifo'):
        lots = deque(reversed(lots))

    if order == 'epic_lifo':
        # Stable-partition: LTCG lots first, STCG lots last. Within each group,
        # LIFO order (already reversed above) is preserved.
        def _is_ltcg(lot):
            hold_start = _to_date(lot[5])
            return is_long_term_holding(hold_start, as_of, lt_holding_days)

        ltcg = [l for l in lots if _is_ltcg(l)]
        stcg = [l for l in lots if not _is_ltcg(l)]
        lots = deque(ltcg + stcg)

    if grant_year is not None and grant_type is not None:
        # Same-tranche: sell matching lots first, then fall through to the rest
        # (in the selected order) so we never get stuck if the tranche runs dry.
        tranche = [l for l in lots if l[3] == grant_year and l[4] == grant_type]
        others  = [l for l in lots if not (l[3] == grant_year and l[4] == grant_type)]
        lots = deque(tranche + others)

    return lots


def _unvested_income_rate(tax_settings: dict) -> float:
    return float(tax_settings.get("federal_income_rate", 0.37)) + float(tax_settings.get("state_income_rate", 0.0765))


NIIT_THRESHOLDS = {
    "single": 200_000.0,
    "head_of_household": 200_000.0,
    "married_filing_jointly": 250_000.0,
    "qualifying_surviving_spouse": 250_000.0,
    "married_filing_separately": 125_000.0,
}


def compute_grossup_shares(
    lots: deque, cash_due: float, price: float, sale_date: date, tax_settings: dict, *,
    tax_unvested: bool = False,
) -> int:
    """
    Compute how many shares to sell so that net_proceeds (after LT/ST cap gains tax) >= cash_due.
    Walks vested lots in the caller's selected order. Sale estimates include
    ordinary income tax on additional shares. The payoff path independently
    verifies and adjusts its starting estimate.
    Always returns >= ceil(cash_due / price).
    """
    if price <= 0 or cash_due <= 0:
        return 0

    ts = tax_settings
    lt_days = int(ts.get("lt_holding_days", DEFAULT_LT_HOLDING_DAYS))
    lt_rate = (float(ts.get("federal_lt_cg_rate", 0.20))
               + float(ts.get("niit_rate", 0.038))
               + float(ts.get("state_lt_cg_rate", 0.0536)))
    st_rate = (float(ts.get("federal_st_cg_rate", 0.37))
               + float(ts.get("niit_rate", 0.038))
               + float(ts.get("state_st_cg_rate", 0.0765)))

    remaining = cash_due
    total_shares = 0

    for lot in lots:
        if remaining <= 0:
            break
        lot_shares, basis = lot[1], lot[2]
        hold_start = lot[5] if len(lot) > 5 else lot[0]
        rate = lt_rate if is_long_term_holding(_to_date(hold_start), sale_date, lt_days) else st_rate
        # net received per share after paying cap gains tax on the gain portion
        net_per_share = price - rate * max(0.0, price - basis)
        if net_per_share <= 0:
            shares_from_lot = lot_shares
        else:
            shares_from_lot = min(lot_shares, math.ceil(remaining / net_per_share))
        total_shares += shares_from_lot
        remaining -= shares_from_lot * net_per_share

    if remaining > 0:
        net_unvested_share = price * (1 - _unvested_income_rate(ts)) if tax_unvested else price
        if net_unvested_share > 0:
            total_shares += math.ceil(remaining / net_unvested_share)

    return max(total_shares, math.ceil(cash_due / price))


def build_lots_from_overrides(timeline_events: list, overrides: list, as_of: date) -> deque:
    """
    Build a lot deque from manual lot_overrides, looking up hold_start_date from the timeline.
    Each override: {vest_date, grant_year, grant_type, basis_price, shares}
    """
    # Pre-scan for exercise dates on Purchase grants (same logic as build_fifo_lots)
    exercise_dates: dict = {}
    for e in timeline_events:
        if e.get("event_type") == "Exercise" and (e.get("grant_price") or 0) > 0:
            key = (e.get("grant_year"), e.get("grant_type"))
            exercise_dates[key] = _to_date(e["date"])

    lots: deque = deque()
    for ov in overrides:
        vest_date = _to_date(ov["vest_date"])
        gy = ov.get("grant_year")
        gt = ov.get("grant_type")
        basis = float(ov.get("basis_price", 0.0))
        shares = int(ov.get("shares", 0))
        if shares <= 0:
            continue
        hold_start = exercise_dates.get((gy, gt), vest_date)
        lots.append([vest_date, shares, basis, gy, gt, hold_start])
    return lots


def resolve_manual_lots(timeline_events: list, overrides: list, as_of: date,
                        limit: int | None = None) -> tuple[deque, list]:
    """The real lots a manual selection names, as they stand on `as_of`.

    An override identifies a lot (vest date and, when given, grant) and how
    many of its shares to sell. Its stored basis and share count are a
    snapshot from when the user picked it; the timeline may have moved since
    (an earlier sale took the shares, a price edit changed a zero-basis
    vest's basis). So each override takes at most what the matching real
    lots still hold, at their real basis and holding start, and whatever it
    cannot take is returned as missing: [(vest_date, grant_year, grant_type,
    shares)]. `timeline_events` must already carry the Prior Sale Lot
    sentinels of every earlier sale.

    `limit` is the sale's share count: the selection is read in order up to
    it, so a stored list naming more shares than the sale (rows saved before
    selections were validated) never reports shares that were not to be sold
    as missing. Fewer named shares than the sale is a mismatch, not a missing
    lot: the remainder is left to the caller's oversell treatment.
    """
    available = build_fifo_lots(timeline_events, as_of, order='fifo')
    lots: deque = deque()
    missing: list = []
    budget = limit
    for ov in overrides:
        want = int(ov.get("shares", 0))
        if want <= 0:
            continue  # names no shares; a legacy negative count must not widen the budget
        if budget is not None:
            want = min(want, budget)
            budget -= want
            if want == 0:
                continue
        vest_date = _to_date(ov["vest_date"])
        gy, gt = ov.get("grant_year"), ov.get("grant_type")
        for lot in available:
            if want == 0:
                break
            if (_to_date(lot[0]) != vest_date or lot[1] <= 0
                    or (gy is not None and lot[3] != gy) or (gt is not None and lot[4] != gt)):
                continue
            take = min(lot[1], want)
            lots.append([lot[0], take, lot[2], lot[3], lot[4], lot[5]])
            lot[1] -= take
            want -= take
        if want:
            missing.append((vest_date, gy, gt, want))
    return lots, missing


def compute_sale_tax(timeline_events: list, sale: dict, tax_settings: dict,
                     lot_order: str = 'fifo',
                     grant_year: int | None = None,
                     grant_type: str | None = None,
                     prebuilt_lots: deque | None = None) -> dict:
    """
    Compute FIFO cost basis, LT/ST classification, and estimated tax for one sale.

    sale dict keys: date (date), shares (int), price_per_share (float)
    tax_settings dict keys: federal_income_rate, federal_lt_cg_rate, federal_st_cg_rate,
                            niit_rate, state_income_rate, state_lt_cg_rate,
                            state_st_cg_rate, lt_holding_days
    Returns a breakdown dict.
    """
    sale_date = _to_date(sale["date"])
    shares_to_sell = int(sale["shares"])
    price_per_share = float(sale["price_per_share"])
    gross_proceeds = round(shares_to_sell * price_per_share, 2)

    ts = tax_settings
    lt_days = int(ts.get("lt_holding_days", DEFAULT_LT_HOLDING_DAYS))
    fed_lt = float(ts.get("federal_lt_cg_rate", 0.20))
    fed_st = float(ts.get("federal_st_cg_rate", 0.37))
    niit = float(ts.get("niit_rate", 0.038))
    state_lt = float(ts.get("state_lt_cg_rate", 0.0536))
    state_st = float(ts.get("state_st_cg_rate", 0.0765))

    if prebuilt_lots is not None:
        lots = deque(lot[:] for lot in prebuilt_lots)  # copy to avoid mutation
    else:
        lots = build_fifo_lots(timeline_events, sale_date,
                               order=lot_order, grant_year=grant_year, grant_type=grant_type,
                               lt_holding_days=lt_days)
    total_available = sum(l[1] for l in lots)

    # Shares sold before vesting (if user is selling more than available vested shares)
    unvested_shares = max(0, shares_to_sell - total_available)
    vested_shares_to_sell = shares_to_sell - unvested_shares

    # Walk FIFO lots for the vested portion
    lots_consumed = []
    remaining = vested_shares_to_sell
    working_lots = deque(lots)
    while remaining > 0 and working_lots:
        lot_date, lot_shares, lot_basis = working_lots[0][0], working_lots[0][1], working_lots[0][2]
        lot_gy = working_lots[0][3] if len(working_lots[0]) > 3 else None
        lot_gt = working_lots[0][4] if len(working_lots[0]) > 4 else None
        lot_hold_start = working_lots[0][5] if len(working_lots[0]) > 5 else lot_date
        consumed = min(lot_shares, remaining)
        lots_consumed.append({
            "vest_date": lot_date,
            "hold_start_date": lot_hold_start,
            "shares": consumed,
            "basis_price": lot_basis,
            "grant_year": lot_gy,
            "grant_type": lot_gt,
        })
        remaining -= consumed
        if consumed < lot_shares:
            working_lots[0][1] -= consumed
        else:
            working_lots.popleft()

    # Classify each consumed lot as LT or ST, and aggregate per grant
    lt_shares = 0
    st_shares = 0
    lt_basis = 0.0
    st_basis = 0.0
    grant_map: dict = {}  # (grant_year, grant_type) -> {"shares", "lt_shares", "st_shares"}

    for lot in lots_consumed:
        lot_cost = round(lot["shares"] * lot["basis_price"], 2)
        is_lt = is_long_term_holding(_to_date(lot["hold_start_date"]), sale_date, lt_days)
        if is_lt:
            lt_shares += lot["shares"]
            lt_basis += lot_cost
        else:
            st_shares += lot["shares"]
            st_basis += lot_cost
        key = (lot.get("grant_year"), lot.get("grant_type"))
        if key not in grant_map:
            grant_map[key] = {"shares": 0, "lt_shares": 0, "st_shares": 0}
        grant_map[key]["shares"] += lot["shares"]
        if is_lt:
            grant_map[key]["lt_shares"] += lot["shares"]
        else:
            grant_map[key]["st_shares"] += lot["shares"]

    lots_out = [
        {
            "grant_year": k[0],
            "grant_type": k[1],
            "shares": v["shares"],
            "lt_shares": v["lt_shares"],
            "st_shares": v["st_shares"],
        }
        for k, v in grant_map.items()
    ]

    vested_cost_basis = round(lt_basis + st_basis, 2)

    # Compute gains
    vested_proceeds = round(vested_shares_to_sell * price_per_share, 2)
    lt_gain = round(vested_proceeds * (lt_shares / vested_shares_to_sell) - lt_basis, 2) if vested_shares_to_sell > 0 and lt_shares > 0 else 0.0
    st_gain = round(vested_proceeds * (st_shares / vested_shares_to_sell) - st_basis, 2) if vested_shares_to_sell > 0 and st_shares > 0 else 0.0

    # Unvested portion proceeds and cost (unvested treated as ordinary income, basis = 0)
    unvested_proceeds = round(unvested_shares * price_per_share, 2)

    # Offset a vested loss against the other holding period before applying
    # the rates. Keep the original bucket gains for the sale breakdown.
    taxable_lt_gain = round(max(0.0, lt_gain + min(0.0, st_gain)), 2)
    taxable_st_gain = round(max(0.0, st_gain + min(0.0, lt_gain)), 2)
    # NIIT is a separate tax on the lesser of net investment income and the
    # amount by which MAGI (including this sale's net gain) exceeds the filing
    # status threshold.  When the user has not supplied enough income context,
    # retain the old conservative quote but say explicitly that it assumes the
    # entire net gain is exposed to NIIT.
    net_investment_income = round(max(0.0, lt_gain + st_gain), 2)
    filing_status = ts.get("niit_filing_status")
    pre_sale_magi = ts.get("niit_pre_sale_magi")
    threshold = NIIT_THRESHOLDS.get(filing_status)
    if threshold is not None and pre_sale_magi is not None:
        pre_sale_magi = float(pre_sale_magi)
        # Unvested proceeds are ordinary income. They increase MAGI for the
        # threshold test but are not themselves net investment income.
        magi_excess = max(
            0.0,
            pre_sale_magi + unvested_proceeds + net_investment_income - threshold,
        )
        niit_taxable_gain = round(min(net_investment_income, magi_excess), 2)
        niit_assumption = "threshold"
    else:
        pre_sale_magi = None
        niit_taxable_gain = net_investment_income
        niit_assumption = "maximum"
    niit_tax = round(niit_taxable_gain * niit, 2)

    lt_tax = round(taxable_lt_gain * (fed_lt + state_lt), 2)
    st_tax = round(taxable_st_gain * (fed_st + state_st), 2)
    unvested_rate = _unvested_income_rate(ts)
    unvested_tax = round(unvested_proceeds * unvested_rate, 2) if unvested_shares > 0 else 0.0

    estimated_tax = round(lt_tax + st_tax + niit_tax + unvested_tax, 2)
    net_gain = round(lt_gain + st_gain, 2)
    total_cost_basis = vested_cost_basis  # unvested has no prior basis
    net_proceeds = round(gross_proceeds - estimated_tax, 2)

    return {
        "gross_proceeds": gross_proceeds,
        "cost_basis": total_cost_basis,
        "net_gain": net_gain,
        "lt_shares": lt_shares,
        "lt_gain": round(lt_gain, 2),
        "taxable_lt_gain": taxable_lt_gain,
        "lt_rate": round(fed_lt + state_lt, 4),
        "lt_tax": lt_tax,
        "st_shares": st_shares,
        "st_gain": round(st_gain, 2),
        "taxable_st_gain": taxable_st_gain,
        "st_rate": round(fed_st + state_st, 4),
        "st_tax": st_tax,
        "niit_rate": round(niit, 4),
        "niit_taxable_gain": niit_taxable_gain,
        "niit_tax": niit_tax,
        "niit_threshold": threshold,
        "niit_pre_sale_magi": pre_sale_magi,
        "niit_filing_status": filing_status if threshold is not None else None,
        "niit_assumption": niit_assumption,
        "unvested_shares": unvested_shares,
        "unvested_proceeds": unvested_proceeds,
        "unvested_rate": round(unvested_rate, 4),
        "unvested_tax": unvested_tax,
        "estimated_tax": estimated_tax,
        "net_proceeds": net_proceeds,
        "lots": lots_out,
        "lots_consumed": lots_consumed,
    }
