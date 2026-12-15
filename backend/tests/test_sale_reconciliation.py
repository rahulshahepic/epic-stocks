"""Recorded proceeds must agree with the lot choice, even after defaults change."""
import pytest

from tests.conftest import register_user
from tests.test_flexible_payoff import _setup_data

SALE = dict(date="2025-05-01", shares=100, price_per_share=20)


def seed(client):
    register_user(client)
    _setup_data(client)
    assert client.put("/api/tax-settings", json={"lot_selection_method": "fifo"}).is_success


@pytest.mark.parametrize("method,basis,tax,count", [
    ("fifo", 500, 437.40, 103), ("lifo", 800, 349.92, 97), ("epic_lifo", 800, 349.92, 97),
])
def test_recorded_order(client, method, basis, tax, count):
    seed(client)
    params = dict(method=method, sale_date=SALE["date"], price_per_share=20)
    estimate = client.get("/api/sales/estimate", params=dict(params, shares=100)).json()
    assert estimate["estimated_tax"] == tax
    target = client.get("/api/sales/estimate", params=dict(params, target_net_cash=1600)).json()
    assert target["shares_needed"] == count
    sale = client.post("/api/sales", json=dict(SALE, lot_selection_method=method)).json()
    client.put("/api/tax-settings", json={"lot_selection_method": "lifo" if method == "fifo" else "fifo"})
    saved = client.get(f"/api/sales/{sale['id']}/tax").json()
    assert saved["cost_basis"] == basis
    assert saved["estimated_tax"] == tax


def test_recorded_payment(client):
    seed(client)
    sale = client.post("/api/sales", json=dict(SALE, actual_tax_paid=0)).json()
    url = f"/api/sales/{sale['id']}"
    for actual in (0, 125, None):
        if actual != 0:
            sale = client.put(url, json=dict(actual_tax_paid=actual, version=sale["version"])).json()
        assert sale["actual_tax_paid"] == actual
        paid = 437.4 if actual is None else actual
        for record in (client.get(url + "/tax").json(), client.get("/api/sales/tax").json()[str(sale["id"])]):
            assert record["estimated_tax"] == 437.4
            assert record["net_proceeds"] == round(2000 - paid, 2)
        dashboard = client.get("/api/dashboard").json()
        assert dashboard["total_tax_paid"] == paid
        assert dashboard["cash_received"] == round(2000 - paid, 2)
        event = next(e for e in client.get("/api/events").json() if e.get("sale_id") == sale["id"])
        assert event["actual_tax_paid"] == actual
        assert event["estimated_tax"] == 437.4
        exit_data = client.get("/api/preview-exit?date=2030-01-01").json()
        assert exit_data["prior_sales_net"] == round(2000 - paid, 2)
    for invalid in (-1, "invalid"):
        assert client.put(url, json={"actual_tax_paid": invalid}).status_code == 422


def test_manual_preview_and_edit_exclude_original_sale(client):
    seed(client)
    url = "/api/sales"
    params = dict(sale_date=SALE["date"], shares=100, method="lifo")
    line = client.get(url + "/tranche-allocation", params=params).json()["lines"][0]
    lot = {key: line[key] for key in ("vest_date", "grant_year", "grant_type", "basis_price")}
    data = dict(SALE, lot_overrides=[dict(lot, shares=100)], niit_rate=0)
    preview = client.post(url + "/estimate", json=data).json()
    assert preview["estimated_tax"] == 304.32
    sale = client.post(url, json=data).json()
    saved = client.get(f"{url}/{sale['id']}/tax").json()
    assert saved["cost_basis"] == 800
    assert saved["net_proceeds"] == preview["net_proceeds"]
    params["exclude_sale_id"] = sale["id"]
    assert client.get(url + "/tranche-allocation", params=params).json()["lines"][0] == line
    data.pop("shares")
    target = dict(data, exclude_sale_id=sale["id"], target_net_cash=1800, actual_tax_paid=200)
    assert client.post(url + "/estimate", json=target).json()["shares_needed"] == 100
    assert client.post(url + "/estimate", json=dict(target, shares=1)).status_code == 422
    assert client.post(url + "/estimate", json=dict(target, exclude_sale_id=-1)).status_code == 404
    assert client.post(url, json=dict(SALE, lot_selection_method="invalid")).status_code == 422


def test_default_snapshot_and_future_estimate(client):
    seed(client)
    saved = client.post("/api/sales", json=dict(SALE, date="2040-01-01", actual_tax_paid=0)).json()
    assert saved["lot_selection_method"] == "fifo"
    client.put("/api/tax-settings", json={"lot_selection_method": "lifo"})
    result = client.get(f"/api/sales/{saved['id']}/tax").json()
    assert result["actual_tax_paid"] is None
    assert result["net_proceeds"] == 1562.6


@pytest.mark.parametrize("flexible,basis", [(False, 500), (True, 800)])
def test_payoff_order_and_coverage(client, db_session, flexible, basis):
    from tests.test_flexible_payoff import _set_flexible_payoff, LOAN_DATA

    seed(client)
    _set_flexible_payoff(db_session, flexible)
    loan = client.post("/api/loans?generate_payoff_sale=false", json=dict(LOAN_DATA, amount=1500)).json()
    data = dict(SALE, loan_id=loan["id"], lot_selection_method="lifo")
    allocation = client.get("/api/sales/tranche-allocation", params=dict(
        sale_date=data["date"], loan_id=loan["id"], method="lifo", shares=100)).json()
    assert allocation["lines"][0]["basis_price"] * 100 == basis
    preview = client.post("/api/sales/estimate", json=data).json()
    created = client.post("/api/sales", json=dict(data, actual_tax_paid=0))
    assert created.status_code == 201, created.text
    url = f"/api/sales/{created.json()['id']}"
    saved = client.get(url + "/tax").json()
    assert saved["cost_basis"] == basis
    assert saved["estimated_tax"] == preview["estimated_tax"]
    assert saved["net_proceeds"] == 2000
    assert client.put(url, json={"actual_tax_paid": 501}).status_code == 422
    assert client.get(url + "/tax").json()["actual_tax_paid"] == 0
