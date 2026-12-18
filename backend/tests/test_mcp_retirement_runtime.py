"""Cross-runtime parity; requires the frontend's installed TypeScript compiler."""
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from app import retirement_simulation as sim
from scaffold.models import User
from tests.conftest import register_user, user_key
from tests.test_mcp_tools import Mcp
from tests.test_mcp_retirement import _assert_comparison_schema


@pytest.fixture(scope="module")
def runtime(tmp_path_factory):
    root = Path(__file__).resolve().parents[2]
    compiler = root / "frontend/node_modules/.bin/tsc"
    if not compiler.is_file() or not shutil.which("node"):
        pytest.skip("Cross-runtime parity requires Node and installed frontend dependencies")
    target = tmp_path_factory.mktemp("retirement-parity")
    subprocess.run([str(compiler), "--target", "ES2022", "--module", "ES2022",
                    "--moduleResolution", "bundler", "--skipLibCheck", "--outDir", str(target),
                    "src/app/pages/Retirement.math.ts"], cwd=root / "frontend", check=True,
                   capture_output=True, text=True)
    (target / "Retirement.math.js").rename(target / "retirement.math.mjs")
    shutil.copy(root / "backend/app/retirement_runner.mjs", target)
    return target / "retirement_runner.mjs"


@pytest.mark.parametrize("saved_floor", [None, 100])
def test_saved_low_target_matches_web_engine_and_mcp_run(
        client, db_session, monkeypatch, runtime, saved_floor):
    register_user(client)
    owner = db_session.query(User).first()
    monkeypatch.setattr(sim, "RUNNER", runtime)
    with user_key(owner):
        saved = {"epicExit": 10, "retirementDate": "2032-01-02", "defaultSpend": 50,
                 "paths": 100, "seed": 51}
        if saved_floor is not None:
            saved["minSpend"] = saved_floor
        owner.retirement_params = saved
        mcp = sim.run(owner)
        web_params, _, _ = sim.prepare(owner)
        # The website retains the saved floor, or derives 2% of its $10M balance.
        web_params["minSpend"] = saved_floor if saved_floor is not None else 200
        script = """import {DEFAULT_PARAMS, simulate, computeFanPercentiles} from './retirement.math.mjs';
import {readFileSync} from 'node:fs';
const r=simulate({...DEFAULT_PARAMS,...JSON.parse(readFileSync(0,'utf8'))});
console.log(JSON.stringify({pctFundingShortfall:r.pctRuin, pctExhausted:r.pctExhausted,
  medianFinalM:r.medianFinalM, wealthByAge:computeFanPercentiles(r)}));
"""
        web = json.loads(subprocess.run(
            ["node", "--input-type=module", "-e", script], cwd=runtime.parent,
            input=json.dumps(web_params), capture_output=True, text=True, check=True).stdout)
        assert mcp["assumptions"]["minSpend"] == 50
        for key, value in web.items():
            assert mcp["result"][key] == value
        assert owner.retirement_params == saved


def test_confirmed_mcp_changes_become_simulation_assumptions(client, monkeypatch, runtime):
    register_user(client)
    monkeypatch.setattr(sim, "RUNNER", runtime)
    mcp = Mcp(client)
    mcp.confirm_write("update_retirement_params", changes={"epicExit": 4, "defaultSpend": 205})
    mcp.confirm_write("set_retirement_accounts", roth=0.3)
    simulation = mcp.call("run_retirement_simulation", overrides={"paths": 100}, recalculate_exit=False)
    assert simulation["assumptions"]["defaultSpend"] == 205
    assert simulation["assumptions"]["roth"] == 0.3


def test_comparison_runner_output_matches_advertised_schema(client, monkeypatch, runtime):
    register_user(client)
    monkeypatch.setattr(sim, "RUNNER", runtime)
    mcp = Mcp(client, scope="comp:read")
    result = mcp.raw_call("compare_retirement_scenarios", scenarios=[
        {"name": "Base", "overrides": {"epicExit": 4, "paths": 100}},
        {"name": "Lower spending", "overrides": {"epicExit": 4, "paths": 100, "defaultSpend": 90}},
    ])
    tool = next(t for t in mcp.list_tools() if t["name"] == "compare_retirement_scenarios")
    _assert_comparison_schema(tool["outputSchema"], result["structuredContent"])
    assert json.loads(result["content"][0]["text"]) == result["structuredContent"]


def test_appreciation_changes_interim_sales_and_retirement_without_writes(client, db_session, monkeypatch, runtime):
    from datetime import date
    from tests.test_mcp_tools import GRANT

    register_user(client)
    monkeypatch.setattr(sim, "RUNNER", runtime)
    owner = db_session.query(User).first()
    with user_key(owner):
        owner.date_of_birth = date(1980, 1, 1)
        db_session.commit()
    year = date.today().year
    exit_date = f"{year + 4}-01-01"
    baseline_date = f"{year + 6}-01-01"
    interim = f"{year + 1}-06-01"

    def create(path, payload):
        response = client.post("/api/" + path, json=payload)
        assert response.status_code in (200, 201), response.text

    create("grants", {**GRANT, "shares": 100_000})
    create("grants", {
        "year": year - 1, "type": "Bonus", "shares": 4000, "price": 0,
        "exercise_date": f"{year - 1}-12-31", "vest_start": f"{year}-03-01", "periods": 4,
    })
    for years, price in enumerate([100, 110, 121, 133.1, 146.41]):
        create("prices", {"effective_date": f"{year + years}-01-01", "price": price})
    create("loans", {
        "grant_year": GRANT["year"], "grant_type": GRANT["type"], "loan_type": "Purchase",
        "loan_year": GRANT["year"], "amount": 50000, "interest_rate": 0.03, "due_date": interim,
    })
    saved = {"retirementDate": baseline_date, "defaultSpend": 100, "paths": 100, "seed": 51}
    assert client.put("/api/retirement/params", json={"params": saved}).is_success
    resources = ("prices", "grants", "loans", "sales", "retirement/params")
    before = {path: client.get("/api/" + path).json() for path in resources}
    mcp = Mcp(client)
    match = client.get("/api/preview-exit", params={"date": exit_date}).json()

    def web(on, rate):
        return client.get("/api/preview-exit/price-scenario",
                          params={"date": on, "annual_appreciation": rate})

    same = web(exit_date, .1).json()
    assert {key: same[key] for key in match} == match
    mid_year = web(f"{year + 1}-12-31", .25).json()
    new_year = web(f"{year + 2}-01-01", .25).json()
    assert mid_year["share_price"] == 125
    assert new_year["share_price"] == 156.25
    assert new_year["price_path"][-1]["price_is_estimate"] is True
    assert new_year["price_path"][-1]["announced_date"] is None
    assert new_year["price_path"][-1]["expected_announcement_date"] == f"{year + 2}-03-01"

    baseline = {"name": "Saved trajectory", "overrides": {"retirementDate": baseline_date}}
    outputs = []
    for rates in [(.10, .15), (.20, .25)]:
        comparison = mcp.call("compare_retirement_scenarios", scenarios=[
            baseline, *[{"name": str(rate), "annual_appreciation": rate,
                         "overrides": {"retirementDate": exit_date}} for rate in rates],
        ])
        assert comparison["saved"] is False
        outputs.append(comparison["scenarios"])
    assert outputs[0][0] == outputs[1][0]
    low, high = outputs[0][1], outputs[1][2]
    for row in [*outputs[0], *outputs[1]]:
        assert row["assumptions"]["seed"] == 51
    higher_quote = high["exitProjection"]
    lower_quote = low["exitProjection"]
    assert higher_quote == web(exit_date, .25).json()
    assert higher_quote["prior_sales"][0]["price_per_share"] == 125
    assert higher_quote["prior_sales"][0]["shares"] < lower_quote["prior_sales"][0]["shares"]
    assert higher_quote["vested_shares"] > lower_quote["vested_shares"]
    assert higher_quote["liquidation_tax"] > lower_quote["liquidation_tax"]
    assert high["assumptions"]["epicExit"] == higher_quote["net_cash"] / 1_000_000
    assert high["result"]["startingTotalM"] > low["result"]["startingTotalM"]
    single = mcp.call("run_retirement_simulation", annual_appreciation=.25,
                      overrides={"retirementDate": exit_date})
    assert single["exitProjection"] == higher_quote
    assert all(client.get("/api/" + key).json() == value for key, value in before.items())
    assert web(exit_date, 1.01).status_code == 422
    assert web(f"{year - 1}-01-01", .25).status_code == 422
    assert "equity:read" in Mcp(client, scope="comp:read").error(
        "run_retirement_simulation", annual_appreciation=.25)
    assert all(client.get("/api/" + key).json() == value for key, value in before.items())
    confirmed_date = f"{year + 2}-01-01"
    response = client.post("/api/prices", json={"effective_date": confirmed_date,
                                               "price": 300, "is_estimate": False})
    assert response.is_success
    confirmed = web(exit_date, .25).json()["price_path"]
    assert [(row["price"], row["price_is_estimate"]) for row in confirmed[2:]] == [
        (300, False), (375, True), (468.75, True),
    ]


def test_treasury_coupon_and_capital_loss_model_through_mcp(client, monkeypatch, runtime):
    register_user(client)
    monkeypatch.setattr(sim, "RUNNER", runtime)
    assert client.patch("/api/me/profile", json={"date_of_birth": "1988-01-01"}).is_success
    initial = client.get("/api/retirement/params").json()
    result = Mcp(client).call("run_retirement_simulation", recalculate_exit=False, overrides={
        "retirementDate": "2032-01-01", "epicExitMode": "manual", "epicExit": 0, "advanced": True,
        "taxableAdditional": 1, "additionalBasis": 1, "traditional": 0, "roth": 0,
        "stockPct": 0, "bondPct": 1, "endAge": 65, "defaultSpend": 40, "minSpend": 40,
        "includeSpouse": False, "healthInsurance": 0, "ssMonthly": 0, "paths": 1000,
        "seed": 891, "plannedEvents": [], "rebalance": "none", "scenario": "historical",
        "stateLTCGRate": 0.0536,
    })
    assert result["result"]["years"] == 21
    assert result["result"]["startingTotalM"] == 1
    # Old engine: 0.2992224989304513M; the new shared engine includes the
    # historical interest ledger, net capital losses, and unused loss carry.
    assert result["result"]["medianFinalM"] == pytest.approx(0.2776274215075151)
    assert result["result"]["pctFundingShortfall"] == pytest.approx(0.136)
    assert client.get("/api/retirement/params").json() == initial


def test_retirement_uses_same_dated_prices_as_dashboard_and_events(client, db_session, monkeypatch, runtime):
    from datetime import date, timedelta
    from tests.test_mcp_tools import GRANT

    register_user(client)
    monkeypatch.setattr(sim, "RUNNER", runtime)
    owner = db_session.query(User).first()
    with user_key(owner):
        owner.date_of_birth = date(1980, 1, 1)
        db_session.commit()
    assert client.post("/api/grants", json={**GRANT, "shares": 100_000}).is_success
    today = date.today()
    past = (today - timedelta(days=365)).isoformat()
    current = (today - timedelta(days=90)).isoformat()
    future = (today + timedelta(days=365)).isoformat()
    rows = {}
    for day, price, tentative in [(past, 10, False), (current, 12, True), (future, 15, True)]:
        response = client.post("/api/prices", json={
            "effective_date": day, "price": price, "is_estimate": tentative,
        })
        assert response.status_code == 201
        rows[day] = response.json()

    mcp = Mcp(client)
    for confirmed in (False, True):
        if confirmed:
            row = rows[current]
            assert client.put(f"/api/prices/{row['id']}", json={
                "price": 13, "announced_date": today.isoformat(), "version": row["version"],
            }).is_success
        events = mcp.call("list_events", event_types=["Share Price"])["events"]
        for day, price, tentative in [(past, 10, False), (today.isoformat(), 13 if confirmed else 12, not confirmed),
                                      (future, 15, True)]:
            effective = current if day == today.isoformat() else day
            dash = client.get("/api/dashboard", params={"as_of": day}).json()
            quote = client.get("/api/preview-exit", params={"date": day}).json()
            assert dash["current_price"] == quote["share_price"] == price
            assert dash["price_effective_date"] == quote["price_effective_date"] == effective
            assert dash["price_is_estimate"] is quote["price_is_estimate"] is tentative
            if day == past:
                continue
            event, = [e for e in events if e["date"] == effective]
            assert event["share_price"] == price
            assert event["valuation_is_projected"] is tentative
            projection = mcp.call("run_retirement_simulation", overrides={
                "retirementDate": day, "paths": 100, "seed": 51,
            }, recalculate_exit=True)
            assert {key: projection["exitProjection"][key] for key in quote} == quote
            assert projection["assumptions"]["epicExit"] == quote["net_cash"] / 1_000_000


def test_sale_corrections_flow_into_recalculated_retirement_once(client, db_session, monkeypatch, runtime):
    from datetime import date
    from tests.test_mcp_tools import GRANT

    register_user(client)
    monkeypatch.setattr(sim, "RUNNER", runtime)
    owner = db_session.query(User).first()
    with user_key(owner):
        owner.date_of_birth = date(1980, 1, 1)
        db_session.commit()
    # Flat price at basis isolates the cash from the recorded sale and its actual tax.
    assert client.post("/api/grants", json=dict(GRANT, shares=100_000, price=20)).is_success
    assert client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 20}).is_success
    mcp = Mcp(client)
    initial = client.get("/api/retirement/params").json()

    def reconcile(sold, received, total):
        dashboard = client.get("/api/dashboard?as_of=2025-06-01").json()
        assert (dashboard["cash_received"], dashboard["net_equity"]) == (received, 2_000_000 - sold * 20)
        events = [e for e in client.get("/api/events").json() if e["event_type"] == "Sale"]
        assert [e["cum_shares"] for e in events] == ([100_000 - sold] if sold else [])
        quote = client.get("/api/preview-exit?date=2032-01-01").json()
        assert (quote["vested_shares"], quote["prior_sales_net"], quote["net_cash"]) == (
            100_000 - sold, received, total)
        result = mcp.call("run_retirement_simulation", overrides={
            "retirementDate": "2032-01-01", "paths": 100, "seed": 51,
        }, recalculate_exit=True)
        assert result["exitProjection"]["prior_sales"] == quote["prior_sales"]
        assert result["exitProjection"]["net_cash"] == total
        assert result["assumptions"]["epicExit"] == total / 1_000_000
        assert client.get("/api/retirement/params").json() == initial

    sale = client.post("/api/sales", json={
        "date": "2025-05-01", "shares": 100, "price_per_share": 25, "actual_tax_paid": 125,
    }).json()
    url = f"/api/sales/{sale['id']}"
    reconcile(100, 2375, 2_000_375)
    edit = {"version": sale["version"], "shares": 200, "actual_tax_paid": 0}
    assert client.put(url, json=edit).is_success
    assert client.put(url, json=dict(edit, shares=300)).status_code == 409
    reconcile(200, 5000, 2_001_000)
    assert client.delete(url).status_code == 204
    reconcile(0, 0, 2_000_000)


def test_saved_plan_comparison_matches_web_exit_quotes(client, db_session, monkeypatch, runtime):
    from datetime import date

    register_user(client)
    monkeypatch.setattr(sim, "RUNNER", runtime)
    owner = db_session.query(User).first()
    with user_key(owner):
        owner.date_of_birth = date(1988, 1, 1)
        db_session.commit()

    grant = {
        "year": 2022, "type": "Purchase", "shares": 10000, "price": 10,
        "exercise_date": "2022-01-01", "vesting": [{"date": "2022-01-01", "shares": 10000}],
    }
    assert client.post("/api/grants", json=grant).is_success
    for effective_date, price in [("2025-01-01", 10), ("2032-01-01", 100), ("2033-01-01", 125)]:
        assert client.post("/api/prices", json={"effective_date": effective_date, "price": price}).is_success

    saved = {
        "retirementDate": "2032-01-01", "epicExitMode": "auto",
        "taxableAdditional": 1, "additionalBasis": 1, "traditional": 0, "roth": 0,
        "endAge": 65, "defaultSpend": 40, "minSpend": 40, "includeSpouse": True,
        "spouseDOB": "1989-05-01", "spouseWorkIncome": 50, "healthInsurance": 6,
        "ssMonthly": 0, "paths": 100, "seed": 891,
    }
    assert client.put("/api/retirement/params", json={"params": saved}).is_success
    before = client.get("/api/retirement/params").json()

    mcp = Mcp(client)
    scenarios = [
        {"name": "Saved date", "overrides": {"retirementDate": "2032-01-01"}},
        {"name": "One year later", "overrides": {"retirementDate": "2033-01-01"}},
    ]
    comparison = mcp.call("compare_retirement_scenarios", scenarios=scenarios)
    assert comparison["saved"] is False
    for outcome, scenario, expected_thousands in zip(comparison["scenarios"], scenarios, (738, 915), strict=True):
        exit_date = scenario["overrides"]["retirementDate"]
        quote = client.get("/api/preview-exit", params={"date": exit_date})
        assert quote.is_success
        web_quote = quote.json()
        assert {key: outcome["exitProjection"][key] for key in web_quote} == web_quote
        assert outcome["assumptions"]["seed"] == 891
        assert outcome["assumptions"]["paths"] == 100
        assert round(outcome["assumptions"]["epicExit"] * 1000) == expected_thousands
    assert mcp.call("compare_retirement_scenarios", scenarios=scenarios) == comparison
    assert client.get("/api/retirement/params").json() == before
