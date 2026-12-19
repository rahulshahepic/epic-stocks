"""The read tools an AI assistant actually calls.

Two things these guard. First, the tools and the web app must agree: a tool is
a thin call through to the same service function the HTTP endpoint uses, and
the tests assert the two answers match rather than re-deriving the expected
figures here. Second, every argument arrives from a language model, so the
whole surface has to turn nonsense into a readable tool error — never a 500,
which would write an error_logs row and push real tracebacks out of the
500-row window the nightly job keeps.
"""
from datetime import date
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.mcp.tools import REGISTRY
from scaffold.oauth.scopes import ADMIN_SCOPES
from tests.conftest import register_user
from tests.test_oauth_server import connect

# A draft in the shape get_import_guide describes, for the staging tool.
IMPORT_PAYLOAD = {
    "grants": [{
        "year": 2021, "type": "Purchase", "shares": 1000, "price": 2.83,
        "dp_shares": 0, "election_83b": False, "loans": [],
    }],
    "prices": [{"effective_date": "2021-01-01", "price": 2.83}],
}

GRANT = {
    "year": 2020, "type": "Purchase", "shares": 10000, "price": 1.5,
    "vest_start": "2021-03-01", "periods": 5, "exercise_date": "2020-12-31",
}
BONUS = {
    "year": 2021, "type": "Bonus", "shares": 4000, "price": 0,
    "vest_start": "2022-03-01", "periods": 4, "exercise_date": "2021-12-31",
}
PRICES = [
    {"effective_date": "2020-06-01", "price": 1.5},
    {"effective_date": "2021-06-01", "price": 2.0},
    {"effective_date": "2022-06-01", "price": 3.0},
    {"effective_date": "2023-06-01", "price": 4.0},
]
LOAN = {
    "grant_year": 2020, "grant_type": "Purchase", "loan_type": "Purchase",
    "loan_year": 2020, "amount": 15000.0, "interest_rate": 0.03,
    "due_date": "2028-12-31",
}


FINANCIAL_NOTICE = "Epic Stocks provides recordkeeping and scenario estimates for information only. Its output is not professional financial, investment, legal, or tax advice."


def seed(client) -> dict:
    """A small but complete account: two grants, four prices, a loan, a sale."""
    ids = {}
    ids["grant"] = client.post("/api/grants", json=GRANT).json()["id"]
    client.post("/api/grants", json=BONUS)
    for price in PRICES:
        client.post("/api/prices", json=price)
    ids["loan"] = client.post("/api/loans", json=LOAN).json()["id"]
    ids["sale"] = client.post("/api/sales", json={
        "date": "2023-07-01", "shares": 500, "price_per_share": 4.0,
    }).json()["id"]
    return ids


class Mcp:
    """A connected assistant, talking JSON-RPC."""

    def __init__(self, client, scope="equity:read comp:read comp:write import:propose equity:write"):
        self.client = client
        self.tokens = connect(client, scope=scope)
        self._id = 0

    @property
    def auth(self):
        return {"Authorization": f"Bearer {self.tokens['access_token']}"}

    def rpc(self, method, params=None):
        self._id += 1
        resp = self.client.post("/mcp", headers=self.auth, json={
            "jsonrpc": "2.0", "id": self._id, "method": method,
            "params": params or {},
        })
        assert resp.status_code == 200, resp.text
        return resp.json()

    def list_tools(self):
        return self.rpc("tools/list")["result"]["tools"]

    def raw_call(self, name, **arguments):
        return self.rpc("tools/call", {"name": name, "arguments": arguments})["result"]

    def call(self, name, **arguments):
        """A successful call's payload, decoded."""
        result = self.raw_call(name, **arguments)
        assert not result.get("isError"), result["content"][0]["text"]
        return json.loads(result["content"][0]["text"])

    def error(self, name, **arguments):
        """The message from a call that was supposed to fail."""
        result = self.raw_call(name, **arguments)
        assert result.get("isError"), f"{name} was expected to fail: {result}"
        return result["content"][0]["text"]

    def confirm_write(self, name, **arguments):
        preview = self.call(name, **arguments)
        assert preview["applied"] is False
        result = self.call(name, **arguments, confirm=preview["confirm"])
        assert result["applied"] is True
        return result

    def save(self, kind, values, id=None):
        """Preview one change, then apply it with the preview's token."""
        change = {"kind": kind, "action": "update" if id else "create", "values": dict(values)}
        if id:
            change["id"], change["version"] = id, change["values"].pop("version")
        preview = self.call("apply_changes", changes=[change])
        assert preview["applied"] is False
        done = self.call("apply_changes", changes=[change], confirm=preview["confirm"])
        row = done["changes"][0]
        model = {"grant": "grants", "loan": "loans", "price": "prices", "sale": "sales"}[kind]
        listed = self.call(f"list_{model}", **({"include_projections": True} if kind == "price" else {}))
        rows = listed[model] + listed.get("projected_prices", [])
        match = next(r for r in rows if r["id"] == row["id"])
        return {"id": row["id"], "version": match["version"]}

    def save_error(self, kind, values, id=None, version=None):
        change = {"kind": kind, "action": "update" if id else "create", "values": values}
        if id:
            change["id"], change["version"] = id, version if version is not None else values.get("version")
            change["values"] = {k: v for k, v in values.items() if k != "version"}
        return self.error("apply_changes", changes=[change])

    def remove(self, kind, id, version):
        change = {"kind": kind, "action": "delete", "id": id, "version": version}
        preview = self.call("apply_changes", changes=[change])
        return self.call("apply_changes", changes=[change], confirm=preview["confirm"])


@pytest.fixture()
def mcp(client):
    register_user(client)
    seed(client)
    return Mcp(client)


# ── the catalogue ───────────────────────────────────────────────────────────

# The tools that leave something behind. Everything else must claim, and be,
# read-only — a client decides how loudly to confirm from these annotations.
WRITING_TOOLS = {
    "add_compensation", "remove_compensation", "set_retirement_accounts",
    "update_retirement_params",
    "apply_changes",
    "set_investment_interest_method",
    "update_compensation",
}

# The salary/bonus append is additive. Other writers can delete entries or
# overwrite existing values, including the saved interest-method setting.
DESTRUCTIVE_TOOLS = WRITING_TOOLS - {"add_compensation"}


def test_every_tool_is_listed_and_annotated_honestly(mcp):
    listed = {t["name"]: t for t in mcp.list_tools()}
    assert set(listed) == {name for name, tool in REGISTRY.items() if tool.scope not in ADMIN_SCOPES and not tool.staging_only}
    assert listed, "no tools registered"
    for name, tool in listed.items():
        assert len(name) <= 64
        assert tool["title"].strip(), name
        assert tool["description"].strip(), name
        expected_read_only = name not in WRITING_TOOLS
        assert tool["annotations"]["readOnlyHint"] is expected_read_only, (
            f"{name} claims readOnlyHint={tool['annotations']['readOnlyHint']}"
        )
        assert tool["annotations"]["destructiveHint"] is (name in DESTRUCTIVE_TOOLS), name
        assert tool["annotations"]["openWorldHint"] is False, name
        assert isinstance(tool["annotations"]["idempotentHint"], bool), name


def test_the_writing_tools_are_only_the_ones_we_meant_to_add(mcp):
    """A read-only connector is most of the promise on the consent screen; a new
    tool that writes must be a deliberate change, not a slip."""
    writing = {t["name"] for t in mcp.list_tools()
               if not t["annotations"]["readOnlyHint"]}
    assert writing == WRITING_TOOLS


def test_no_tool_writes_equity(mcp):
    """Grants, prices, loans and sales feed core.py, and a wrong one there
    restates the whole timeline. Entering equity goes through apply_changes
    under equity:write, so nothing under equity:read may write."""
    for tool in mcp.list_tools():
        if tool["name"] in WRITING_TOOLS:
            assert REGISTRY[tool["name"]].scope != "equity:read", tool["name"]


def test_every_input_schema_is_well_formed(mcp):
    """A required field that is not in properties makes a client reject the tool."""
    for tool in mcp.list_tools():
        schema = tool["inputSchema"]
        assert schema["type"] == "object", tool["name"]
        properties = schema.get("properties", {})
        for field in schema.get("required", []):
            assert field in properties, f"{tool['name']} requires undeclared '{field}'"


def test_tools_list_is_narrowed_to_the_granted_scopes(client):
    register_user(client)
    seed(client)
    equity_only = Mcp(client, scope="equity:read")
    names = {t["name"] for t in equity_only.list_tools()}
    assert "get_dashboard" in names
    assert "get_compensation" not in names, "listed a tool this connection cannot call"


def test_calling_a_tool_outside_the_granted_scope_fails_readably(client):
    register_user(client)
    seed(client)
    equity_only = Mcp(client, scope="equity:read")
    message = equity_only.error("get_compensation")
    assert "comp:read" in message


# ── equity reads agree with the app ─────────────────────────────────────────

def test_get_dashboard_matches_the_app(mcp, client, db_session):
    """The same service function, bounded the way the app bounds it.

    The app never shows the raw endpoint: it picks the last event on or before
    the date in its picker. The tool asks for the same thing explicitly.
    """
    from datetime import date

    from app.routers.events import _get_dashboard_data
    from scaffold.models import User
    from tests.conftest import user_key

    user = db_session.query(User).one()
    with user_key(user):
        expected = _get_dashboard_data(user, db_session, as_of=date.today())
    assert mcp.call("get_dashboard") == expected


def test_dashboard_values_held_and_purchased_unvested_shares(mcp, client, db_session):
    """The position agrees with the app's remaining lots and counts purchases
    before vesting, while a future grant and a past sale cannot inflate it."""
    from datetime import date

    year = date.today().year
    bought = client.post("/api/grants", json={
        "year": year - 1, "type": "Purchase", "shares": 800, "price": 2.0,
        "vest_start": f"{year}-01-01", "periods": 4,
        "exercise_date": f"{year - 1}-12-31",
    })
    assert bought.status_code == 201, bought.text
    future = client.post("/api/grants", json={
        "year": year, "type": "Purchase", "shares": 800, "price": 2.0,
        "vest_start": f"{year + 1}-01-01", "periods": 4,
        "exercise_date": f"{year + 1}-01-01",
    })
    assert future.status_code == 201, future.text
    price = client.post("/api/prices", json={
        "effective_date": f"{year}-01-01", "price": 5.0,
    })
    assert price.status_code == 201, price.text
    loan_id = client.get("/api/loans").json()[0]["id"]
    payment = client.post("/api/loan-payments", json={
        "loan_id": loan_id, "date": "2024-01-15", "amount": 1000.0,
    })
    assert payment.status_code == 201, payment.text

    dash = mcp.call("get_dashboard")
    holdings = client.get("/api/sales/holdings", params={
        "as_of": date.today().isoformat(),
    }).json()
    held = sum(h["vested_shares"] for h in holdings)
    assert dash["held_vested_shares"] == held

    from app.routers.events import _compute_unvested_cost, _user_source_data
    from scaffold.models import User
    from tests.conftest import user_key
    user = db_session.query(User).one()
    with user_key(user):
        grants, *_ = _user_source_data(user, db_session)
    purchased = [g for g in grants if g["exercise_date"].date() <= date.today()]
    unvested_value = round(_compute_unvested_cost(purchased, date.today()), 2)

    assert dash["purchased_unvested_stock_value"] == unvested_value
    assert dash["vested_stock_value"] == held * dash["stock_valuation_price"]
    assert dash["total_stock_value"] == dash["vested_stock_value"] + unvested_value
    assert dash["outstanding_loan_balance"] == mcp.call("list_loans")["total_outstanding"]
    assert dash["accrued_unbooked_interest"] > 0
    assert dash["net_equity"] == (
        dash["total_stock_value"] - dash["outstanding_loan_balance"]
        - dash["accrued_unbooked_interest"]
    )

    plain = client.get("/api/dashboard").json()
    for field in ("total_stock_value", "outstanding_loan_balance",
                  "accrued_unbooked_interest", "net_equity"):
        assert field in plain


def test_net_equity_does_not_charge_interest_on_a_repaid_loan(mcp, client):
    """A loan paid off in full stops accruing from the next year on."""
    loan = client.get("/api/loans").json()[0]
    paid = client.post("/api/loan-payments", json={
        "loan_id": loan["id"], "date": "2022-06-01", "amount": loan["amount"],
    })
    assert paid.status_code == 201, paid.text
    dash = mcp.call("get_dashboard")
    assert dash["outstanding_loan_balance"] == 0
    # Bought 2020-12-31: the one-day stub rolls into the 2021 Interest loan
    # (31 December 2021), which stays owed after the principal is repaid and
    # compounds at the latest rate on record (here the loan's own, 3%). The
    # payment covered 2022's accrual; the principal accrues nothing after it.
    rate = loan["interest_rate"]
    owed = loan["amount"] * rate * 366 / 365
    today = date.today()
    for year in range(2022, today.year):
        owed += owed * rate * (date(year + 1, 1, 1) - date(year, 1, 1)).days / 365
    owed += owed * rate * (today - date(today.year, 1, 1)).days / 365
    assert abs(dash["accrued_unbooked_interest"] - owed) < 0.05
    assert dash["net_equity"] == round(
        dash["total_stock_value"] - dash["accrued_unbooked_interest"], 2)


def test_dashboard_does_not_invent_a_valuation_without_a_price(client):
    register_user(client)
    created = client.post("/api/grants", json=GRANT)
    assert created.status_code == 201, created.text
    dash = Mcp(client).call("get_dashboard")
    assert dash["vested_stock_value"] is None
    assert dash["total_stock_value"] is None
    assert dash["net_equity"] is None


def test_list_events_matches_the_app(mcp, client):
    from_api = client.get("/api/events").json()
    from_tool = mcp.call("list_events")
    # Identical but for connector metadata describing valuation provenance.
    stripped = [{k: v for k, v in e.items() if k not in {"valuation_is_projected"}}
                for e in from_tool["events"]]
    assert stripped == from_api
    assert from_tool["matched"] == len(from_api)
    assert from_tool["truncated"] is False


def test_list_events_filters_by_date_range(mcp):
    windowed = mcp.call("list_events", from_date="2022-01-01", to_date="2022-12-31")
    assert windowed["events"], "expected some 2022 events in the seeded account"
    assert all("2022-01-01" <= e["date"] <= "2022-12-31" for e in windowed["events"])
    assert windowed["matched"] < mcp.call("list_events")["matched"]


def test_list_events_filters_by_type_case_insensitively(mcp):
    vesting = mcp.call("list_events", event_types=["vEsTiNg"])
    assert vesting["events"]
    assert {e["event_type"] for e in vesting["events"]} == {"Vesting"}


def test_list_events_says_when_it_truncated(mcp):
    """A model that totals a silently truncated list reports a wrong number."""
    capped = mcp.call("list_events", limit=2)
    assert capped["returned"] == 2
    assert capped["truncated"] is True
    assert capped["matched"] > 2


def test_list_events_rejects_a_backwards_range(mcp):
    assert "after" in mcp.error("list_events", from_date="2025-01-01", to_date="2024-01-01")


def test_list_grants_matches_the_app(mcp, client):
    from_tool = mcp.call("list_grants")["grants"]
    from_api = client.get("/api/grants").json()
    assert len(from_tool) == len(from_api) == 2
    assert {g["year"] for g in from_tool} == {2020, 2021}
    assert all("user_id" not in g for g in from_tool)


def test_list_prices_matches_the_app(mcp, client):
    from_tool = mcp.call("list_prices")["prices"]
    assert [p["price"] for p in from_tool] == [1.5, 2.0, 3.0, 4.0]
    assert len(from_tool) == len(client.get("/api/prices").json())


def test_list_sales_matches_the_app(mcp, client):
    """Two sales, not one: creating a loan generates its payoff sale as well."""
    from_tool = mcp.call("list_sales")["sales"]
    from_api = client.get("/api/sales").json()
    assert {s["id"] for s in from_tool} == {s["id"] for s in from_api}
    assert 500 in {s["shares"] for s in from_tool}


def test_list_loans_reports_the_outstanding_balance(mcp, client):
    loan_id = client.get("/api/loans").json()[0]["id"]
    before = mcp.call("list_loans")["loans"][0]
    assert before["balance"] == 15000.0
    assert before["paid_early"] == 0.0

    client.post("/api/loan-payments", json={
        "loan_id": loan_id, "date": "2024-01-15", "amount": 5000.0,
    })
    after = mcp.call("list_loans")["loans"][0]
    assert after["paid_early"] == 5000.0
    assert after["balance"] == 10000.0


# ── the calculators ─────────────────────────────────────────────────────────

def test_estimate_sale_by_share_count_matches_the_app(mcp, client):
    from_tool = mcp.call("estimate_sale", price_per_share=4.0, shares=100,
                         sale_date="2024-01-01")
    from_api = client.get("/api/sales/estimate", params={
        "price_per_share": 4.0, "shares": 100, "sale_date": "2024-01-01",
    }).json()
    assert from_tool == from_api
    assert from_tool["gross_proceeds"] == 400.0


def test_estimate_sale_can_work_back_from_target_cash(mcp):
    result = mcp.call("estimate_sale", price_per_share=4.0, target_net_cash=1000.0,
                      sale_date="2024-01-01")
    assert result["shares_needed"] > 250, "gross-up must cover the tax"
    assert result["net_proceeds"] >= 1000.0


def test_estimate_sale_applies_niit_threshold_context(mcp):
    below = mcp.call(
        "estimate_sale", price_per_share=4.0, shares=100, sale_date="2024-01-01",
        niit_filing_status="single", niit_pre_sale_magi=190000.0,
    )
    above = mcp.call(
        "estimate_sale", price_per_share=4.0, shares=100, sale_date="2024-01-01",
        niit_filing_status="single", niit_pre_sale_magi=210000.0,
    )
    assert below["niit_assumption"] == "threshold"
    assert below["niit_tax"] == 0.0
    assert above["niit_tax"] > 0
    assert above["niit_threshold"] == 200000.0


def test_estimate_sale_validates_niit_context(mcp):
    assert "niit_filing_status" in mcp.error(
        "estimate_sale", price_per_share=4.0, shares=10,
        niit_filing_status="joint-ish",
    )
    assert "between zero" in mcp.error(
        "estimate_sale", price_per_share=4.0, shares=10,
        niit_pre_sale_magi=-1,
    )
    assert "niit_filing_status" in mcp.error(
        "estimate_sale", price_per_share=4.0, shares=10,
        niit_filing_status={"single": True},
    )


def test_estimate_sale_needs_exactly_one_of_shares_or_target(mcp):
    assert "either" in mcp.error("estimate_sale", price_per_share=4.0)
    assert "not both" in mcp.error("estimate_sale", price_per_share=4.0,
                                   shares=100, target_net_cash=500.0)


def test_estimate_sale_rejects_a_nonsense_price(mcp):
    assert "greater than zero" in mcp.error("estimate_sale", price_per_share=0, shares=10)
    assert "required" in mcp.error("estimate_sale", shares=10)
    assert "not a number" in mcp.error("estimate_sale", price_per_share="four", shares=10)


def test_estimate_sale_reports_an_unknown_loan_as_a_tool_error(mcp):
    message = mcp.error("estimate_sale", price_per_share=4.0, shares=10, loan_id=999999)
    assert "not found for this account" in message


def test_get_tax_breakdown_agrees_with_the_app_and_adds_the_lot_allocation(mcp, client):
    """Every figure the HTTP endpoint reports, plus the lots behind them.

    The endpoint declares a response_model that drops `lots_consumed`; the tool
    calls the same function and keeps it, because which lots a sale eats is the
    part a model needs to explain the tax rather than just restate it. Same
    account's own data either way.
    """
    sale_id = client.get("/api/sales").json()[0]["id"]
    from_tool = mcp.call("get_tax_breakdown", sale_id=sale_id)
    from_api = client.get(f"/api/sales/{sale_id}/tax").json()

    assert {k: from_tool[k] for k in from_api} == from_api
    assert from_tool["lots_consumed"], "the lot allocation is the point of the extra field"


def test_get_tax_breakdown_on_a_stale_id_is_a_tool_error(mcp):
    """The model citing an id that no longer exists is not a server fault."""
    assert "No sale with id 999999" in mcp.error("get_tax_breakdown", sale_id=999999)


# ── explain ─────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("topic", ["vesting", "grant_types", "taxes", "lots",
                                   "prices", "data_model"])
def test_explain_answers_every_advertised_topic(mcp, topic):
    result = mcp.call("explain", topic=topic)
    assert result["topic"] == topic
    assert len(result["explanation"]) > 80


def test_explain_taxes_distinguishes_calendar_default_from_custom_days(mcp):
    explanation = mcp.call("explain", topic="taxes")["explanation"]
    assert "held more than one calendar year" in explanation
    assert "sold after the acquisition anniversary" in explanation
    assert "at least the configured number of days for a custom setting" in explanation


def test_explain_advertises_exactly_the_topics_it_serves(mcp):
    tool = next(t for t in mcp.list_tools() if t["name"] == "explain")
    for topic in tool["inputSchema"]["properties"]["topic"]["enum"]:
        assert mcp.call("explain", topic=topic)["topic"] == topic


def test_explain_rejects_an_invented_topic(mcp):
    assert "Unknown topic" in mcp.error("explain", topic="the meaning of life")


# ── compensation ────────────────────────────────────────────────────────────

def test_get_compensation_matches_the_app(mcp, client):
    entries = [{"year": 2024, "salary": 120000}]
    client.put("/api/retirement/comp-entries", json={"entries": entries})
    assert mcp.call("get_compensation")["entries"] == entries


def test_get_retirement_params_matches_the_app(mcp, client):
    params = {"retire_age": 60, "spend": 80000}
    client.put("/api/retirement/params", json={"params": params})
    assert mcp.call("get_retirement_params")["params"] == params


def test_compensation_is_empty_rather_than_missing_when_unset(mcp):
    assert mcp.call("get_compensation")["entries"] == []
    assert mcp.call("get_retirement_params")["params"] == {}


# ── the account seam ────────────────────────────────────────────────────────

def test_account_defaults_to_the_connected_user(mcp):
    assert mcp.call("get_dashboard", account="me") == mcp.call("get_dashboard")


def test_asking_for_another_account_is_a_readable_refusal(mcp):
    """Own data only today. The message has to say so, because the model will
    otherwise keep trying different spellings."""
    message = mcp.error("list_grants", account="rahul@example.com")
    assert "only read your own data" in message
    assert "'me'" in message


def test_a_connector_cannot_reach_another_users_data(client, make_client):
    register_user(client, "owner@example.com")
    seed(client)
    owner_view = Mcp(client)

    with make_client("other@example.com") as other:
        other.post("/api/grants", json={**GRANT, "shares": 777})
        other_view = Mcp(other)

    assert {g["shares"] for g in owner_view.call("list_grants")["grants"]} == {10000, 4000}
    assert [g["shares"] for g in other_view.call("list_grants")["grants"]] == [777]


# ── nothing becomes a 500 ───────────────────────────────────────────────────

@pytest.mark.parametrize("name", sorted(name for name, tool in REGISTRY.items() if tool.scope not in ADMIN_SCOPES and not tool.staging_only))
def test_every_tool_survives_garbage_arguments(mcp, name):
    """Whatever a confused model sends, the answer is a tool result, not a crash."""
    for arguments in (
        {},
        {"account": 12345},
        {"sale_id": "not a number", "topic": [], "limit": "lots",
         "from_date": "yesterday", "price_per_share": {}, "event_types": "Vesting"},
        {"unexpected": "field"},
    ):
        result = mcp.raw_call(name, **arguments)
        assert "content" in result, f"{name} {arguments} -> {result}"
        assert isinstance(result["content"][0]["text"], str)


@pytest.mark.parametrize("name", sorted(name for name, tool in REGISTRY.items() if tool.scope not in ADMIN_SCOPES and not tool.staging_only))
def test_every_successful_tool_result_is_parseable_json(mcp, name, monkeypatch):
    """The payload is a JSON text block, so it has to actually parse."""
    required = {
        "estimate_sale": {"price_per_share": 4.0, "shares": 10},
        "get_tax_breakdown": {"sale_id": None},
        "explain": {"topic": "vesting"},
        "add_compensation": {
            "entries": [{"type": "salary", "effective_date": "2024-01-01",
                         "amount": 180000}],
        },
        "remove_compensation": {"ids": ["nothing-with-this-id"]},
        "set_retirement_accounts": {"roth": 0.25},
        "set_investment_interest_method": {"method": "cash"},
        "update_retirement_params": {"changes": {"defaultSpend": 180}},
        "plan_life_events": {"events": [{"id": "trip", "title": "Vacation", "kind": "travel",
                                         "date": "2033-06-01", "amountM": 0.02}],
                             "recalculate_exit": False},
        "compare_retirement_scenarios": {"scenarios": [
            {"name": "First", "recalculate_exit": False},
            {"name": "Second", "recalculate_exit": False},
        ]},
    }
    arguments = dict(required.get(name, {}))
    if name in {"run_retirement_simulation", "compare_retirement_scenarios",
                "show_retirement", "refresh_retirement_view", "plan_life_events"}:
        # Check tool serialization independently of the compiled runner.
        from app.mcp import retirement_tools
        result = {
            "retirementDate": "2032-01-02", "exitSource": "saved_exit",
            "assumptions": {"epicExit": 1.0, "defaultSpend": 180},
            "result": {"pctRuin": 0.02, "pctFundingShortfall": 0.02,
                       "medianFinalM": 10.0, "p10FinalM": 3.0}, "saved": False,
        }
        if name == "compare_retirement_scenarios":
            monkeypatch.setattr(retirement_tools, "run_comparison",
                                lambda owner, scenarios: [result for _ in scenarios])
        else:
            monkeypatch.setattr(retirement_tools, "run", lambda owner, **kw: result)
    if name == "get_tax_breakdown":
        arguments["sale_id"] = mcp.call("list_sales")["sales"][0]["id"]
    if name == "apply_changes":
        arguments = {"changes": [{"kind": "price", "action": "create",
                                  "values": {"effective_date": "2025-01-01", "price": 5.0}}]}
    if name == "update_compensation":
        saved = mcp.call("add_compensation", **required["add_compensation"])
        arguments = {"id": saved["added"][0]["id"], "changes": {"amount": 190000}}
    if name in {"calculate_compensation", "show_compensation", "refresh_compensation"}:
        from subprocess import CompletedProcess
        from app.mcp import compensation_calculator

        monkeypatch.setattr(compensation_calculator.subprocess, "run",
                            lambda command, **kw: CompletedProcess(command, 0, "[]"))
    payload = mcp.call(name, **arguments)
    assert isinstance(payload, (dict, list))


def test_empty_dashboard_guides_import_without_zero_valuation(client):
    register_user(client)
    data = Mcp(client).call("get_dashboard")
    assert data["account_empty"] is True
    assert data["current_price"] is None
    assert data["next_step"]["tool"] == "get_import_guide"
    assert "apply_changes" in data["next_step"]["message"]
    client.post("/api/grants", json=GRANT)
    assert Mcp(client).call("get_dashboard")["account_empty"] is False


def test_financial_advice_notice_is_advertised_and_in_results(client):
    register_user(client)
    seed(client)
    mcp = Mcp(client)
    assert FINANCIAL_NOTICE in mcp.rpc("initialize")["result"]["instructions"]
    financial_tools = {
        "get_dashboard", "list_events", "list_grants", "list_loans", "list_prices",
        "list_sales", "list_interest_checkpoints", "get_compensation",
        "get_retirement_params", "show_equity", "refresh_equity_view", "show_retirement",
        "refresh_retirement_view", "run_retirement_simulation", "compare_retirement_scenarios",
        "estimate_sale", "get_tax_breakdown", "explain", "plan_life_events", "apply_changes",
    }
    advertised = {tool["name"]: tool["description"] for tool in mcp.list_tools()}
    assert all(FINANCIAL_NOTICE in advertised[name] for name in financial_tools)
    assert FINANCIAL_NOTICE not in advertised["get_account_context"]

    calls = [
        ("get_dashboard", {}),
        ("explain", {"topic": "vesting"}),
        ("show_equity", {}),
        ("apply_changes", {"changes": [{
            "kind": "price", "action": "create",
            "values": {"effective_date": "2036-01-01", "price": 10},
        }]}),
    ]
    for name, args in calls:
        result = mcp.raw_call(name, **args)
        assert not result.get("isError"), result
        payload = json.loads(result["content"][0]["text"])
        assert result["content"][-1] == {"type": "text", "text": FINANCIAL_NOTICE}
        if name == "show_equity":
            assert result["structuredContent"] == payload

    for resource in mcp.rpc("resources/list")["result"]["resources"]:
        html = mcp.rpc("resources/read", {"uri": resource["uri"]})["result"]["contents"][0]["text"]
        assert FINANCIAL_NOTICE in html


def test_recorded_tax_and_method_reach_connector(mcp, client):
    sale = next(s for s in client.get("/api/sales").json() if s["loan_id"] is None)
    for actual in (0, 115):
        url = f"/api/sales/{sale['id']}"
        response = client.put(url, json={"actual_tax_paid": actual, "lot_selection_method": "fifo"})
        assert response.is_success
        row = next(s for s in mcp.call("list_sales")["sales"] if s["id"] == sale["id"])
        assert row["lot_selection_method"] == "fifo"
        assert row["actual_tax_paid"] == actual
        tax = mcp.call("get_tax_breakdown", sale_id=sale["id"])
        assert tax["actual_tax_paid"] == actual
        assert tax["estimated_tax"] == client.get(url + "/tax").json()["estimated_tax"]
        assert tax["net_proceeds"] == 2000 - actual
