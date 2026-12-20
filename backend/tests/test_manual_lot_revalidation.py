"""A hand-picked lot is a choice of *which* lot, not a stored copy of it.

Sales with lot_overrides used to be taxed from the saved payload — shares,
basis, vest date — however the account changed afterwards. Selling the same
shares again earlier, or re-pricing a zero-basis vest, left the manual sale
taxing shares that no longer existed at a basis that was no longer true (#1101).
"""
from tests.conftest import register_user, seed_grant, user_key

LOT_2021 = {"vest_date": "2021-03-01", "grant_year": 2020, "grant_type": "Purchase", "basis_price": 1.0}


def _prices(client, *rows):
    out = []
    for day, price in rows:
        r = client.post("/api/prices", json={"effective_date": day, "price": price})
        assert r.status_code == 201, r.text
        out.append(r.json())
    return out


def _purchase_account(client):
    register_user(client)
    seed_grant(client)  # 1,000 shares at $1, 250 a year from 2021-03-01
    _prices(client, ("2020-01-01", 1.0), ("2025-01-01", 10.0))


def _manual(day, shares, lot=LOT_2021, **extra):
    return {"date": day, "shares": shares, "price_per_share": 10,
            "lot_overrides": [dict(lot, shares=shares)], **extra}


def test_shares_sold_earlier_are_not_taxed_again_from_a_stored_lot(client):
    _purchase_account(client)
    manual = client.post("/api/sales", json=_manual("2026-06-01", 250))
    assert manual.status_code == 201, manual.text
    earlier = client.post("/api/sales", json={
        "date": "2026-01-01", "shares": 1000, "price_per_share": 10, "lot_selection_method": "fifo"})
    assert earlier.status_code == 201, earlier.text

    tax = client.get(f"/api/sales/{manual.json()['id']}/tax").json()
    bulk = client.get("/api/sales/tax").json()[str(manual.json()["id"])]
    for record in (tax, bulk):
        assert record["lt_shares"] == 0
        assert record["cost_basis"] == 0
        assert record["unvested_shares"] == 250
        assert record["manual_lot_shortfall"] == 250
        assert record["manual_lot_missing"] == [
            {"vest_date": "2021-03-01", "grant_year": 2020, "grant_type": "Purchase", "shares": 250}]
    first = client.get(f"/api/sales/{earlier.json()['id']}/tax").json()
    assert first["lt_shares"] == 1000 and first["unvested_shares"] == 0
    assert first["manual_lot_shortfall"] == 0


def test_basis_and_holding_period_come_from_the_real_lot(client):
    register_user(client)
    grant = client.post("/api/grants", json={
        "year": 2020, "type": "Free", "shares": 400, "price": 0.0,
        "vest_start": "2021-03-01", "periods": 4, "exercise_date": "2020-12-31",
    })
    assert grant.status_code == 201, grant.text
    _, vest_price, _ = _prices(client, ("2020-01-01", 1.0), ("2021-01-01", 5.0), ("2025-01-01", 10.0))
    lot = {"vest_date": "2021-03-01", "grant_year": 2020, "grant_type": "Free", "basis_price": 5.0}
    sale = client.post("/api/sales", json=_manual("2026-06-01", 100, lot))
    assert sale.status_code == 201, sale.text
    url = f"/api/sales/{sale.json()['id']}/tax"
    assert client.get(url).json()["cost_basis"] == 500

    edited = client.put(f"/api/prices/{vest_price['id']}", json={"price": 6.0, "version": vest_price["version"]})
    assert edited.status_code == 200, edited.text
    after = client.get(url).json()
    assert after["cost_basis"] == 600
    assert after["manual_lot_shortfall"] == 0

    # A payload basis that disagrees with the lot is not trusted either.
    sale2 = client.post("/api/sales", json=_manual("2026-07-01", 50, dict(lot, vest_date="2022-03-01", basis_price=0.01)))
    assert sale2.status_code == 201, sale2.text
    assert client.get(f"/api/sales/{sale2.json()['id']}/tax").json()["cost_basis"] == 300


def test_create_and_update_refuse_lots_that_are_not_available(client):
    _purchase_account(client)
    sold = client.post("/api/sales", json={
        "date": "2026-01-01", "shares": 1000, "price_per_share": 10, "lot_selection_method": "fifo"})
    assert sold.status_code == 201, sold.text
    before = client.get("/api/sales").json()

    refused = client.post("/api/sales", json=_manual("2026-06-01", 250))
    assert refused.status_code == 422
    assert "2021-03-01" in refused.json()["detail"]
    assert client.get("/api/sales").json() == before

    client.delete(f"/api/sales/{sold.json()['id']}")
    sale = client.post("/api/sales", json=_manual("2026-06-01", 250)).json()
    url = f"/api/sales/{sale['id']}"
    too_many = client.put(url, json={"version": sale["version"], "shares": 300,
                                     "lot_overrides": [dict(LOT_2021, shares=300)]})
    assert too_many.status_code == 422
    mismatch = client.put(url, json={"version": sale["version"], "shares": 200})
    assert mismatch.status_code == 422
    assert "200" in mismatch.json()["detail"]
    assert [s["shares"] for s in client.get("/api/sales").json()] == [250]

    preview = client.post("/api/sales/estimate", json=_manual("2026-06-01", 300, exclude_sale_id=sale["id"]))
    assert preview.status_code == 200, preview.text
    # 250 from the lot: gain 2,250 at 20% + 5.36% + 3.8% NIIT = 656.10. The 50
    # it no longer holds are taxed as income: 500 at 37% + 7.65% = 223.25.
    assert preview.json()["estimated_tax"] == 879.35


def test_same_day_sales_keep_their_saved_order_when_one_is_edited(client):
    """Codex review on #1110: validation and preview used to re-run the edited
    sale after every other sale on its date, so a valid manual sale was
    refused once a later same-day sale had drawn from the other lots."""
    _purchase_account(client)
    first = client.post("/api/sales", json=_manual("2026-06-01", 250)).json()
    second = client.post("/api/sales", json={
        "date": "2026-06-01", "shares": 250, "price_per_share": 10, "lot_selection_method": "fifo"})
    assert second.status_code == 201, second.text
    for sale in (first, second.json()):
        tax = client.get(f"/api/sales/{sale['id']}/tax").json()
        assert (tax["lt_shares"], tax["unvested_shares"], tax["manual_lot_shortfall"]) == (250, 0, 0)
    # The FIFO sale took the 2022 lot because the manual sale precedes it.
    assert client.get(f"/api/sales/{second.json()['id']}/tax").json()["lots"][0]["shares"] == 250

    unchanged = client.put(f"/api/sales/{first['id']}", json={
        "version": first["version"], "shares": 250, "lot_overrides": [dict(LOT_2021, shares=250)]})
    assert unchanged.status_code == 200, unchanged.text
    preview = client.post("/api/sales/estimate", json=_manual("2026-06-01", 250, exclude_sale_id=first["id"]))
    assert preview.json()["estimated_tax"] == 656.1  # all 250 long-term from the lot, none as income
    lines = client.get("/api/sales/tranche-allocation", params={
        "sale_date": "2026-06-01", "shares": 250, "method": "fifo", "exclude_sale_id": first["id"]}).json()["lines"]
    assert lines[0]["vest_date"] == "2021-03-01" and lines[0]["available_shares"] == 250


def _stored_sale(db_session, client, shares, overrides):
    """A legacy row saved before selections were validated."""
    from scaffold.models import Sale, User
    created = client.post("/api/sales", json=_manual("2026-06-01", 10)).json()
    with user_key(db_session.query(User).one()):
        row = db_session.get(Sale, created["id"])
        row.shares, row.lot_overrides = shares, overrides
        db_session.commit()
    return created["id"]


def test_stored_selections_are_read_up_to_the_sale_share_count(client, db_session):
    """Codex review on #1110: a legacy selection naming more shares than the
    sale reported the excess as missing although it was never to be sold."""
    _purchase_account(client)
    earlier = client.post("/api/sales", json={
        "date": "2026-01-01", "shares": 220, "price_per_share": 10, "lot_selection_method": "fifo"})
    assert earlier.status_code == 201, earlier.text  # leaves 30 in the 2021 lot
    cases = [
        (30, [dict(LOT_2021, shares=100)], (30, 0, 0)),     # overspecified: only 30 are sold
        (50, [dict(LOT_2021, shares=30)], (30, 20, 0)),     # underspecified: a mismatch, not a missing lot
        (40, [dict(LOT_2021, shares=100)], (30, 10, 10)),   # 40 of the lot are sold, it holds 30
        # Nonpositive legacy counts name nothing and must not widen the budget.
        (30, [dict(LOT_2021, shares=-70), dict(LOT_2021, shares=100)], (30, 0, 0)),
        (30, [dict(LOT_2021, shares=0), dict(LOT_2021, shares=100)], (30, 0, 0)),
    ]
    for shares, overrides, expected in cases:
        sale_id = _stored_sale(db_session, client, shares, overrides)
        single = client.get(f"/api/sales/{sale_id}/tax").json()
        bulk = client.get("/api/sales/tax").json()[str(sale_id)]
        for record in (single, bulk):
            got = (record["lt_shares"] + record["st_shares"], record["unvested_shares"], record["manual_lot_shortfall"])
            assert got == expected, (shares, overrides, record)
            assert record["manual_lot_shortfall"] <= record["unvested_shares"]
            assert sum(m["shares"] for m in record["manual_lot_missing"]) == record["manual_lot_shortfall"]
        client.delete(f"/api/sales/{sale_id}")
