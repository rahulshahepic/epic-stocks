import pytest

from tests.conftest import register_user


def setup_loan(client, due):
    register_user(client)
    grant = {"year": 2022, "type": "Purchase", "shares": 1000, "price": 10,
             "exercise_date": "2022-01-01", "vest_start": "2022-06-01", "periods": 1, "dp_shares": 0}
    assert client.post("/api/grants", json=grant).is_success
    assert client.post("/api/prices", json={"effective_date": "2022-01-01", "price": 10}).is_success
    loan = {"grant_year": 2022, "grant_type": "Purchase", "loan_type": "Purchase", "loan_year": 2023,
            "amount": 3650, "interest_rate": 0.10, "disbursed_on": "2023-01-01", "due_date": due}
    r = client.post("/api/loans?generate_payoff_sale=false", json=loan)
    assert r.is_success, r.text
    return r.json()["id"]


@pytest.mark.parametrize("due", ["2023-03-01", "2023-04-11", "2023-05-01"])
def test_payoff_consumes_interest_once(client, due):
    from tests.test_mcp_tools import Mcp

    loan = setup_loan(client, due)
    path = f"/api/loans/{loan}"
    # 100 days at $1/day. Price equals cost basis, so there is no tax.
    query = "?payoff_date=2023-04-11"
    preview = client.get(path + "/payoff-sale-suggestion" + query).json()
    assert (preview["projected_extra"], preview["cash_due"], preview["shares"]) == (100, 3750, 375)
    assert client.post(path + "/execute-payoff?payoff_date=2999-01-01").status_code == 422
    assert client.get("/api/sales").json() == []
    unpaid = client.get("/api/dashboard?as_of=2023-04-11").json()
    assert (unpaid["outstanding_loan_balance"], unpaid["accrued_unbooked_interest"]) == (3650, 100)
    sale = client.post(path + "/execute-payoff" + query).json()
    assert (sale["shares"], sale["loan_id"], sale["date"]) == (375, loan, "2023-04-11")
    assert client.post(path + "/execute-payoff" + query).json() == sale
    assert client.get("/api/sales").json() == [sale]
    events = client.get("/api/events").json()
    assert [e["cash_due"] for e in events if e.get("loan_db_id") == loan] == [3750]
    assert [e["cum_shares"] for e in events if e.get("sale_id") == sale["id"]] == [625]
    before = client.get("/api/dashboard?as_of=2023-04-10").json()
    assert (before["accrued_unbooked_interest"], before["net_equity"]) == (99, 6251)
    for day in ("2023-04-11", "2023-04-12"):
        web = client.get("/api/dashboard?as_of=" + day).json()
        assert (web["accrued_unbooked_interest"], web["net_equity"], web["cash_received"]) == (0, 6250, 0)
        cash = web["breakdowns"]["cash"]
        assert cash["sales"][0]["loanPayoff"] == cash["totals"]["loanPayoff"] == 3750
        assert cash["sales"][0]["net"] == cash["totals"]["net"] == 0
    exit_view = client.get("/api/preview-exit?date=2023-04-11").json()
    assert exit_view["prior_sales"][0]["loan_payoff"] == 3750
    assert (exit_view["prior_sales_net"], exit_view["outstanding_accrued_interest"]) == (0, 0)
    assert exit_view["net_cash"] == 6250
    assert Mcp(client).call("get_dashboard")["cash_received"] == 0


def test_payment_does_not_clear_other_debt_in_same_grant(client):
    loan = setup_loan(client, "2025-06-01")
    other = client.post("/api/loans?generate_payoff_sale=false", json={
        "grant_year": 2022, "grant_type": "Purchase", "loan_type": "Tax", "loan_year": 2023,
        "amount": 1825, "interest_rate": 0.10, "disbursed_on": "2023-01-01", "due_date": "2025-07-01"})
    assert other.is_success
    assert client.post(f"/api/loans/{loan}/execute-payoff?payoff_date=2023-04-11").is_success
    web = client.get("/api/dashboard?as_of=2023-04-11").json()
    assert (web["outstanding_loan_balance"], web["accrued_unbooked_interest"]) == (1825, 50)
    assert (web["cash_received"], web["net_equity"]) == (0, 4375)


def test_capitalized_interest_clears_with_purchase(client):
    loan = setup_loan(client, "2025-06-01")
    path = f"/api/loans/{loan}"
    query = "?payoff_date=2024-02-05"
    # $365 capitalized at year end, $35 accrued, plus $3.50 interest on interest.
    assert client.get(path + "/payoff-sale-suggestion" + query).json()["cash_due"] == 4053.50
    assert client.post(path + "/execute-payoff" + query).is_success
    web = client.get("/api/dashboard?as_of=2024-02-05").json()
    assert (web["accrued_unbooked_interest"], web["cash_received"], web["net_equity"]) == (0, 6.50, 5940)


def test_correcting_maturity_resizes_one_future_sale(client):
    loan = setup_loan(client, "2040-01-01")
    regen = "/api/loans/regenerate-all-payoff-sales"
    assert client.post(regen).json()["created"] == 1
    original, = client.get("/api/sales").json()
    path = f"/api/loans/{loan}"
    for invalid in ({"amount": -1}, {"interest_rate": 2}, {"due_date": "2040-02-31"}):
        assert client.put(path + "?regenerate_payoff_sale=true", json=invalid).status_code == 422
        assert client.get("/api/sales").json() == [original]
    change = {"due_date": "2040-01-31", "interest_rate": 0.05, "amount": 2000}
    assert client.put(path + "?regenerate_payoff_sale=true", json=change).is_success
    revised, = client.get("/api/sales").json()
    assert revised["id"] == original["id"] and revised["date"] == change["due_date"]
    assert revised["shares"] < original["shares"]
    assert client.post(regen).json()["created"] == 0
    repeated, = client.get("/api/sales").json()
    assert (repeated["id"], repeated["shares"]) == (original["id"], revised["shares"])
