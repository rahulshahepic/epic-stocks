"""A hand-picked lot is a choice of *which* lot, not a stored copy of it.

Sales with lot_overrides used to be taxed from the saved payload — shares,
basis, vest date — however the account changed afterwards. Selling the same
shares again earlier, or re-pricing a zero-basis vest, left the manual sale
taxing shares that no longer existed at a basis that was no longer true (#1101).
"""
from tests.conftest import register_user, seed_grant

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
