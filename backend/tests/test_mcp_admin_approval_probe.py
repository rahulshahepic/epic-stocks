import json

from app.mcp.admin_approval_probe import RESOURCE_URI
from scaffold.models import SystemSettings
from tests.conftest import register_user
from tests.test_mcp_admin import WRITE, _connect_admin, _rpc

START = "admin_start_approval_probe"
APPROVE = "admin_approve_approval_probe"
STATUS = "admin_approval_probe_status"
PRIVATE = "epic-stocks/admin-approval-probe"


def _raw(client, tokens, tool, **args):
    return _rpc(client, tokens["access_token"], "tools/call", {"name": tool, "arguments": args})


def _initialize(client, tokens):
    return _rpc(client, tokens["access_token"], "initialize", {"protocolVersion": "2025-06-18"})


def _stage(client, monkeypatch):
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")
    register_user(client, "admin@example.com")
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("DOMAIN", "staging.epic-stocks.com")


def _connection(client, scopes=WRITE):
    tokens = _connect_admin(client, scopes)

    def call(tool, args, *, ok=True):
        result = _raw(client, tokens, tool, **args)
        assert bool(result.get("isError")) is (not ok), result
        body = result["content"][0]["text"]
        return json.loads(body) if ok else body

    return tokens, call


def test_probe_resources_are_staging_admin_only(client, monkeypatch):
    _stage(client, monkeypatch)
    limited, _ = _connection(client, None)
    assert _rpc(client, limited["access_token"], "resources/list") == {"resources": []}
    assert "resources" not in _initialize(client, limited)["capabilities"]

    tokens, _ = _connection(client)
    tools = {tool["name"]: tool for tool in _rpc(client, tokens["access_token"], "tools/list")["tools"]}
    assert tools[START]["_meta"]["ui"]["resourceUri"] == RESOURCE_URI
    assert tools[APPROVE]["_meta"]["ui"]["visibility"] == ["app"]
    assert "resources" in _initialize(client, tokens)["capabilities"]
    assert {r["uri"] for r in _rpc(client, tokens["access_token"], "resources/list")["resources"]} == {RESOURCE_URI}
    app = _rpc(client, tokens["access_token"], "resources/read", {"uri": RESOURCE_URI})["contents"][0]
    assert app["mimeType"] == "text/html;profile=mcp-app"
    assert "Approve test" in app["text"]
    assert app["_meta"]["ui"]["csp"] == {"connectDomains": [], "resourceDomains": []}

    monkeypatch.setenv("APP_ENV", "production")
    assert "resources" not in _initialize(client, tokens)["capabilities"]
    assert _rpc(client, tokens["access_token"], "resources/list") == {"resources": []}
    assert START not in {tool["name"] for tool in _rpc(client, tokens["access_token"], "tools/list")["tools"]}
    response = client.post("/admin-mcp", headers={"Authorization": f"Bearer {tokens['access_token']}"}, json={
        "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": START},
    })
    assert "Unknown tool" in response.json()["error"]["message"]


def test_probe_separates_marker_and_requires_single_use_widget_proof(client, db_session, monkeypatch):
    _stage(client, monkeypatch)
    tokens, call = _connection(client)
    result = _raw(client, tokens, START)
    public = result["structuredContent"]
    private = result["_meta"][PRIVATE]
    assert public == json.loads(result["content"][0]["text"])
    run_id = public["run_id"]
    assert private["run_id"] == run_id
    visible = json.dumps({k: v for k, v in result.items() if k != "_meta"})
    assert public["public_marker"] in visible
    assert private["private_marker"] not in visible
    proof = private["approval_proof"]
    assert proof not in visible
    persisted = db_session.query(SystemSettings).filter(SystemSettings.key.like("staging_admin_approval_probe:%")).one()
    assert proof not in persisted.value and private["private_marker"] not in persisted.value

    args = {"run_id": run_id}
    assert call(STATUS, args)["status"] == "pending"
    assert "proof is required" in call(APPROVE, {**args, "confirm": True}, ok=False)
    assert "proof is invalid" in call(APPROVE, {**args, "approval_proof": "0" * 64}, ok=False)
    assert "No matching" in call(APPROVE, {"run_id": "0" * 24, "approval_proof": proof}, ok=False)
    _, other = _connection(client)
    assert "No matching" in other(APPROVE, {**args, "approval_proof": proof}, ok=False)
    assert call(STATUS, args)["status"] == "pending"
    assert call(APPROVE, {**args, "approval_proof": proof})["status"] == "approved"
    assert call(STATUS, args)["status"] == "approved"
    assert "already been approved" in call(APPROVE, {**args, "approval_proof": proof}, ok=False)


def test_starting_new_probe_replaces_previous_and_approval_expires(client, monkeypatch):
    _stage(client, monkeypatch)
    tokens, call = _connection(client)
    first = _raw(client, tokens, START)["_meta"][PRIVATE]
    second = _raw(client, tokens, START)["_meta"][PRIVATE]
    assert "No matching" in call(STATUS, {"run_id": first["run_id"]}, ok=False)
    monkeypatch.setattr("app.mcp.admin_approval_probe._CODE_LIFETIME", -1)
    expired = _raw(client, tokens, START)["_meta"][PRIVATE]
    assert "No matching" in call(STATUS, {"run_id": second["run_id"]}, ok=False)
    assert call(STATUS, {"run_id": expired["run_id"]})["status"] == "expired"
    assert "expired" in call(APPROVE, {
        "run_id": expired["run_id"], "approval_proof": expired["approval_proof"],
    }, ok=False)
