"""The full grouped catalog is useful without expanding any permission."""

import pytest

from app.mcp.admin_groups import GROUPS
from app.mcp.tools import REGISTRY
from scaffold.oauth.models import McpAudit
from tests.test_admin_operations import OPERATOR
from tests.test_mcp_admin import WRITE, _admin_session, _rpc


@pytest.fixture(autouse=True)
def admin(monkeypatch):
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")


def test_group_coverage_schemas_and_annotations():
    original_names = set()
    for name, (_, selectors) in GROUPS.items():
        group = REGISTRY[name]
        advertised = group.describe()
        schema = advertised["inputSchema"]["properties"]
        assert group.discoverable
        assert set(schema["operation"]["enum"]) == set(selectors.split())
        assert set(group.operations) == set(selectors.split())
        assert len(advertised["description"]) <= 1024
        variants = {variant["title"]: variant for variant in schema["parameters"]["anyOf"]}
        for selector, operation in group.operations.items():
            assert operation.name not in original_names
            original_names.add(operation.name)
            assert not REGISTRY[operation.name].discoverable
            assert operation.scope == group.scope
            assert operation.additional_scopes == group.additional_scopes
            assert operation.read_only == group.read_only
            assert not operation.staging_only
            assert not operation.blocking_io or group.blocking_io
            assert not operation.destructive or group.destructive
            assert operation.idempotent or not group.idempotent
            expected = {**operation.input_schema, "description": operation.description, "title": selector}
            assert variants[selector] == expected
    # Old Content Admin CRUD methods are reached through their four wrappers.
    content_legacy = {f"admin_{action}_{noun}" for action in ("create", "update", "delete")
                      for noun in ("grant_template", "bonus_variant", "loan_rate", "loan_refinance")}
    assert {t.name for t in REGISTRY.values() if t.name.startswith("admin_") and not t.discoverable} == original_names | content_legacy


def test_group_routing_scope_denials_validation_and_audit(client, db_session, monkeypatch):
    read_token, read = _admin_session(client)
    args = {"operation": "get_email_announcement", "parameters": {"announcement_id": 999999}}
    assert "not granted" in read("admin_manage_backups", {"operation": "run_backup", "parameters": {}}, ok=False)
    assert "not granted" in read("admin_triage", {"operation": "set_report_status", "parameters": {"report_id": 1, "status": "resolved"}}, ok=False)
    assert "Unexpected argument" in read("admin_read_email_announcements", {**args, "extra": 1}, ok=False)
    assert "Select a listed operation" in read("admin_read_email_announcements", {"operation": "get_email_announcement", "parameters": {}}, ok=False)
    assert "Select a listed operation" in read("admin_read_email_announcements", {"operation": "get_email_announcement", "parameters": {"announcement_id": 1, "extra": 2}}, ok=False)
    for selector in ("admin_delete_user", "delete_user", ["list_email_announcements"], "prepare_review_account"):
        assert "Select a listed operation" in read("admin_read_email_announcements", {"operation": selector, "parameters": {}}, ok=False)
    grouped = read("admin_read_errors", {"operation": "recent_errors", "parameters": {"limit": 10}})
    legacy = read("admin_recent_errors", {"limit": 10})
    timestamps = {"collected_at_utc", "checked_at_utc"}
    assert {k: v for k, v in grouped.items() if k not in timestamps} == {k: v for k, v in legacy.items() if k not in timestamps}
    audits = db_session.query(McpAudit).filter_by(tool="admin_recent_errors").all()
    assert len(audits) == 2
    assert all(a.scope == "admin:read" for a in audits)
    assert read("admin_read_errors", {"operation": "recent_errors", "parameters": {"limit": 500}}, ok=False)
    assert "admin_read_errors" in {t["name"] for t in _rpc(client, read_token["access_token"], "tools/list")["tools"]}
    monkeypatch.setenv("ADMIN_EMAIL", "someone-else@example.com")
    assert "revoked" in read("admin_read_errors", {"operation": "recent_errors", "parameters": {}}, ok=False)


def test_grouped_limited_request_still_waits_for_human_and_operator_can_manage(client):
    _, limited = _admin_session(client, WRITE)
    uri = "https://fictional.example/callback"
    params = {"operation": "request_redirect_rule", "parameters": {"label": "Fictional", "pattern": uri}}
    request = limited("admin_request_redirect_change", params)["request"]
    assert request["status"] == "pending"
    assert client.post("/oauth/register", json={"client_name": "Fictional", "redirect_uris": [uri]}).status_code == 400
    _, operator = _admin_session(client, OPERATOR)
    # Direct operator access does not turn a limited action into a direct one.
    assert operator("admin_request_redirect_change", params)["request"]["id"] == request["id"]
    assert "admin:operate" in limited("admin_manage_redirect_rules", {"operation": "allow_redirect_rule", "parameters": {"label": "Fictional", "pattern": uri}}, ok=False)
    assert client.post(f"/api/admin/mcp/requests/{request['id']}/approve").status_code == 200
    assert client.post("/oauth/register", json={"client_name": "Fictional", "redirect_uris": [uri]}).status_code == 201
    rules = operator("admin_read_ai_connections", {"operation": "ai_connections", "parameters": {}})["redirect_rules"]
    rule = next(row for row in rules if row["pattern"] == uri)
    result = operator("admin_manage_redirect_rules", {"operation": "set_redirect_rule_enabled", "parameters": {"rule_id": rule["id"], "enabled": False}})
    assert not result["result"]["enabled"]


def test_group_cannot_evade_disabled_mcp_recovery(client):
    tokens, call = _admin_session(client, OPERATOR)
    assert not call("admin_set_ai_connections_enabled", {"enabled": False})["result"]["enabled"]
    try:
        assert {t["name"] for t in _rpc(client, tokens["access_token"], "tools/list")["tools"]} == {"admin_set_ai_connections_enabled"}
        response = client.post("/admin-mcp", headers={"Authorization": f"Bearer {tokens['access_token']}"},
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "admin_manage_site_switches", "arguments": {"operation": "set_maintenance", "parameters": {"active": True}}}})
        assert response.status_code == 503
    finally:
        assert call("admin_set_ai_connections_enabled", {"enabled": True})["result"]["enabled"]


def test_full_production_catalog_keeps_staging_actions_out(client, monkeypatch):
    tokens, _ = _admin_session(client, [*OPERATOR, "admin:write", "admin:reports:sensitive"])
    monkeypatch.setenv("APP_ENV", "production")
    names = {t["name"] for t in _rpc(client, tokens["access_token"], "tools/list")["tools"]}
    # One additional model-visible recovery card, plus its two app-only RPCs.
    assert len(names - {"admin_recovery_status", "admin_submit_sealed_recovery_test"}) <= 58
    assert {"admin_show_recovery", "admin_recovery_status", "admin_submit_sealed_recovery_test"} <= names
    assert {"admin_read_infrastructure", "admin_manage_content", "admin_private_report"} <= names
    assert not {"admin_prepare_review_account", "admin_pair_review_browser", "admin_check_invitation_reset"} & names


def test_operator_maintenance_round_trip_keeps_the_same_admin_grant(client, monkeypatch):
    build = "f" * 40
    monkeypatch.setenv("COMMIT_SHA", build)
    _, operator = _admin_session(client, OPERATOR)
    switches = {"operation": "get_site_switches", "parameters": {}}

    def active():
        return operator("admin_read_operator_status", switches)["result"]["maintenance"]["active"]

    assert not active()
    before = client.get("/api/grants").status_code
    assert before != 503
    operator("admin_manage_site_switches", {"operation": "set_maintenance", "parameters": {"active": True}})
    try:
        assert active()
        response = client.get("/api/grants")
        assert response.status_code == 503
        assert "no-store" in response.headers["cache-control"]
        assert operator("admin_deployment_status")["api_build"] == build
    finally:
        operator("admin_manage_site_switches", {"operation": "end_maintenance", "parameters": {}})
    assert not active()
    assert client.get("/api/grants").status_code == before
