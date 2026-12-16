"""A loan on the list is not automatically a loan you owe.

`list_loans` returned every row flat, each with a balance. A refinance chain
keeps every link, so one 76k debt appeared four times at 76k — and an assistant
totalling the column reported four debts. #516 fixed the dashboard's
aggregates; the list itself still invited the same mistake, one endpoint away.

The rows stay: refinance history is worth having. What changed is that each
row says which of four states it is in, and carries a balance that matches.
"""
import os
import sys
from datetime import date

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from tests.conftest import register_user
from tests.test_mcp_tools import Mcp

GRANT = {"year": 2020, "type": "Purchase", "shares": 10000, "price": 1.5,
         "vest_start": "2021-03-01", "periods": 5, "exercise_date": "2020-12-31"}
PRINCIPAL = 76_296.60


def body(**kw):
    out = {"grant_year": 2020, "grant_type": "Purchase", "loan_type": "Purchase",
           "loan_year": 2020, "amount": PRINCIPAL, "interest_rate": 0.03,
           "due_date": "2030-12-31"}
    out.update(kw)
    return out


@pytest.fixture()
def account(client):
    register_user(client)
    client.post("/api/grants", json=GRANT)
    client.post("/api/prices", json={"effective_date": "2021-06-01", "price": 2.0})
    return client


def chain(client, length):
    previous = None
    ids = []
    for i in range(length):
        payload = body(loan_number=f"L{i}")
        if previous is not None:
            payload["refinances_loan_id"] = previous
        previous = client.post("/api/loans?generate_payoff_sale=false",
                               json=payload).json()["id"]
        ids.append(previous)
    return ids


def by_id(listed):
    return {row["id"]: row for row in listed["loans"]}


# ── the chain ───────────────────────────────────────────────────────────────

def test_superseded_links_are_marked_and_carry_no_balance(account):
    """The report verbatim: four links of one 76,296.60 debt, four balances."""
    ids = chain(account, 4)
    listed = Mcp(account).call("list_loans")
    rows = by_id(listed)

    assert [rows[i]["status"] for i in ids] == ["refinanced"] * 3 + ["outstanding"]
    assert [rows[i]["balance"] for i in ids[:3]] == [0.0, 0.0, 0.0]
    assert rows[ids[-1]]["balance"] == PRINCIPAL


def test_the_history_is_kept_not_hidden(account):
    """Dropping the old links would lose what the debt has cost over time."""
    ids = chain(account, 4)
    rows = by_id(Mcp(account).call("list_loans"))
    assert len(rows) == 4
    assert all(rows[i]["amount"] == PRINCIPAL for i in ids)


def test_each_link_names_the_loan_that_replaced_it(account):
    ids = chain(account, 3)
    rows = by_id(Mcp(account).call("list_loans"))
    assert [rows[i]["superseded_by_loan_id"] for i in ids] == [ids[1], ids[2], None]


def test_totalling_the_balances_gives_the_reported_total(account):
    """The invariant that makes the naive read correct rather than merely warned
    against: a reader who sums the column lands on the same number."""
    chain(account, 4)
    listed = Mcp(account).call("list_loans")
    assert sum(r["balance"] for r in listed["loans"]) == pytest.approx(
        listed["total_outstanding"])


def test_the_total_is_the_apps_own_figure(account, db_session):
    from app.routers.events import _compute_outstanding_principal
    from scaffold.models import Loan, LoanPayment, Sale, User
    from tests.conftest import user_key

    chain(account, 3)
    user = db_session.query(User).one()
    with user_key(user):
        expected = _compute_outstanding_principal(
            db_session.query(Loan).filter(Loan.user_id == user.id).all(),
            db_session.query(LoanPayment).filter(LoanPayment.user_id == user.id).all(),
            db_session.query(Sale).filter(Sale.user_id == user.id).all(),
            date.today(),
        )
    assert Mcp(account).call("list_loans")["total_outstanding"] == pytest.approx(expected)


# ── the other three states ──────────────────────────────────────────────────

def test_an_ordinary_loan_is_outstanding(account):
    account.post("/api/loans?generate_payoff_sale=false", json=body(loan_number="A"))
    row = Mcp(account).call("list_loans")["loans"][0]
    assert row["status"] == "outstanding"
    assert row["balance"] == PRINCIPAL


def test_an_early_payment_comes_off_the_balance(account):
    created = account.post("/api/loans?generate_payoff_sale=false",
                           json=body(loan_number="A")).json()
    account.post("/api/loan-payments", json={
        "loan_id": created["id"], "date": "2024-01-15", "amount": 296.60,
    })
    row = Mcp(account).call("list_loans")["loans"][0]
    assert row["paid_early"] == 296.60
    assert row["balance"] == pytest.approx(PRINCIPAL - 296.60)


def test_a_loan_drawn_in_a_later_year_is_not_owed_yet(account):
    account.post("/api/loans?generate_payoff_sale=false",
                 json=body(loan_number="F", loan_year=date.today().year + 2,
                           due_date=f"{date.today().year + 5}-12-31"))
    row = Mcp(account).call("list_loans")["loans"][0]
    assert row["status"] == "not_yet_drawn"
    assert row["balance"] == 0.0


def test_a_loan_a_sale_has_paid_off_is_settled(account):
    created = account.post("/api/loans?generate_payoff_sale=false",
                           json=body(loan_number="A")).json()
    response = account.post("/api/sales", json={
        "date": "2024-06-01", "shares": 2000, "price_per_share": 80.0,
        "loan_id": created["id"],
    })
    assert response.status_code == 201, response.text
    row = Mcp(account).call("list_loans")["loans"][0]
    assert row["status"] == "settled"
    assert row["balance"] == 0.0


# ── what the model is told ──────────────────────────────────────────────────

def test_the_note_warns_against_totalling_amount(account):
    chain(account, 2)
    note = Mcp(account).call("list_loans")["note"]
    assert "never total `amount`" in note
    assert "total_loan_principal" in note, "the two totals must be told apart"


def test_the_two_totals_are_reconcilable(account):
    """They differ only by early payments, and the note says so. A model seeing
    a discrepancy it cannot explain will pick one and be wrong half the time."""
    created = account.post("/api/loans?generate_payoff_sale=false",
                           json=body(loan_number="A")).json()
    account.post("/api/loan-payments", json={
        "loan_id": created["id"], "date": "2024-01-15", "amount": 296.60,
    })
    mcp = Mcp(account)
    gross = mcp.call("get_dashboard")["total_loan_principal"]
    net = mcp.call("list_loans")["total_outstanding"]
    assert gross - net == pytest.approx(296.60)


def test_the_rate_table_says_where_it_stops(client):
    """A loan year past the end of the table is unlisted, not wrong. Without
    saying so, a reader treats the silence as a contradiction and "corrects" a
    rate that was right."""
    from app.content_service import load_content
    from app.epic_import import prompt as brief
    from app.epic_import.skeleton import build_skeleton
    from database import SessionLocal

    register_user(client)
    db = SessionLocal()
    try:
        schedule, _ = build_skeleton(load_content(db))
    finally:
        db.close()
    table = brief._rate_table(schedule)
    assert table != "(none on record)", "test app startup must seed the company loan rates"
    assert "Covers " in table
    assert "no rate on record" in table


def test_payment_correction_on_replacement_loan_across_maturity(account):
    """Only the replacement accrues, and reaching maturity is not a payoff."""
    def draw(number, year, rate, previous=None):
        loan = body(loan_number=number, loan_year=year, amount=10000,
                    interest_rate=rate, disbursed_on=f"{year}-01-01",
                    due_date=f"{year}-06-30", refinances_loan_id=previous)
        response = account.post("/api/loans?generate_payoff_sale=false", json=loan)
        assert response.status_code == 201, response.text
        return response.json()["id"]

    old = draw("original", 2024, 0)
    new = draw("replacement", 2025, 0.0365, old)
    mcp = Mcp(account)
    path = "/api/loan-payments"

    def verify(paid):
        listed = mcp.call("list_loans")
        loans = by_id(listed)
        prior, current = loans[old], loans[new]
        assert prior["status"] == "refinanced"
        assert prior["superseded_by_loan_id"] == new
        assert prior["balance"] == prior["paid_early"] == 0
        assert current["status"] == "outstanding"
        assert current["paid_early"] == paid
        assert current["balance"] == listed["total_outstanding"] == 10000 - paid
        assert account.get(path, params={"loan_id": old}).json() == []
        rows = account.get(path, params={"loan_id": new}).json()
        assert [row["amount"] for row in rows] == ([paid] if paid else [])

        # Principal falls immediately. The lower daily accrual starts the next day.
        for day, days_after in [("2025-06-19", -1), ("2025-06-20", 0),
                                ("2025-06-21", 1), ("2025-06-30", 10), ("2025-07-10", 20)]:
            dash = account.get(f"/api/dashboard?as_of={day}&include_charts=false").json()
            balance = 10000 if days_after < 0 else 10000 - paid
            interest = 170 + days_after - max(0, days_after - 1) * paid / 10000
            assert dash["outstanding_loan_balance"] == balance
            assert dash["accrued_unbooked_interest"] == pytest.approx(interest)
            assert dash["net_equity"] == pytest.approx(dash["total_stock_value"] - balance - interest)

    verify(0)
    created = account.post(path, json={"loan_id": new, "date": "2025-06-20", "amount": 2000})
    assert created.status_code == 201
    payment = created.json()
    url = f"{path}/{payment['id']}"
    verify(2000)
    edit = {"amount": 5000, "version": payment["version"]}
    assert account.put(url, json={**edit, "amount": -1}).status_code == 422
    verify(2000)
    assert account.put(url, json=edit).status_code == 200
    assert account.put(url, json={**edit, "amount": 3000}).status_code == 409
    verify(5000)
    assert account.delete(url).status_code == 204
    verify(0)
