import json
import subprocess

import pytest

from app.mcp import compensation_calculator as calculator
from scaffold.models import User
from tests.conftest import register_user, user_key
from tests.test_mcp_tools import Mcp, seed


@pytest.fixture
def mcp(client):
    register_user(client)
    seed(client)
    return Mcp(client)


@pytest.mark.parametrize("scope", ["equity:read", "comp:read"])
def test_calculator_requires_both_scopes(client, scope):
    register_user(client)
    connection = Mcp(client, scope=scope)
    assert "calculate_compensation" not in {item["name"] for item in connection.list_tools()}
    assert "permission" in connection.error("calculate_compensation")
    assert "error" in connection.rpc("resources/read", {"uri": calculator.RESOURCE_URI})


def test_tools_share_calculator_and_overrides_do_not_save(mcp, monkeypatch):
    mcp.call("add_compensation", entries=[{"type": "salary", "effective_date": "2021-01-01", "amount": 100000}])
    before = mcp.call("get_compensation")

    def run(command, *, input, **kwargs):
        assert command == ["node", str(calculator.RUNNER)]
        data, ordinary, gains, deduct, exit_date, entries, today = json.loads(input)
        assert len(data["grants"]) == 2 and data["grants"][0]["vesting"]
        assert data["loans"] and data["prices"]
        assert ordinary == pytest.approx(0.4465)
        assert gains == pytest.approx(0.2916)
        assert deduct and exit_date == "2021-12-31"
        assert entries == before["entries"]
        return subprocess.CompletedProcess(command, 0, json.dumps([
            {"year": 2021, "totalTaxEquiv": 112000, "yearBonuses": []},
        ]))

    monkeypatch.setattr(calculator.subprocess, "run", run)
    args = {"year": 2021, "offer_annual_pretax": 125000, "exit_date": "2021-12-31", "deduct_interest": True}
    text = mcp.call("calculate_compensation", **args)
    card = mcp.raw_call("show_compensation", **args)
    assert card["structuredContent"] == text == mcp.call("refresh_compensation", **args)
    assert text["offer_difference"] == 13000 and text["saved"] is False
    assert mcp.call("get_compensation") == before
    resource = mcp.rpc("resources/read", {"uri": calculator.RESOURCE_URI})["result"]["contents"][0]
    assert resource["_meta"]["ui"]["csp"]["connectDomains"] == []
    assert "refresh_compensation" in resource["text"]


def test_correct_bonus_in_place_with_confirmation(mcp):
    mcp.call("add_compensation", entries=[{"type": "bonus", "date": "2021-12-01", "amount": 400, "note": "Bonus"}])
    original, = mcp.call("get_compensation")["entries"]
    args = {"id": original["id"], "changes": {"amount": 500, "note": None}}
    preview = mcp.call("update_compensation", **args)
    assert mcp.call("get_compensation")["entries"] == [original]
    assert preview["after"] == {key: value for key, value in (original | {"amount": 500}).items() if key != "note"}
    assert mcp.call("update_compensation", **args, confirm=preview["confirm"])["applied"] is True
    assert mcp.call("get_compensation")["entries"] == [preview["after"]]


@pytest.mark.skipif(not calculator.RUNNER.exists(), reason="Requires the bundled compensation engine")
def test_bundled_calculator_through_mcp(mcp):
    mcp.call("add_compensation", entries=[{"type": "salary", "effective_date": "2021-01-01", "amount": 100000}])
    result = mcp.call("calculate_compensation", year=2021, exit_date="2020-12-31", offer_annual_pretax=123000)
    row = next(row for row in result["rows"] if row["year"] == 2021)
    assert row["afterExit"] and row["totalTaxEquiv"] == 100000
    assert result["offer_difference"] == 23000


@pytest.mark.skipif(not calculator.RUNNER.exists(), reason="Requires the bundled compensation engine")
@pytest.mark.parametrize(("stored", "bonus"), [
    ([{"id": "legacy", "type": "bonus", "year": 2021, "amount": 5000}], 5000),
    ({"2021": 5000}, 0),
])
def test_bundled_calculator_reads_legacy_records(mcp, db_session, stored, bonus):
    owner = db_session.query(User).one()
    with user_key(owner):
        owner.comp_entries = stored
        db_session.commit()

    result = mcp.call("calculate_compensation", year=2021)
    assert next(row for row in result["rows"] if row["year"] == 2021)["bonus"] == bonus


def test_correct_legacy_year_only_bonus(mcp, db_session):
    owner = db_session.query(User).one()
    with user_key(owner):
        owner.comp_entries = [{"id": "legacy", "type": "bonus", "year": 2021, "amount": 5000}]
        db_session.commit()
    result = mcp.confirm_write("update_compensation", id="legacy", changes={"amount": 5100})
    assert result["entry"]["date"] == "2021-12-31"
    assert result["entry"]["amount"] == 5100


@pytest.mark.parametrize("invalid, message", [
    ({"type": "bonus", "date": "2021-12-01", "amount": "NaN"}, "real number"),
    ({"type": "bonus", "date": "2021-12-01", "amount": "Infinity"}, "real number"),
    ({"type": "bonus", "date": "2021-12-01", "amount": -1}, "cannot be negative"),
    ({"type": "bonus", "date": "2021-12-01", "amount": 500, "note": 42}, "note"),
    ({"type": "salary", "effective_date": "2021-02-30", "amount": 100000}, "valid"),
])
def test_add_compensation_invalid_batch_is_atomic(mcp, invalid, message):
    before = mcp.call("get_compensation")["entries"]
    valid = {"type": "salary", "effective_date": "2021-01-01", "amount": 100000}
    assert message in mcp.error("add_compensation", entries=[valid, invalid])
    assert mcp.call("get_compensation")["entries"] == before
    assert len(mcp.call("add_compensation", entries=[valid])["added"]) == 1


def test_correction_preserves_type_and_rejects_stale_removal(mcp):
    mcp.call("add_compensation", entries=[{"type": "salary", "effective_date": "2021-01-01", "amount": 100000}])
    original, = mcp.call("get_compensation")["entries"]
    entry_id = original["id"]
    assert "allowed" in mcp.error("update_compensation", id=entry_id, changes={"date": "2021-06-01"})
    assert "unique" in mcp.error("update_compensation", id="missing", changes={"amount": 110000})
    assert mcp.call("get_compensation")["entries"] == [original]
    removal = mcp.call("remove_compensation", ids=[entry_id])
    mcp.confirm_write("update_compensation", id=entry_id, changes={"amount": 110000})
    mcp.error("remove_compensation", ids=[entry_id], confirm=removal["confirm"])
    assert mcp.call("get_compensation")["entries"] == [original | {"amount": 110000}]
    assert mcp.confirm_write("remove_compensation", ids=[entry_id])["removed"] == 1
    assert mcp.call("get_compensation")["entries"] == []


def test_add_compensation_avoids_legacy_id_collision(mcp, db_session):
    owner = db_session.query(User).one()
    prior = {"id": "mcp-2", "type": "salary", "effective_date": "2021-01-01", "amount": 100000}
    with user_key(owner):
        owner.comp_entries = [prior]
        db_session.commit()
    added, = mcp.call("add_compensation", entries=[{"type": "bonus", "date": "2021-12-01", "amount": 500}])["added"]
    assert added["id"] != prior["id"]
    assert mcp.call("get_compensation")["entries"] == [prior, added]
