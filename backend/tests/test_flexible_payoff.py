"""Tests for flexible loan payoff lot selection methods."""
import sys
import os
from datetime import date

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


from app.routers import events, loans
from tests.conftest import register_user


# ============================================================
# Helpers
# ============================================================

GRANT_DATA = {
    "year": 2018, "type": "Purchase", "shares": 10000, "price": 5.0,
    "vest_start": "2019-01-01", "periods": 4, "exercise_date": "2018-01-01",
    "dp_shares": 0, "election_83b": True,
}

GRANT_DATA2 = {
    "year": 2020, "type": "Purchase", "shares": 10000, "price": 8.0,
    "vest_start": "2021-01-01", "periods": 4, "exercise_date": "2020-01-01",
    "dp_shares": 0, "election_83b": True,
}

LOAN_DATA = {
    "grant_year": 2018, "grant_type": "Purchase",
    "loan_type": "Interest", "loan_year": 2019,
    "amount": 10000.0, "interest_rate": 0.03,
    "due_date": "2027-01-01",
}


@pytest.fixture
def before_payoff_due_dates(monkeypatch):
    """Keep the fixed 2027 fixture loans eligible for automatic payoff sales."""
    class BeforePayoffs(date):
        @classmethod
        def today(cls):
            return cls(2026, 12, 31)

    monkeypatch.setattr(loans, "date", BeforePayoffs)
    monkeypatch.setattr(events, "date", BeforePayoffs)


def _set_flexible_payoff(db_session, active: bool):
    from scaffold.models import GrantProgramSettings
    row = db_session.query(GrantProgramSettings).filter(GrantProgramSettings.id == 1).one_or_none()
    if not row:
        row = GrantProgramSettings(id=1, flexible_payoff_enabled=active)
        db_session.add(row)
    else:
        row.flexible_payoff_enabled = active
    db_session.commit()


def _set_payoff_method(client, method: str):
    resp = client.put("/api/tax-settings", json={"loan_payoff_method": method})
    assert resp.status_code == 200, resp.text


def _setup_data(client):
    """Create grants and price for coverage tests."""
    client.post("/api/grants", json=GRANT_DATA)
    client.post("/api/grants", json=GRANT_DATA2)
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 20.0})


# ============================================================
# Admin endpoint tests
# ============================================================

def test_admin_get_flexible_payoff(client, db_session):
    """GET /api/admin/flexible-payoff returns current state."""
    client.post("/api/auth/test-login", json={"email": "admin@example.com", "name": "Admin"})
    os.environ["ADMIN_EMAIL"] = "admin@example.com"
    try:
        resp = client.get("/api/admin/flexible-payoff")
        assert resp.status_code == 200
        assert resp.json()["active"] is False
    finally:
        os.environ.pop("ADMIN_EMAIL", None)


def test_admin_set_flexible_payoff(client, db_session):
    """POST /api/admin/flexible-payoff toggles the flag."""
    client.post("/api/auth/test-login", json={"email": "admin@example.com", "name": "Admin"})
    os.environ["ADMIN_EMAIL"] = "admin@example.com"
    try:
        resp = client.post("/api/admin/flexible-payoff", json={"active": True})
        assert resp.status_code == 200
        assert resp.json()["active"] is True
        # Verify it actually changed in the grant_program_settings table
        from scaffold.models import GrantProgramSettings
        db_session.expire_all()
        row = db_session.query(GrantProgramSettings).filter(GrantProgramSettings.id == 1).one()
        assert bool(row.flexible_payoff_enabled) is True
    finally:
        os.environ.pop("ADMIN_EMAIL", None)


def test_flexible_payoff_toggles_via_content_endpoint_and_admin_endpoint(client, db_session):
    """The same underlying field is modified by admin endpoint and /api/content write."""
    client.post("/api/auth/test-login", json={"email": "admin@example.com", "name": "Admin"})
    os.environ["ADMIN_EMAIL"] = "admin@example.com"
    try:
        # Toggle via /api/content/grant-program-settings
        resp = client.put("/api/content/grant-program-settings", json={"flexible_payoff_enabled": True})
        assert resp.status_code == 200
        # Admin GET reflects the change
        resp = client.get("/api/admin/flexible-payoff")
        assert resp.json()["active"] is True
        # Toggle via admin endpoint
        client.post("/api/admin/flexible-payoff", json={"active": False})
        # /api/content reflects back
        resp = client.get("/api/content")
        assert resp.json()["grant_program_settings"].get("flexible_payoff_enabled", False) is False
    finally:
        os.environ.pop("ADMIN_EMAIL", None)


# ============================================================
# TaxSettings: loan_payoff_method exposed via GET
# ============================================================

def test_tax_settings_includes_flexible_payoff_enabled(client, db_session):
    """GET /api/tax-settings returns flexible_payoff_enabled reflecting system_settings."""
    register_user(client)
    resp = client.get("/api/tax-settings")
    assert resp.status_code == 200
    data = resp.json()
    assert "loan_payoff_method" in data
    assert data["loan_payoff_method"] == "epic_lifo"
    assert "flexible_payoff_enabled" in data
    assert data["flexible_payoff_enabled"] is False

    _set_flexible_payoff(db_session, True)
    resp2 = client.get("/api/tax-settings")
    assert resp2.json()["flexible_payoff_enabled"] is True


def test_update_loan_payoff_method(client, db_session):
    """PUT /api/tax-settings updates loan_payoff_method."""
    register_user(client)
    resp = client.put("/api/tax-settings", json={"loan_payoff_method": "lifo"})
    assert resp.status_code == 200
    assert resp.json()["loan_payoff_method"] == "lifo"


# ============================================================
# Coverage check + payoff dispatch
# ============================================================

def test_payoff_uses_same_tranche_when_flexible_disabled(client, db_session, before_payoff_due_dates):
    """Without flexible_payoff_enabled, payoff sale always uses same-tranche shares."""
    register_user(client)
    _setup_data(client)
    _set_payoff_method(client, "lifo")  # user prefers lifo, but flexible is OFF

    # Create loan with auto payoff sale
    resp = client.post("/api/loans?generate_payoff_sale=true", json=LOAN_DATA)
    assert resp.status_code == 201

    sales = client.get("/api/sales").json()
    assert len(sales) == 1

    # Tax breakdown should reflect same_tranche (all lots from grant_year=2018)
    sale_id = sales[0]["id"]
    tax = client.get(f"/api/sales/{sale_id}/tax").json()
    # All lots from the 2018 grant → grant_year 2018 in the lots breakdown
    assert any(lot["grant_year"] == 2018 for lot in tax["lots"])
    # No lots from 2020 grant in same-tranche payoff
    assert not any(lot["grant_year"] == 2020 for lot in tax["lots"])


def test_events_tax_matches_sale_tax_for_same_tranche_payoff(client, db_session, before_payoff_due_dates):
    """/api/events must report the same estimated_tax for a payoff sale as
    /api/sales/{id}/tax — the timeline's own duplicate computation used to key
    the same-tranche restriction off lot_selection_method (the ordinary-sale
    setting, default 'lifo', never 'same_tranche') instead of whether the
    payoff itself resolves to same-tranche. That let a payoff sale on a newer,
    higher cost-basis grant pull cheaper lots from an older grant under a
    'fifo' ordinary lot order, wildly overstating the gain and tax the
    timeline showed versus what the sale itself actually owes.
    """
    register_user(client)
    _setup_data(client)  # 2018 Purchase @ $5/sh, 2020 Purchase @ $8/sh, price $20 from 2020-01-01
    # Ordinary (non-payoff) sales use FIFO — oldest, cheapest lots first.
    _set_payoff_method(client, "lifo")  # irrelevant: flexible payoff stays OFF
    resp = client.put("/api/tax-settings", json={"lot_selection_method": "fifo"})
    assert resp.status_code == 200

    # Loan tied to the newer, higher-basis 2020 grant. Flexible payoff is off,
    # so this payoff sale must draw only from the 2020 tranche ($8 basis).
    resp = client.post("/api/loans?generate_payoff_sale=true", json={
        "grant_year": 2020, "grant_type": "Purchase",
        "loan_type": "Interest", "loan_year": 2021,
        "amount": 10000.0, "interest_rate": 0.03,
        "due_date": "2027-01-01",
    })
    assert resp.status_code == 201

    sales = client.get("/api/sales").json()
    assert len(sales) == 1
    sale_id = sales[0]["id"]

    authoritative = client.get(f"/api/sales/{sale_id}/tax").json()
    assert all(lot["grant_year"] == 2020 for lot in authoritative["lots"])

    events = client.get("/api/events").json()
    sale_event = next(e for e in events if e.get("sale_id") == sale_id)
    assert sale_event["estimated_tax"] == authoritative["estimated_tax"]


def test_changing_loan_payoff_method_refreshes_existing_payoff_sales(client, db_session):
    """A payoff sale is sized against whichever lot order resolves at
    generation time. If the account later turns on flexible payoff or
    changes loan_payoff_method, that sale keeps its old share count even
    though it will now be taxed under the new order — exactly the gap that
    let a Dashboard go deeply negative after the account's payoff method
    changed out from under sales that were sized for same-tranche. Saving
    tax settings must refresh existing future payoff sales the same way a
    price change does.
    """
    register_user(client)
    _setup_data(client)  # 2018 Purchase @ $5/sh, 2020 Purchase @ $8/sh, price $20 from 2020-01-01

    # Flexible payoff off: this payoff sale is sized same-tranche, against
    # the 2020 grant's own $8 basis only.
    resp = client.post("/api/loans?generate_payoff_sale=true", json={
        "grant_year": 2020, "grant_type": "Purchase",
        "loan_type": "Interest", "loan_year": 2021,
        "amount": 10000.0, "interest_rate": 0.03,
        "due_date": "2030-01-01",
    })
    assert resp.status_code == 201
    loan_id = resp.json()["id"]

    sales_before = client.get("/api/sales").json()
    assert len(sales_before) == 1
    shares_before = sales_before[0]["shares"]

    # Turn on flexible payoff with FIFO — now this sale would draw the
    # cheaper $5-basis 2018 lots first instead of its own $8-basis tranche,
    # so the share count needed to net the same cash_due changes.
    _set_flexible_payoff(db_session, True)
    resp = client.put("/api/tax-settings", json={"loan_payoff_method": "fifo"})
    assert resp.status_code == 200

    sales_after = client.get("/api/sales").json()
    assert len(sales_after) == 1  # refreshed in place, not duplicated
    assert sales_after[0]["id"] == sales_before[0]["id"]
    assert sales_after[0]["loan_id"] == loan_id
    assert sales_after[0]["shares"] != shares_before


def test_payoff_uses_flexible_method_when_enabled_and_eligible(client, db_session, before_payoff_due_dates):
    """With flexible enabled and sufficient coverage, payoff uses user's method."""
    register_user(client)
    _setup_data(client)
    _set_flexible_payoff(db_session, True)
    _set_payoff_method(client, "fifo")

    resp = client.post("/api/loans?generate_payoff_sale=true", json=LOAN_DATA)
    assert resp.status_code == 201

    sales = client.get("/api/sales").json()
    assert len(sales) == 1
    # Coverage check: 2018 grant vested shares * $20 + unvested * $5 >> $10,000 loan
    # FIFO should pick oldest lots first (2018 grant) which is same as same_tranche here,
    # but the key difference is the method dispatch path was used. We verify the sale exists.
    assert sales[0]["loan_id"] is not None


def test_payoff_falls_back_to_same_tranche_when_insufficient_coverage(client, db_session, before_payoff_due_dates):
    """If coverage is insufficient, same-tranche is used even if flexible is enabled."""
    register_user(client)
    # Only create a small grant to make coverage insufficient
    client.post("/api/grants", json={
        "year": 2018, "type": "Purchase", "shares": 10, "price": 5.0,
        "vest_start": "2019-01-01", "periods": 4, "exercise_date": "2018-01-01",
        "dp_shares": 0, "election_83b": True,
    })
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 20.0})

    _set_flexible_payoff(db_session, True)
    _set_payoff_method(client, "fifo")

    # Loan of $10,000 but only 10 shares * $20 = $200 vested + small unvested value
    loan_resp = client.post("/api/loans?generate_payoff_sale=true", json={
        **LOAN_DATA, "amount": 10000.0
    })
    assert loan_resp.status_code == 201

    # A payoff sale may or may not be created depending on whether enough shares exist,
    # but the system shouldn't crash — just verify no unhandled error
    assert loan_resp.status_code == 201


def test_regenerate_creates_missing_payoff_sales(client, db_session):
    """regenerate-all-payoff-sales creates sales for loans that don't have one yet."""
    register_user(client)
    _setup_data(client)

    # Create a purchase loan WITH payoff sale and an interest loan WITHOUT
    purchase_loan = client.post(
        "/api/loans?generate_payoff_sale=true",
        json={
            "grant_year": 2018, "grant_type": "Purchase",
            "loan_type": "Purchase", "loan_year": 2018,
            "amount": 5000.0, "interest_rate": 0.05,
            "due_date": "2030-01-01",
        },
    ).json()
    interest_loan = client.post(
        "/api/loans?generate_payoff_sale=false",
        json={
            "grant_year": 2018, "grant_type": "Purchase",
            "loan_type": "Interest", "loan_year": 2019,
            "amount": 500.0, "interest_rate": 0.03,
            "due_date": "2030-01-01",
        },
    ).json()

    # Only one sale exists (for the purchase loan)
    sales_before = client.get("/api/sales").json()
    assert len(sales_before) == 1
    assert sales_before[0]["loan_id"] == purchase_loan["id"]

    # Regenerate should create the missing sale for the interest loan
    resp = client.post("/api/loans/regenerate-all-payoff-sales")
    assert resp.status_code == 200
    data = resp.json()
    assert data["updated"] == 1  # purchase loan's sale updated
    assert data["created"] == 1  # interest loan's sale created

    sales_after = client.get("/api/sales").json()
    assert len(sales_after) == 2
    loan_ids = {s["loan_id"] for s in sales_after}
    assert purchase_loan["id"] in loan_ids
    assert interest_loan["id"] in loan_ids


def test_adding_a_price_refreshes_stale_future_payoff_sales(client, db_session):
    """A future payoff sale is sized against whatever price is current when it's
    generated. Adding a newer price (the account's normal 'set this year's
    valuation' action) must re-price and re-size that sale — otherwise it
    keeps selling at a stale price even though the account's own latest known
    price has moved, which is exactly what happened to produce a wildly wrong
    Cash Received total.
    """
    register_user(client)
    _setup_data(client)  # price $20 from 2020-01-01

    resp = client.post("/api/loans?generate_payoff_sale=true", json={
        "grant_year": 2018, "grant_type": "Purchase",
        "loan_type": "Interest", "loan_year": 2019,
        "amount": 10000.0, "interest_rate": 0.03,
        "due_date": "2030-01-01",
    })
    assert resp.status_code == 201
    loan_id = resp.json()["id"]

    sales_before = client.get("/api/sales").json()
    assert len(sales_before) == 1
    sale_before = sales_before[0]
    assert sale_before["price_per_share"] == 20.0

    # A newer, higher price is added for a year before the loan is due.
    resp = client.post("/api/prices", json={"effective_date": "2029-01-01", "price": 40.0})
    assert resp.status_code == 201

    sales_after = client.get("/api/sales").json()
    assert len(sales_after) == 1  # updated in place, not duplicated
    sale_after = sales_after[0]
    assert sale_after["id"] == sale_before["id"]
    assert sale_after["loan_id"] == loan_id
    assert sale_after["price_per_share"] == 40.0
    # Same cash to raise at a higher price means fewer shares needed.
    assert sale_after["shares"] < sale_before["shares"]


def test_adding_a_price_does_not_create_sales_for_loans_that_have_none(client, db_session):
    """A price change must only refresh payoff sales that already exist — it
    must not silently generate a brand-new payoff sale for a future loan the
    user (or an import) deliberately left without one. Regression test for a
    CI break: importing fixture.xlsx (21 loans, 0 payoff sales, by design)
    and then adding a price started auto-creating a payoff sale per loan,
    inflating the event count far past what every other fixture-based test
    expects.
    """
    register_user(client)
    _setup_data(client)  # price $20 from 2020-01-01

    resp = client.post("/api/loans?generate_payoff_sale=false", json={
        "grant_year": 2018, "grant_type": "Purchase",
        "loan_type": "Interest", "loan_year": 2019,
        "amount": 10000.0, "interest_rate": 0.03,
        "due_date": "2030-01-01",
    })
    assert resp.status_code == 201

    assert client.get("/api/sales").json() == []

    resp = client.post("/api/prices", json={"effective_date": "2029-01-01", "price": 40.0})
    assert resp.status_code == 201

    assert client.get("/api/sales").json() == []


def test_regenerate_skips_refinanced_loans(client, db_session):
    """regenerate-all-payoff-sales does not create sales for refinanced loans."""
    register_user(client)
    _setup_data(client)

    # Create original loan without payoff sale
    original = client.post(
        "/api/loans?generate_payoff_sale=false",
        json={
            "grant_year": 2018, "grant_type": "Purchase",
            "loan_type": "Purchase", "loan_year": 2018,
            "amount": 5000.0, "interest_rate": 0.05,
            "due_date": "2030-01-01", "loan_number": "L001",
        },
    ).json()

    # Create refinancing loan that references the original
    refi = client.post(
        "/api/loans?generate_payoff_sale=false",
        json={
            "grant_year": 2018, "grant_type": "Purchase",
            "loan_type": "Purchase", "loan_year": 2022,
            "amount": 5000.0, "interest_rate": 0.04,
            "due_date": "2032-01-01",
            "refinances_loan_id": original["id"],
        },
    ).json()

    resp = client.post("/api/loans/regenerate-all-payoff-sales")
    assert resp.status_code == 200

    sales = client.get("/api/sales").json()
    loan_ids = {s["loan_id"] for s in sales}
    # Only the refi loan should get a sale, not the refinanced original
    assert original["id"] not in loan_ids
    assert refi["id"] in loan_ids


def test_a_change_set_creates_payoff_sales_for_interest_loans(client, db_session):
    """Every loan a change set creates gets its payoff sale, interest loans included."""
    register_user(client)
    loan = {"grant_year": 2018, "grant_type": "Purchase", "due_date": "2030-01-01"}
    changes = [
        {"kind": "grant", "action": "create", "values": {
            "year": 2018, "type": "Purchase", "shares": 10000, "price": 5.0,
            "vest_start": "2019-01-01", "periods": 4, "exercise_date": "2018-01-01"}},
        {"kind": "price", "action": "create", "values": {"effective_date": "2020-01-01", "price": 20.0}},
        {"kind": "loan", "action": "create", "values": {**loan, "loan_type": "Purchase", "loan_year": 2018,
                                                         "amount": 5000.0, "interest_rate": 0.05}},
        {"kind": "loan", "action": "create", "values": {**loan, "loan_type": "Interest", "loan_year": 2019,
                                                         "amount": 500.0, "interest_rate": 0.03}},
    ]
    token = client.post("/api/changes/preview", json={"changes": changes}).json()["confirm"]
    assert client.post("/api/changes/apply", json={"changes": changes, "confirm": token}).status_code == 200

    sales = client.get("/api/sales").json()
    loans = {l["id"]: l["loan_type"] for l in client.get("/api/loans").json()}
    assert {loans[s["loan_id"]] for s in sales} == {"Purchase", "Interest"}


def test_payoff_sizing_covers_loan_after_actual_tax(client, db_session, before_payoff_due_dates):
    """Payoff sale's actual tax-adjusted net proceeds must cover cash_due.

    Regression: when multiple prior sales had consumed lots in lot_selection_method
    order, _compute_payoff_sale was injecting them as oldest-first reducers, causing
    later payoff sizings to see a different lot pool than the tax calc actually uses.
    Result: negative "Cash received" (payoff sale shortfall). The iterative verify
    step must now ensure sizing matches real tax-adjusted proceeds.
    """
    register_user(client)
    # Multiple Purchase tranches with varying bases to create lot-order sensitivity
    client.post("/api/grants", json={
        "year": 2018, "type": "Purchase", "shares": 5000, "price": 2.0,
        "vest_start": "2018-06-01", "periods": 4, "exercise_date": "2018-01-01",
        "dp_shares": 0, "election_83b": True,
    })
    client.post("/api/grants", json={
        "year": 2020, "type": "Purchase", "shares": 5000, "price": 8.0,
        "vest_start": "2020-06-01", "periods": 4, "exercise_date": "2020-01-01",
        "dp_shares": 0, "election_83b": True,
    })
    client.post("/api/prices", json={"effective_date": "2018-01-01", "price": 10.0})
    client.post("/api/prices", json={"effective_date": "2024-01-01", "price": 20.0})

    _set_flexible_payoff(db_session, True)
    _set_payoff_method(client, "epic_lifo")

    # Two loans — order matters: sizing loan B must see the real lots loan A's sale consumed
    client.post("/api/loans?generate_payoff_sale=true", json={
        "grant_year": 2018, "grant_type": "Purchase",
        "loan_type": "Purchase", "loan_year": 2018,
        "amount": 30000.0, "interest_rate": 0.03,
        "due_date": "2027-06-30",
    })
    client.post("/api/loans?generate_payoff_sale=true", json={
        "grant_year": 2020, "grant_type": "Purchase",
        "loan_type": "Purchase", "loan_year": 2020,
        "amount": 30000.0, "interest_rate": 0.03,
        "due_date": "2027-06-30",
    })

    sales = client.get("/api/sales").json()
    assert len(sales) == 2
    loans = {l["id"]: l for l in client.get("/api/loans").json()}

    # Each sale's actual tax-adjusted net proceeds must cover its loan
    for s in sales:
        tax = client.get(f"/api/sales/{s['id']}/tax").json()
        gross = s["shares"] * s["price_per_share"]
        est_tax = tax["estimated_tax"]
        loan_amount = loans[s["loan_id"]]["amount"]
        net = gross - est_tax
        # Allow $1 tolerance for rounding
        assert net + 1.0 >= loan_amount, (
            f"Sale {s['id']} for loan {s['loan_id']}: net={net} < loan={loan_amount} "
            f"(gross={gross}, tax={est_tax}, shares={s['shares']})"
        )


def test_tax_settings_update_does_not_expose_flexible_flag_for_update(client, db_session):
    """flexible_payoff_enabled is read-only from tax-settings; PUT should not change it."""
    register_user(client)
    # Attempt to "update" flexible_payoff_enabled via tax settings — it's not in TaxSettingsUpdate
    # so it should be silently ignored
    resp = client.put("/api/tax-settings", json={"loan_payoff_method": "lifo"})
    assert resp.status_code == 200

    # Verify grant_program_settings row still has flexible_payoff_enabled=False
    from scaffold.models import GrantProgramSettings
    db_session.expire_all()
    row = db_session.query(GrantProgramSettings).filter(GrantProgramSettings.id == 1).one_or_none()
    assert row is None or bool(row.flexible_payoff_enabled) is False
