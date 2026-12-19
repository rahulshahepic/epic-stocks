"""Retirement simulation MCP permissions, parity, bounds and MCP Apps card."""
import json

import pytest

from tests.conftest import register_user, user_key
from tests.test_mcp_tools import FINANCIAL_NOTICE, Mcp
from app.retirement_simulation import validate_changes, prepare
from app.mcp.retirement_tools import RETIREMENT_COMPARE_RESOURCE_URI, RETIREMENT_RESOURCE_URI


@pytest.fixture
def mcp(client):
    register_user(client)
    return Mcp(client)


def test_partial_update_preserves_other_saved_fields(mcp, client):
    assert client.put("/api/retirement/params", json={"params": {
        "retirementDate": "2032-01-02", "defaultSpend": 180,
        "epicExit": 7.0, "traditional": 0.6,
    }}).status_code == 200
    patch = {"defaultSpend": 205}
    preview = mcp.call("update_retirement_params", changes=patch)
    assert preview["applied"] is preview["saved"] is False
    assert preview["changes"] == patch
    assert client.get("/api/retirement/params").json()["params"]["defaultSpend"] == 180
    answer = mcp.call("update_retirement_params", changes=patch, confirm=preview["confirm"])
    assert answer["applied"] is answer["saved"] is True
    assert answer["updated"] == ["defaultSpend"]
    assert client.get("/api/retirement/params").json()["params"] == {
        "retirementDate": "2032-01-02", "defaultSpend": 205,
        "epicExit": 7.0, "traditional": 0.6,
    }

def test_retirement_confirmation_expires_after_web_save(mcp, client):
    changes = {"defaultSpend": 205}
    preview = mcp.call("update_retirement_params", changes=changes)
    intervening = {"retirementDate": "2034-01-01", "defaultSpend": 180}
    assert client.put("/api/retirement/params", json={"params": intervening}).status_code == 200
    assert "preview again" in mcp.error(
        "update_retirement_params", changes=changes, confirm=preview["confirm"])
    assert client.get("/api/retirement/params").json()["params"] == intervening
    fresh = mcp.call("update_retirement_params", changes=changes)
    assert fresh["applied"] is False
    assert client.get("/api/retirement/params").json()["params"] == intervening
    assert mcp.call("update_retirement_params", changes=changes, confirm=fresh["confirm"])["applied"]
    assert client.get("/api/retirement/params").json()["params"] == {
        **intervening, "defaultSpend": 205,
    }


@pytest.mark.parametrize(("tool", "arguments"), [
    ("update_retirement_params", {"changes": {"defaultSpend": 205}}),
    ("set_retirement_accounts", {"roth": 0.2}),
    ("apply_changes", {"changes": [{"kind": "price", "action": "create",
                                   "values": {"effective_date": "2041-01-01", "price": 1000}}]}),
])
def test_account_confirmation_has_a_time_limit(mcp, client, monkeypatch, tool, arguments):
    from app import changes

    issued = 1_800_000_000
    monkeypatch.setattr(changes, "time", lambda: issued)
    preview = mcp.call(tool, **arguments)
    monkeypatch.setattr(changes, "time", lambda: issued + changes.CONFIRMATION_TTL_SECONDS)
    assert "expired" in mcp.error(tool, confirm=preview["confirm"], **arguments)
    assert client.get("/api/prices").json() == []
    assert not client.get("/api/retirement/params").json()["params"]
    fresh = mcp.call(tool, **arguments)
    assert mcp.call(tool, confirm=fresh["confirm"], **arguments)["applied"] is True


def test_confirming_an_unchanged_retirement_value_is_still_single_use(mcp, client):
    changes = {"defaultSpend": 205}
    client.put("/api/retirement/params", json={"params": changes})
    preview = mcp.call("update_retirement_params", changes=changes)
    assert mcp.call("update_retirement_params", changes=changes, confirm=preview["confirm"])["applied"]
    assert "preview again" in mcp.error("update_retirement_params", changes=changes, confirm=preview["confirm"])


def test_retirement_token_is_bound_to_account_and_patch(client):
    register_user(client, "first@example.test")
    first = Mcp(client)
    proposed = {"defaultSpend": 205}
    token = first.call("update_retirement_params", changes=proposed)["confirm"]
    assert "preview again" in first.error("update_retirement_params", changes={"defaultSpend": 206}, confirm=token)
    register_user(client, "second@example.test")
    second = Mcp(client)
    assert "preview again" in second.error("update_retirement_params", changes=proposed, confirm=token)
    assert not client.get("/api/retirement/params").json()["params"]


def test_writer_cannot_read_existing_params_through_update(client):
    register_user(client)
    client.put("/api/retirement/params", json={"params": {"epicExit": 4.0, "defaultSpend": 173}})
    writer = Mcp(client, scope="comp:write")
    result = writer.call("update_retirement_params", changes={"defaultSpend": 180})
    assert result["changes"] == {"defaultSpend": 180}
    assert "epicExit" not in str(result)
    assert "173" not in str(result["changes"])
    assert "position_before" not in result
    assert "get_retirement_params" not in {t["name"] for t in writer.list_tools()}


def test_read_only_connection_cannot_save(client):
    register_user(client)
    reader = Mcp(client, scope="comp:read")
    assert "update_retirement_params" not in {t["name"] for t in reader.list_tools()}
    assert "comp:write" in reader.error("update_retirement_params", changes={"defaultSpend": 205})


@pytest.mark.parametrize("patch", [
    {"paths": 1_000_000}, {"seed": -1}, {"stockPct": 1.5},
    {"defaultSpend": "205"}, {"retirementDate": "2031-02-30"},
    {"spouseDOB": "garbage"}, {"scenario": "bullish"},
    {"glidePoints": [{"yearsAfter": 0, "stockPct": 0.9, "bondPct": 0.2}]},
    {"unexpected": 1}, {"traditional": 1000000},
    {"claimAge": 0}, {"spouseClaimAge": 71}, {"fra": 0}, {"spouseFra": 68},
])
def test_invalid_changes_rejected(patch):
    with pytest.raises(ValueError):
        validate_changes(patch)


def test_spouse_birthdate_and_retirement_date_are_valid():
    assert validate_changes({"spouseDOB": "1991-02-15", "retirementDate": "2032-01-02"})


def test_prepare_uses_social_security_birth_cohorts_and_repairs_legacy_ages_in_memory():
    from datetime import date
    from types import SimpleNamespace

    saved = {"epicExit": 1, "retirementDate": "2032-01-02", "includeSpouse": True,
             "spouseDOB": "1960-01-01", "claimAge": 0, "spouseClaimAge": 71}
    owner = SimpleNamespace(id=-1, retirement_params=saved, date_of_birth=date(1957, 6, 15))
    params, _, _ = prepare(owner)
    assert params["fra"] == 66.5
    assert params["spouseFra"] == pytest.approx(66 + 10 / 12)
    assert (params["claimAge"], params["spouseClaimAge"]) == (62, 70)
    assert saved["claimAge"] == 0


def test_combined_allocation_and_basis_rejected(mcp):
    assert "Stocks and bonds" in mcp.error(
        "update_retirement_params", changes={"stockPct": 0.9, "bondPct": 0.3})
    assert "basis" in mcp.error(
        "update_retirement_params", changes={"taxableAdditional": 0.1, "additionalBasis": 0.2})


def test_simulation_and_card_use_same_service(mcp, monkeypatch):
    from app.mcp import retirement_tools
    calls = []
    def fake_run(owner, **kwargs):
        calls.append(kwargs)
        return {
            "retirementDate": "2032-01-02", "exitSource": "saved_exit",
            "assumptions": {"defaultSpend": 180},
            "result": {"pctLiquidityShortfall": 0.02, "pctExhausted": 0.01},
            "saved": False,
        }
    monkeypatch.setattr(retirement_tools, "run", fake_run)
    expected = mcp.call("run_retirement_simulation", overrides={"defaultSpend": 180}, recalculate_exit=False)
    card = mcp.raw_call("show_retirement", overrides={"defaultSpend": 180}, recalculate_exit=False)
    assert card["structuredContent"] == expected
    assert calls == [
        {"overrides": {"defaultSpend": 180}, "recalculate_exit": False},
        {"overrides": {"defaultSpend": 180}, "recalculate_exit": False},
    ]


def _assert_comparison_schema(schema, value):
    """Check the JSON Schema keywords used by the comparison tool."""
    kind = schema["type"]
    types = {"object": (dict,), "array": (list,), "string": (str,),
             "boolean": (bool,), "number": (int, float), "null": (type(None),)}
    allowed = kind if isinstance(kind, list) else [kind]
    assert any(type(value) in types[name] for name in allowed)
    if kind == "object":
        properties = schema.get("properties", {})
        assert set(schema.get("required", ())) <= value.keys()
        if not schema.get("additionalProperties", True):
            assert value.keys() <= properties.keys()
        for field in value.keys() & properties.keys():
            _assert_comparison_schema(properties[field], value[field])
    if kind == "array":
        assert schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", len(value))
        for item in value:
            _assert_comparison_schema(schema["items"], item)


@pytest.mark.parametrize("count", [2, 3])
def test_compare_returns_card_data_and_unchanged_text_without_saving(mcp, client, monkeypatch, count):
    from app.mcp import retirement_tools

    run_result = {
        "exitSource": "projected_exit",
        "inputOverrides": {},
        "assumptions": {"epicExit": 3.5, "defaultSpend": 120},
        "result": {
            "modelFeasible": True, "modelWarning": None, "preRetirementFundingGapM": 0,
            "startingTotalM": 4.5, "pctFundingShortfall": 0.06,
            "pctLiquidityShortfall": 0.02, "pctExhausted": 0.01,
            "finalPercentiles": [{"q": 0.5, "value": 5.2}],
        },
        "saved": False,
    }

    def fake_comparison(owner, scenarios):
        return [
            {"retirementDate": scenario["overrides"]["retirementDate"], **run_result}
            for scenario in scenarios
        ]

    monkeypatch.setattr(retirement_tools, "run_comparison", fake_comparison)
    before = client.get("/api/retirement/params").json()["params"]
    scenarios = [
        {"name": name, "overrides": {"retirementDate": day}}
        for name, day in [("October", "2031-10-01"), ("January", "2032-01-02"), ("May", "2032-05-01")][:count]
    ]
    tools = {tool["name"]: tool for tool in mcp.list_tools()}
    compare = tools["compare_retirement_scenarios"]
    assert compare["_meta"]["ui"] == {
        "resourceUri": RETIREMENT_COMPARE_RESOURCE_URI, "visibility": ["model", "app"],
    }
    assert compare["_meta"]["openai/ui"] == tools["show_retirement"]["_meta"]["openai/ui"]
    assert compare["_meta"]["openai/toolInvocation/invoking"]
    assert compare["_meta"]["openai/toolInvocation/invoked"]
    assert "outputSchema" not in tools["run_retirement_simulation"]
    assert "_meta" not in tools["run_retirement_simulation"]

    result = mcp.raw_call("compare_retirement_scenarios", scenarios=scenarios)
    expected = {
        "scenarios": [
            {"name": item["name"], "retirementDate": item["overrides"]["retirementDate"],
             **run_result, "canProjectExit": True}
            for item in scenarios
        ],
        "saved": False,
        "note": "All scenarios use the same random seed by default. Epic exit projections use the date-specific price assumptions and are not guarantees.",
    }
    assert result["content"] == [
        {"type": "text", "text": json.dumps(expected, ensure_ascii=False)},
        {"type": "text", "text": FINANCIAL_NOTICE},
    ]
    assert result["structuredContent"] == expected
    _assert_comparison_schema(compare["outputSchema"], result["structuredContent"])
    assert client.get("/api/retirement/params").json()["params"] == before


def test_card_resource_scoped_and_static(mcp, client):
    resources = mcp.rpc("resources/list")["result"]["resources"]
    assert RETIREMENT_RESOURCE_URI in {r["uri"] for r in resources}
    resource = mcp.rpc("resources/read", {"uri": RETIREMENT_RESOURCE_URI})["result"]["contents"][0]
    assert resource["mimeType"] == "text/html;profile=mcp-app"
    assert resource["_meta"]["ui"]["csp"] == {"connectDomains": [], "resourceDomains": []}
    assert "run_retirement_simulation" in {t["name"] for t in mcp.list_tools()}
    assert "show_retirement" in {t["name"] for t in mcp.list_tools()}
    assert "refresh_retirement_view" in {t["name"] for t in mcp.list_tools()}
    assert "access_token" not in resource["text"]
    assert 'id="compareDate"' in resource["text"]
    assert "Compare retirement dates" in resource["text"]
    assert "Compare Oct 2031" not in resource["text"]
    assert "recalculate_exit:projected" in resource["text"]
    assert "data.exitSource==='projected_exit'" in resource["text"]
    assert "value.trim()!=='')" in resource["text"]
    reader = Mcp(client, scope="equity:read")
    assert RETIREMENT_RESOURCE_URI not in {r["uri"] for r in reader.rpc("resources/list")["result"]["resources"]}
    assert "error" in reader.rpc("resources/read", {"uri": RETIREMENT_RESOURCE_URI})


def test_comparison_resource_uses_comp_read_scope(client):
    register_user(client)
    uri = RETIREMENT_COMPARE_RESOURCE_URI
    reader = Mcp(client, scope="comp:read")
    assert uri in {r["uri"] for r in reader.rpc("resources/list")["result"]["resources"]}
    resource = reader.rpc("resources/read", {"uri": uri})["result"]["contents"][0]
    assert resource["uri"] == uri
    assert resource["mimeType"] == "text/html;profile=mcp-app"
    assert resource["_meta"]["ui"]["csp"] == {"connectDomains": [], "resourceDomains": []}
    assert "Retirement comparison" in resource["text"]
    for version in (1, 2):
        legacy_uri = f"ui://epic-stocks/retirement-compare-v{version}.html"
        assert legacy_uri not in {r["uri"] for r in reader.rpc("resources/list")["result"]["resources"]}
        legacy = reader.rpc("resources/read", {"uri": legacy_uri})["result"]["contents"][0]
        assert legacy["uri"] == legacy_uri
        assert legacy["text"] == resource["text"]
    assert "access_token" not in resource["text"]
    equity_only = Mcp(client, scope="equity:read")
    assert uri not in {r["uri"] for r in equity_only.rpc("resources/list")["result"]["resources"]}
    assert "error" in equity_only.rpc("resources/read", {"uri": uri})


def test_prepare_uses_saved_inputs_without_mutating_them(client, db_session):
    from scaffold.models import User
    register_user(client)
    user = db_session.query(User).first()
    with user_key(user):
        user.retirement_params = {
            "retirementDate": "2032-01-02", "epicExit": 8,
            "defaultSpend": 180, "minSpend": 100, "stockPct": 0.7, "bondPct": 0.2,
            "spouseDOB": "1991-02-15", "includeSpouse": True,
        }
        db_session.commit()
        original = dict(user.retirement_params)
        params, on, source = prepare(user, overrides={"defaultSpend": 205})
        assert params["defaultSpend"] == 205
        assert params["spouseBirthDate"] == "1991-02-15"
        assert on.isoformat() == "2032-01-02"
        assert source == "saved_exit"
        assert user.retirement_params == original


def test_exit_projection_cannot_cross_equity_read_scope(client):
    register_user(client)
    reader = Mcp(client, scope="comp:read")
    assert "equity:read" in reader.error(
        "run_retirement_simulation", recalculate_exit=True)
    assert "equity:read" in reader.error(
        "compare_retirement_scenarios", scenarios=[
            {"name": "October", "overrides": {"retirementDate": "2031-10-01"}, "recalculate_exit": True},
            {"name": "January", "overrides": {"retirementDate": "2032-01-02"}, "recalculate_exit": True},
        ])

def test_bad_simulation_arguments_fail_readably(mcp):
    assert "overrides must be an object" in mcp.error(
        "run_retirement_simulation", overrides=["bad"])
    assert "true or false" in mcp.error(
        "run_retirement_simulation", recalculate_exit="yes")

def test_no_retirement_assets_does_not_report_fake_success(mcp):
    assert "Epic exit value is missing" in mcp.error("run_retirement_simulation", recalculate_exit=False)


def test_unsaved_spending_derives_from_portfolio_and_is_reported(client, db_session):
    from scaffold.models import User
    register_user(client)
    user = db_session.query(User).first()
    with user_key(user):
        user.retirement_params = {"epicExit": 5.0, "retirementDate": "2032-01-02"}
        db_session.commit()
        params, _, _ = prepare(user)
        assert params["defaultSpend"] == 150
        assert params["minSpend"] == 100


def test_legacy_balances_and_glide_points_are_migrated(client, db_session):
    from scaffold.models import User
    register_user(client)
    user = db_session.query(User).first()
    with user_key(user):
        user.retirement_params = {
            "epicExit": 5.0, "additional": 2.0, "currentAge": 50,
            "glidePoints": [
                {"age": 60, "stockPct": 0.6, "bondPct": 0.3},
                {"age": 55, "stockPct": 0.7, "bondPct": 0.2},
                {"age": 60, "stockPct": 0.5, "bondPct": 0.4},
            ],
        }
        db_session.commit()
        params, _, _ = prepare(user)
        assert params["taxableAdditional"] == 2.0
        assert params["additionalBasis"] == 0
        assert params["glidePoints"] == [
            {"yearsAfter": 5, "stockPct": 0.7, "bondPct": 0.2},
            {"yearsAfter": 10, "stockPct": 0.6, "bondPct": 0.3},
            {"yearsAfter": 10, "stockPct": 0.5, "bondPct": 0.4},
        ]
        assert params["defaultSpend"] == 210
        assert params["minSpend"] == 140


def test_lower_spend_what_if_clamps_floor(client, db_session):
    from scaffold.models import User
    register_user(client)
    user = db_session.query(User).first()
    with user_key(user):
        user.retirement_params = {"epicExit": 5.0, "defaultSpend": 180, "minSpend": 100}
        db_session.commit()
        params, _, _ = prepare(user, overrides={"defaultSpend": 90})
        assert params["defaultSpend"] == params["minSpend"] == 90


def test_planned_event_validation_and_no_saved_equity_write():
    from app.retirement_simulation import validate_planned_events
    event = {
        "id": "college", "title": "College tuition", "kind": "education",
        "date": "2032-09-01", "amountM": 0, "annualCostM": 0.07,
        "endDate": "2036-06-01",
    }
    assert validate_changes({"plannedEvents": [event]})
    for bad in (
        {**event, "amountM": float("nan")},
        {**event, "kind": "casino"},
        {**event, "date": "2032-02-30"},
        {**event, "endDate": "2031-01-01"},
        {**event, "loanYears": 30, "downPaymentPct": 0.2, "loanRate": 1.5},
        {**event, "unexpected": "value"},
    ):
        with pytest.raises(ValueError):
            validate_planned_events([bad])
    with pytest.raises(ValueError):
        validate_planned_events([event, event])


def test_life_event_planner_compares_without_persisting(mcp, client, monkeypatch):
    from app.mcp import retirement_tools
    calls = []
    def fake_run(owner, **kwargs):
        calls.append(kwargs)
        events = kwargs["overrides"].get("plannedEvents", [])
        return {"retirementDate": "2033-01-02", "result": {
            "pctFundingShortfall": 0.01 + len(events) * 0.01,
            "medianFinalM": 10 - len(events), "p10FinalM": 4 - len(events),
        }, "saved": False}
    monkeypatch.setattr(retirement_tools, "run", fake_run)
    before = client.get("/api/retirement/params").json()["params"]
    event = {"id": "wedding", "title": "Wedding", "kind": "wedding",
             "date": "2032-06-01", "amountM": 0.1, "funding": "epic"}
    result = mcp.call("plan_life_events", events=[event], recalculate_exit=False)
    assert result["saved"] is False
    assert result["impact"]["fundingShortfallDelta"] == pytest.approx(0.01)
    assert result["hypotheticalEpicSales"][0]["netCashTargetM"] == pytest.approx(0.1)
    assert calls[0]["overrides"]["plannedEvents"] == []
    assert calls[1]["overrides"]["plannedEvents"] == [event]
    assert client.get("/api/retirement/params").json()["params"] == before
    assert "plan_life_events" in {t["name"] for t in mcp.list_tools()}


def test_expense_only_save_preserves_unsupplied_retirement_fields(client):
    register_user(client)
    original = {"defaultSpend": 120, "taxableAdditional": 2}
    assert client.put("/api/retirement/params", json={"params": original}).status_code == 200
    event = {"id": "trip", "title": "Trip", "kind": "travel",
             "date": "2033-01-01", "amountM": 0.01, "priceBasisDate": "2026-11-25"}
    saved = client.patch("/api/retirement/params", json={"plannedEvents": [event]})
    assert saved.status_code == 200
    expected = {**original, "plannedEvents": [event]}
    assert saved.json()["params"] == expected
    for invalid in ("20261125", "2026-W48-3"):
        rejected = client.patch("/api/retirement/params", json={
            "plannedEvents": [{**event, "priceBasisDate": invalid}],
        })
        assert rejected.status_code == 422
        assert client.put("/api/retirement/params", json={"params": {
            **original, "plannedEvents": [{**event, "priceBasisDate": invalid}],
        }}).status_code == 422
    assert client.get("/api/retirement/params").json()["params"] == expected
    assert client.put("/api/retirement/params", json={"params": expected}).status_code == 200


def test_web_retirement_save_preserves_latest_planned_expenses(client):
    register_user(client)
    expense = {"id": "car", "title": "Car", "kind": "vehicle",
               "date": "2033-01-01", "amountM": 0.04}
    assert client.patch("/api/retirement/params", json={"plannedEvents": [expense]}).status_code == 200
    changed = client.put("/api/retirement/params", json={
        "params": {"retirementDate": "2032-01-01", "defaultSpend": 120},
        "preserve_planned_expenses": True,
    })
    assert changed.json()["params"] == {
        "retirementDate": "2032-01-01", "defaultSpend": 120, "plannedEvents": [expense],
    }


def test_retirement_api_rejects_invalid_planned_events(client):
    register_user(client)
    invalid = {"id": "trip", "title": "Trip", "kind": "travel",
               "date": "2033-01-01", "amountM": -1}
    response = client.put("/api/retirement/params", json={"params": {
        "epicExit": 5, "plannedEvents": [invalid],
    }})
    assert response.status_code == 422
    assert client.get("/api/retirement/params").json()["params"] != {
        "epicExit": 5, "plannedEvents": [invalid],
    }


@pytest.mark.parametrize("event", [
    {"id": "cash-house", "title": "Cash house", "kind": "home",
     "date": "2030-01-01", "amountM": 1.2, "downPaymentPct": 0.2,
     "loanYears": 0, "loanRate": 0.06, "inflationRate": 0.025},
    {"id": "full-down", "title": "Paid-off house", "kind": "home",
     "date": "2030-01-01", "amountM": 1.2, "downPaymentPct": 1,
     "loanYears": 30, "loanRate": 0.06},
    {"id": "resale", "title": "Resale", "kind": "vehicle",
     "date": "2030-01-01", "amountM": 0.05,
     "resaleDate": "2034-01-01"},
    {"id": "old-mortgage", "title": "Existing mortgage", "kind": "home",
     "date": "2019-01-01", "amountM": 0.4, "downPaymentPct": 0.2,
     "loanYears": 30, "loanRate": 0.05},
])
def test_web_planner_shapes_save_and_run_without_breaking_mcp(mcp, client, event, monkeypatch):
    from app.mcp import retirement_tools
    def fake_run(owner, **kwargs):
        # Exercise the real saved-parameter validation without requiring the
        # compiled Node runner in the Python-only CI job.
        engine, on, _ = prepare(owner, overrides=kwargs.get("overrides"),
                                recalculate_exit=False)
        assert engine["plannedEvents"] == [event]
        return {"retirementDate": on.isoformat(),
                "result": {"pctFundingShortfall": 0.01}, "saved": False}
    monkeypatch.setattr(retirement_tools, "run", fake_run)
    response = client.put("/api/retirement/params", json={"params": {
        "retirementDate": "2032-01-01", "epicExit": 8,
        "plannedEvents": [event],
    }})
    assert response.status_code == 200, response.text
    result = mcp.call("run_retirement_simulation", overrides={"paths": 100},
                      recalculate_exit=False)
    assert "result" in result
    assert client.get("/api/retirement/params").json()["params"]["plannedEvents"] == [event]


def test_historical_epic_purchase_is_not_a_future_sale(mcp, monkeypatch):
    from app.mcp import retirement_tools
    def fake_run(owner, **kwargs):
        return {"retirementDate": "2033-01-01",
                "result": {"pctFundingShortfall": 0.01, "medianFinalM": 9,
                           "p10FinalM": 3}, "saved": False}
    monkeypatch.setattr(retirement_tools, "run", fake_run)
    event = {"id": "old", "title": "Existing mortgage", "kind": "home",
             "date": "2019-01-01", "amountM": 0.4,
             "downPaymentPct": 0.2, "loanYears": 30, "loanRate": 0.05,
             "funding": "epic"}
    result = mcp.call("plan_life_events", events=[event], recalculate_exit=False)
    assert result["hypotheticalEpicSales"] == []
    assert any("historical purchase" in warning for warning in result["modelWarnings"])


def test_epic_sale_month_boundaries_match_cash_flow_engine(mcp, monkeypatch):
    from datetime import date
    from app.mcp import retirement_tools
    retirement_date = f"{date.today().year + 5}-01-20"

    def fake_run(owner, **kwargs):
        events = kwargs["overrides"].get("plannedEvents", [])
        return {
            "retirementDate": retirement_date,
            "result": {"pctFundingShortfall": 0.01,
                       "medianFinalM": 9, "p10FinalM": 3,
                       "planned": {"preRetirementEpicNeedM": 0.1 if events else 0,
                                   "warnings": []}},
            "saved": False,
        }

    monkeypatch.setattr(retirement_tools, "run", fake_run)
    this_month = date.today().replace(day=1).isoformat()
    event = {"id": "same-month", "title": "This month's purchase",
             "kind": "home", "date": this_month, "amountM": 0.1,
             "funding": "epic"}
    result = mcp.call("plan_life_events", events=[event],
                      recalculate_exit=False)
    assert result["preRetirementEpicNetCashTargetM"] == pytest.approx(0.1)
    assert len(result["hypotheticalEpicSales"]) == 1
    assert not any("historical purchase" in w for w in result["modelWarnings"])

    retirement_month = {**event, "id": "retirement-month",
                        "date": retirement_date[:7] + "-05"}
    result = mcp.call("plan_life_events", events=[retirement_month],
                      recalculate_exit=False)
    assert result["hypotheticalEpicSales"] == []
    assert any("post-exit portfolio" in w for w in result["modelWarnings"])


def test_unfunded_pre_retirement_gap_suppresses_misleading_comparison(mcp, monkeypatch):
    from app.mcp import retirement_tools

    def fake_run(owner, **kwargs):
        has_events = bool(kwargs["overrides"].get("plannedEvents"))
        return {
            "retirementDate": "2033-01-01",
            "result": {
                "pctFundingShortfall": 1 if has_events else 0.02,
                "medianFinalM": 5 if has_events else 9,
                "p10FinalM": 2 if has_events else 4,
                "modelFeasible": not has_events,
                "preRetirementFundingGapM": 2 if has_events else 0,
                "modelWarning": "Unfunded pre-retirement cash gap" if has_events else None,
                "planned": {"preRetirementEpicNeedM": 3 if has_events else 0,
                            "warnings": []},
            },
            "saved": False,
        }

    monkeypatch.setattr(retirement_tools, "run", fake_run)
    result = mcp.call("plan_life_events", events=[{
        "id": "house", "title": "Large house", "kind": "home",
        "date": "2030-01-01", "amountM": 3, "funding": "epic",
    }], recalculate_exit=False)
    assert result["impact"] == {
        "fundingShortfallDelta": None,
        "medianFinalDeltaM": None,
        "p10FinalDeltaM": None,
    }
    assert result["withEvents"]["result"]["preRetirementFundingGapM"] == 2
    assert "Unfunded pre-retirement cash gap" in result["modelWarnings"]
    assert result["saved"] is False


def test_causal_purchase_condition_validation():
    from app.retirement_simulation import validate_planned_events, validate_combined
    event = {"id": "car", "title": "Optional car", "kind": "vehicle",
             "date": "2037-01-01", "amountM": 0.2,
             "condition": {"requireFullSpending": True, "minPortfolioM": 5,
                           "minStartingWealthRatio": 1.2}}
    assert validate_planned_events([event]) == [event]
    for condition in (None, {}, {"futureWinner": True}, {"requireFullSpending": 1},
                      {"minPortfolioM": True}, {"minPortfolioM": float("nan")},
                      {"minStartingWealthRatio": -1}):
        with pytest.raises(ValueError):
            validate_planned_events([{**event, "condition": condition}])
    validate_combined({"retirementDate": "2038-01-01", "plannedEvents": [event]})


def test_vehicle_lifetime_validation():
    from app.retirement_simulation import validate_planned_events
    event = {"id": "car", "title": "Car", "kind": "vehicle", "date": "2037-01-01",
             "amountM": 0.2, "lifetimeYears": 15, "depreciationRate": 0}
    assert validate_planned_events([event]) == [event]
    for patch in ({"lifetimeYears": 0}, {"lifetimeYears": 51}, {"lifetimeYears": 1.5},
                  {"kind": "home"}, {"depreciationRate": 1.1},
                  {"resaleDate": "2050-01-01"}, {"replacementEveryYears": 10}):
        with pytest.raises(ValueError):
            validate_planned_events([{**event, **patch}])


def test_moving_retirement_past_conditional_purchase_does_not_block_saves(mcp, client):
    event = {"id": "car", "title": "Car", "kind": "vehicle", "date": "2035-01-01",
             "amountM": 0.2, "condition": {"requireFullSpending": True}}
    params = {"retirementDate": "2034-06-01", "epicExit": 5, "plannedEvents": [event]}
    assert client.put("/api/retirement/params", json={"params": params}).status_code == 200
    moved = {**params, "retirementDate": "2036-01-01", "defaultSpend": 200}
    assert client.put("/api/retirement/params", json={"params": moved}).status_code == 200
    assert mcp.confirm_write("update_retirement_params", changes={"defaultSpend": 210})["saved"] is True
    assert mcp.confirm_write("update_retirement_params", changes={"retirementDate": "2037-01-01"})["saved"] is True
    saved = client.get("/api/retirement/params").json()["params"]
    assert saved["defaultSpend"] == 210
    assert saved["plannedEvents"] == [event]
    assert saved["retirementDate"] == "2037-01-01"

@pytest.mark.parametrize("extra", [
    {"conditionFailure": "defer", "deadlineDate": "2039-01-01"},
    {"conditionFailure": "skip"},
])
def test_purchase_failure_policy_round_trips_through_save(mcp, client, extra):
    event = {"id": "car-wait", "title": "Car", "kind": "vehicle", "date": "2037-01-01",
             "amountM": 0.2, "condition": {"minStartingWealthRatio": 1.4}, **extra}
    mcp.confirm_write("update_retirement_params", changes={"plannedEvents": [event]})
    assert client.get("/api/retirement/params").json()["params"]["plannedEvents"] == [event]


@pytest.mark.parametrize("extra", [
    {"conditionFailure": "retry"}, {"conditionFailure": []},
    {"conditionFailure": "defer", "deadlineDate": "2036-12-01"},
    {"conditionFailure": "defer", "deadlineDate": "bad-date"},
    {"conditionFailure": "skip", "deadlineDate": "2039-01-01"},
    {"deadlineDate": "2039-01-01"},
])
def test_invalid_purchase_failure_policy_is_rejected(extra):
    event = {"id": "car", "title": "Car", "kind": "vehicle", "date": "2037-01-01",
             "amountM": 0.2, "condition": {"minPortfolioM": 5}, **extra}
    with pytest.raises(ValueError):
        validate_changes({"plannedEvents": [event]})


def test_failure_policy_cannot_be_used_without_conditions():
    with pytest.raises(ValueError):
        validate_changes({"plannedEvents": [{"id": "car", "title": "Car", "kind": "vehicle",
                          "date": "2037-01-01", "amountM": 0.2, "conditionFailure": "defer"}]})

@pytest.mark.parametrize("spouse_dob", ["1990-04-01", None, ""])
def test_run_preserves_resolved_spouse_birthdate_for_card_reruns(client, db_session, monkeypatch, tmp_path, spouse_dob):
    from types import SimpleNamespace
    from scaffold.models import User
    from app import retirement_simulation as sim
    register_user(client)
    owner = db_session.query(User).first()
    runtime = tmp_path / "retirement_runner.mjs"
    runtime.write_text("")
    runtime.with_name("retirement.math.mjs").write_text("")
    monkeypatch.setattr(sim, "RUNNER", runtime)
    monkeypatch.setattr(sim.subprocess, "run", lambda *a, **kw: SimpleNamespace(returncode=0, stdout="{}"))
    with user_key(owner):
        owner.retirement_params = {"epicExit": 5, "retirementDate": "2032-01-02",
                                   "includeSpouse": True, "spouseDOB": "1980-01-01"}
        answer = sim.run(owner, overrides={"spouseDOB": spouse_dob})
    assert answer["assumptions"]["spouseDOB"] == (spouse_dob or None)

@pytest.mark.parametrize("duration", [0, 1.5, 51])
def test_invalid_recurring_duration_is_rejected(duration):
    with pytest.raises(ValueError):
        validate_changes({"plannedEvents": [{"id": "college", "title": "College", "kind": "education",
                         "date": "2044-08-01", "amountM": 0, "durationYears": duration}]})


def test_saved_tuition_duration_round_trips_and_cannot_mix_with_absolute_end(mcp, client):
    event = {"id": "college", "title": "College", "kind": "education", "date": "2044-08-01",
             "amountM": 0, "annualCostM": 0.1, "durationYears": 4}
    mcp.confirm_write("update_retirement_params", changes={"plannedEvents": [event]})
    assert client.get("/api/retirement/params").json()["params"]["plannedEvents"] == [event]
    with pytest.raises(ValueError):
        validate_changes({"plannedEvents": [{**event, "endDate": "2048-07-01"}]})


def test_card_inputs_exclude_projected_exit_and_derived_defaults(client, db_session, monkeypatch, tmp_path):
    from types import SimpleNamespace
    from scaffold.models import User
    from app import retirement_simulation as sim
    register_user(client)
    owner = db_session.query(User).first()
    runtime = tmp_path / 'retirement_runner.mjs'
    runtime.write_text('')
    runtime.with_name('retirement.math.mjs').write_text('')
    monkeypatch.setattr(sim, 'RUNNER', runtime)
    monkeypatch.setattr(sim.subprocess, 'run', lambda *a, **kw: SimpleNamespace(returncode=0, stdout='{}'))
    monkeypatch.setattr(sim, '_projected_exit', lambda owner, on: {'net_cash': 9_000_000})
    with user_key(owner):
        owner.retirement_params = {'epicExit': 6, 'retirementDate': '2032-01-02'}
        projected = sim.run(owner, overrides={'ssMonthly': 3100}, recalculate_exit=True)
        assert projected['assumptions']['epicExit'] == 9
        assert projected['inputOverrides'] == {'ssMonthly': 3100}
        assert not {'epicExit', 'minSpend', 'currentAge', 'stateLTCGRate', 'paths', 'seed'} & projected['inputOverrides'].keys()
        restored = sim.run(owner, overrides=projected['inputOverrides'], recalculate_exit=False)
        assert restored['assumptions']['epicExit'] == 6
        assert owner.retirement_params == {'epicExit': 6, 'retirementDate': '2032-01-02'}


@pytest.mark.parametrize('saved_floor', [None, 100])
def test_lower_spending_caps_the_effective_saved_or_derived_floor(client, db_session, saved_floor):
    from scaffold.models import User
    register_user(client)
    owner = db_session.query(User).first()
    with user_key(owner):
        owner.retirement_params = {'epicExit': 6, 'retirementDate': '2032-01-02'}
        if saved_floor is not None:
            owner.retirement_params = {**owner.retirement_params, 'minSpend': saved_floor}
        params, _, _ = prepare(owner, overrides={'defaultSpend': 50})
        assert params['minSpend'] == 50
        # A later run of the saved lower spending target normalizes the floor,
        # without writing derived values back to the owner's settings.
        owner.retirement_params = {**owner.retirement_params, 'defaultSpend': 50}
        params, _, _ = prepare(owner)
        assert params['minSpend'] == 50
        if saved_floor is not None:
            assert owner.retirement_params['minSpend'] == saved_floor


@pytest.mark.parametrize("profile", ["collector", "strong", "regular", "sports", "luxury"])
def test_depreciation_profiles_roundtrip(profile, client):
    register_user(client)
    event = {"id": "car", "title": "Car", "kind": "vehicle", "date": "2032-01-01", "amountM": .1,
             "lifetimeYears": 10, "replacementEveryYears": 10, "depreciationProfile": profile, "vehicleAgeYears": 3}
    response = client.put("/api/retirement/params", json={"params": {"plannedEvents": [event]}})
    assert response.status_code == 200
    assert client.get("/api/retirement/params").json()["params"]["plannedEvents"] == [event]


@pytest.mark.parametrize("patch", [
    {"depreciationProfile": "made-up"}, {"depreciationProfile": []},
    {"depreciationProfile": "strong", "depreciationRate": .1}, {"vehicleAgeYears": 51},
])
def test_invalid_depreciation_presets_rejected(patch):
    from app.retirement_simulation import validate_planned_events
    event = {"id": "car", "title": "Car", "kind": "vehicle", "date": "2032-01-01", "amountM": .1, "lifetimeYears": 10}
    with pytest.raises(ValueError):
        validate_planned_events([{**event, **patch}])


@pytest.mark.parametrize("scope,can_project", [("comp:read", False), ("comp:read equity:read", True)])
def test_card_reports_projection_capability(client, monkeypatch, scope, can_project):
    from app.mcp import retirement_tools
    register_user(client)
    monkeypatch.setattr(retirement_tools, "run", lambda *a, **kw: {
        "retirementDate": "2032-01-02", "exitSource": "saved_exit",
        "assumptions": {}, "result": {}, "saved": False,
    })
    reader = Mcp(client, scope=scope)
    for tool in ("show_retirement", "refresh_retirement_view"):
        assert reader.call(tool)["canProjectExit"] is can_project
    events = [{"id": "college", "title": "Tuition", "kind": "education",
               "date": "2040-01-01", "amountM": 0.1}]
    monkeypatch.setattr(retirement_tools, "run", lambda *a, **kw: {
        "retirementDate": "2032-01-02", "exitSource": "saved_exit",
        "assumptions": {}, "result": {"pctFundingShortfall": 0.01, "medianFinalM": 5, "p10FinalM": 1}, "saved": False,
    })
    planned = reader.call("plan_life_events", events=events, recalculate_exit=False)
    assert planned["baseline"]["canProjectExit"] is can_project
    assert planned["withEvents"]["canProjectExit"] is can_project


def test_manual_exit_write_persists_mode_and_preserves_accounts(mcp, client):
    client.put("/api/retirement/params", json={"params": {"epicExit": 5, "epicExitMode": "auto", "traditional": 1}})
    answer = mcp.confirm_write("update_retirement_params", changes={"epicExit": 6})
    saved = client.get("/api/retirement/params").json()["params"]
    assert saved["epicExitMode"] == "manual"
    assert saved["traditional"] == 1
    assert answer["updated"] == ["epicExit"]


def test_exit_mode_is_validated():
    assert validate_changes({"epicExitMode": "auto"})["epicExitMode"] == "auto"
    with pytest.raises(ValueError, match="epicExitMode"):
        validate_changes({"epicExitMode": "surprise"})


@pytest.mark.parametrize('saved_mode,override_mode,expected', [('auto', 'manual', False), ('manual', 'auto', True)])
def test_run_respects_the_override_exit_mode(mcp, client, monkeypatch, saved_mode, override_mode, expected):
    client.put('/api/retirement/params', json={'params': {'epicExit': 5, 'epicExitMode': saved_mode}})
    monkeypatch.setattr('app.mcp.retirement_tools.run', lambda owner, overrides, recalculate_exit: {'recalculated': recalculate_exit})
    result = mcp.call('run_retirement_simulation', overrides={'epicExitMode': override_mode})
    assert result['recalculated'] is expected


def test_run_rejects_malformed_saved_plan_shape(mcp, db_session):
    from scaffold.models import User
    user = db_session.query(User).first()
    with user_key(user):
        user.retirement_params = ['legacy-invalid']
        db_session.commit()
    assert 'Saved retirement settings are invalid' in mcp.error('run_retirement_simulation')


def test_simulation_path_bounds_are_discoverable_and_errors_explain_them(mcp):
    from app.mcp.tools import REGISTRY
    schema = REGISTRY['show_retirement'].describe()['inputSchema']['properties']['overrides']['properties']
    assert schema['paths']['type'] == 'integer'
    assert schema['paths']['minimum'] == 100
    assert schema['paths']['maximum'] == 100_000
    assert '100 to 100000' in mcp.error('show_retirement', overrides={'paths': 32})


@pytest.mark.parametrize("scenarios, message", [
    ([{"name": "Only"}], "2 or 3"),
    ([{"name": "A", "extra": True}, {"name": "B"}], "Each scenario"),
    ([{"name": "  "}, {"name": "B"}], "unique"),
    ([{"name": "A", "overrides": 1}, {"name": "B"}], "overrides must be an object"),
    ([{"name": "A", "recalculate_exit": 1}, {"name": "B"}], "true or false"),
    ([{"name": "A"}, {"name": "A"}], "unique"),
])
def test_invalid_comparison_stops_before_simulation(mcp, client, monkeypatch, scenarios, message):
    from unittest.mock import Mock
    simulate = Mock()
    monkeypatch.setattr("app.mcp.retirement_tools.run_comparison", simulate)
    before = client.get("/api/retirement/params").json()
    assert message in mcp.error("compare_retirement_scenarios", scenarios=scenarios)
    simulate.assert_not_called()
    assert client.get("/api/retirement/params").json() == before


@pytest.mark.parametrize("overrides, message", [
    ({"stockPct": 0.9}, "Stocks and bonds"),
    ({"additionalBasis": 0.5}, "basis cannot exceed"),
    ({"endAge": 48}, "End age must be later"),
    ({"retirementDate": "2032-02-30"}, "retirementDate"),
])
def test_invalid_later_scenario_never_starts_simulation(
    mcp, client, monkeypatch, tmp_path, overrides, message,
):
    from unittest.mock import Mock
    from app import retirement_simulation

    runner = tmp_path / "retirement_runner.mjs"
    runner.touch()
    runner.with_name("retirement.math.mjs").touch()
    simulate = Mock()
    simulate.return_value.returncode = 0
    simulate.return_value.stdout = "{}"
    monkeypatch.setattr(retirement_simulation, "RUNNER", runner)
    monkeypatch.setattr(retirement_simulation.subprocess, "run", simulate)
    saved = {"epicExit": 1, "stockPct": 0.6, "bondPct": 0.3,
             "taxableAdditional": 0.4, "currentAge": 50, "paths": 100}
    assert client.put("/api/retirement/params", json={"params": saved}).status_code == 200
    scenarios = [
        {"name": "Baseline", "recalculate_exit": False},
        {"name": "Invalid", "recalculate_exit": False, "overrides": overrides},
    ]

    assert message in mcp.error("compare_retirement_scenarios", scenarios=scenarios)
    simulate.assert_not_called()
    assert client.get("/api/retirement/params").json()["params"] == saved


@pytest.mark.parametrize("options, message", [
    ({"events": []}, "at least one"),
    ({"overrides": []}, "overrides must be an object"),
    ({"recalculate_exit": 1}, "true or false"),
    ({"recalculate_exit": True}, "equity:read"),
])
def test_invalid_life_plan_never_runs_baseline(client, monkeypatch, options, message):
    from unittest.mock import Mock
    register_user(client)
    reader = Mcp(client, scope="comp:read")
    simulate = Mock()
    monkeypatch.setattr("app.mcp.retirement_tools.run", simulate)
    event = {"id": "trip", "title": "Trip", "kind": "travel",
             "date": "2032-01-01", "amountM": 0.01}
    assert message in reader.error("plan_life_events", **{"events": [event], **options})
    simulate.assert_not_called()
