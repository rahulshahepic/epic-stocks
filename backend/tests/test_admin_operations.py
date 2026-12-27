import pytest

from scaffold.oauth.models import AdminActionJournal, AdminActionRequest
from scaffold.oauth.scopes import ADMIN_OPERATE, ADMIN_READ
from tests.conftest import register_user
from tests.test_mcp_admin import WRITE, _admin_session, _consent_page, _rpc

OPERATOR = [ADMIN_READ, ADMIN_OPERATE]


@pytest.fixture(autouse=True)
def configure_admin(monkeypatch):
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")


def test_direct_operations_require_separate_consent(client):
    token, limited = _admin_session(client, WRITE)
    assert "admin:operate" in limited("admin_set_email_sender", {}, ok=False)
    tool_names = {t["name"] for t in _rpc(client, token["access_token"], "tools/list")["tools"]}
    assert "admin_set_email_sender" not in tool_names
    page = _consent_page(client, "admin:read admin:operate")
    assert 'value="admin:operate">' in page
    assert 'value="admin:operate" checked' not in page


def test_operator_sets_sender_without_pending_request(client, db_session, monkeypatch):
    monkeypatch.setenv("EMAIL_PROVIDER", "resend")
    monkeypatch.setenv("RESEND_FROM", "noreply@example.com")
    _, call = _admin_session(client, OPERATOR)
    before = call("admin_email_sender")
    assert before["from"] == "noreply@example.com"
    result = call("admin_set_email_sender", {"body": {
        "display_name": "Staging", "email_address": "noreply-staging@example.com",
        "expected_from": before["from"],
    }})
    assert result["result"]["from"] == "Staging <noreply-staging@example.com>"
    assert call("admin_email_sender")["source"] == "admin"
    assert db_session.query(AdminActionRequest).count() == 0
    assert db_session.query(AdminActionJournal).filter_by(action="set_email_sender", via="mcp", outcome="ok").count() == 1


def test_operator_reuses_content_validation_and_existing_browser_reads(client):
    _, call = _admin_session(client, OPERATOR)
    body = {"loan_kind": "interest", "year": 2047, "rate": 0.043}
    assert "Invalid values" in call("admin_create_loan_rate", {"body": {**body, "year": "wrong"}}, ok=False)
    row = call("admin_create_loan_rate", {"body": body})["result"]
    call("admin_update_loan_rate", {"id": row["id"], "body": {"rate": 0.044}})
    assert call("admin_get_content")["result"] == client.get("/api/content").json()
    assert any(r["id"] == row["id"] and r["rate"] == 0.044
               for r in call("admin_get_content")["result"]["loan_rates_all"])
    call("admin_delete_loan_rate", {"id": row["id"]})
    assert all(r["id"] != row["id"] for r in call("admin_get_content")["result"]["loan_rates_all"])


def test_direct_changes_do_not_use_approval_queue(client, db_session):
    _, call = _admin_session(client, OPERATOR)
    result = call("admin_allow_redirect_rule", {"label": "Operator test", "pattern": "https://operator.example/callback"})
    rule = result["result"]["result"]
    assert rule["pattern"] == "https://operator.example/callback"
    assert db_session.query(AdminActionRequest).count() == 0
    assert call("admin_set_redirect_rule_enabled", {"rule_id": rule["id"], "enabled": False})["result"]["enabled"] is False
    assert "admin:reports:sensitive" in call("admin_purge_report_material", {"report_id": 1}, ok=False)


def test_operator_does_not_bypass_self_delete_or_admin_role(client, monkeypatch):
    register_user(client, "member@example.com")
    _, call = _admin_session(client, OPERATOR)
    accounts = call("admin_list_users")["result"]["users"]
    admin_id = next(row["id"] for row in accounts if row["email"] == "admin@example.com")
    assert "Cannot delete yourself" in call("admin_delete_user", {"user_id": admin_id}, ok=False)
    monkeypatch.setenv("ADMIN_EMAIL", "different@example.com")
    assert "revoked" in call("admin_get_content", ok=False)


def test_operator_can_resume_ai_connections_after_token_refresh(client, db_session):
    from scaffold.oauth.models import OAuthGrant
    from scaffold.oauth.settings import mcp_enabled

    tokens, call = _admin_session(client, OPERATOR)
    grant = db_session.query(OAuthGrant).one()
    assert call("admin_set_ai_connections_enabled", {"enabled": False})["result"]["enabled"] is False
    assert not mcp_enabled()
    blocked = client.post("/admin-mcp", headers={"Authorization": f"Bearer {tokens['access_token']}"}, json={
        "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "admin_list_users"},
    })
    assert blocked.status_code == 503
    assert {t["name"] for t in _rpc(client, tokens["access_token"], "tools/list")["tools"]} == {
        "admin_set_ai_connections_enabled",
    }
    refreshed = client.post("/admin-oauth/token", data={
        "grant_type": "refresh_token", "refresh_token": tokens["refresh_token"], "client_id": grant.client_id,
    })
    assert refreshed.status_code == 200
    result = _rpc(client, refreshed.json()["access_token"], "tools/call", {
        "name": "admin_set_ai_connections_enabled", "arguments": {"enabled": True},
    })
    assert not result.get("isError")
    assert mcp_enabled()


def test_operator_replay_during_pause_revokes_recovery_connection(client, db_session):
    from scaffold.oauth.models import OAuthGrant, OAuthRetiredRefresh

    tokens, call = _admin_session(client, OPERATOR)
    assert call("admin_set_ai_connections_enabled", {"enabled": False})["result"]["enabled"] is False
    data = {"grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]}
    refreshed = client.post("/admin-oauth/token", data=data)
    assert refreshed.status_code == 200
    # A replay while paused still goes through the existing admin recovery
    # authorization, then revokes the affected connection rather than minting.
    assert client.post("/admin-oauth/token", data=data).status_code == 400
    assert db_session.query(OAuthGrant).count() == 0
    assert db_session.query(OAuthRetiredRefresh).count() == 0
    assert client.post("/admin-oauth/token", data={
        "grant_type": "refresh_token", "refresh_token": refreshed.json()["refresh_token"],
    }).status_code == 404


def test_direct_fictional_test_user_access_and_revocation(client, db_session):
    _, call = _admin_session(client, OPERATOR)
    granted = call("admin_grant_test_user_access", {"label": "Operator smoke", "scenario": "empty"})
    result = granted["result"]
    assert result["password"]
    user_id = result["result"]["id"]
    assert db_session.query(AdminActionRequest).count() == 0
    assert call("admin_manage_test_user", {"id": user_id, "action": "revoke"})["result"]["applied"]
    listed = call("admin_list_test_users")["test_users"]
    assert next(row for row in listed if row["id"] == user_id)["status"] == "revoked"
    journal = db_session.query(AdminActionJournal).filter_by(action="test_user_access", via="mcp").one()
    assert result["password"] not in (journal.after or "")


def test_backup_tools_use_existing_admin_controls(client, monkeypatch):
    from services import backup_admin

    _, call = _admin_session(client, OPERATOR)
    monkeypatch.setattr(backup_admin, "status", lambda: {"controls_available": True})
    monkeypatch.setattr(backup_admin, "request_run", lambda: {"queued": True})
    assert call("admin_get_backups")["result"]["controls_available"]
    assert call("admin_read_operator_status", {"operation": "get_backups", "parameters": {}}) == call("admin_get_backups")
    assert call("admin_run_backup")["result"]["queued"]
    assert "Confirm" in call("admin_record_backup_restore_test", {"body": {
        "run_id": "20261201T000000Z", "confirmed": False,
    }}, ok=False)


def test_operator_tools_reject_unrecognized_arguments(client):
    from app.mcp.tools import REGISTRY

    _, call = _admin_session(client, OPERATOR)
    for tool in REGISTRY.values():
        if tool.scope == ADMIN_OPERATE and not tool.staging_only:  # Staging probe tested with its own deployment settings.
            assert "Unexpected argument" in call(tool.name, {"unknown": True}, ok=False)


def test_recovery_status_reads_without_card_arguments(client, monkeypatch):
    from services import recovery_admin

    _, call = _admin_session(client, OPERATOR)
    fixture = {"environment": "staging", "controls_available": True}
    monkeypatch.setattr(recovery_admin, "status", lambda: fixture)
    assert call("admin_recovery_status") == fixture
    assert "Unexpected argument" in call("admin_recovery_status", {"railway": True}, ok=False)


def test_operator_notification_uses_explicit_user_and_existing_preferences(client):
    register_user(client, "recipient@example.com")
    _, call = _admin_session(client, OPERATOR)
    accounts = call("admin_list_users", {"q": "recipient@example.com"})["result"]["users"]
    target_id = accounts[0]["id"]
    sent = call("admin_notify_user", {"body": {
        "user_id": target_id, "title": "Test", "body": "A local test only.",
    }})["result"]
    assert sent["push_sent"] == 0
    assert not sent["email_sent"]
    assert "disabled" in sent["email_skipped_reason"]


def test_content_writes_respect_maintenance_mode(client):
    _, call = _admin_session(client, OPERATOR)
    call("admin_set_maintenance", {"active": True})
    try:
        assert "paused during maintenance" in call("admin_create_loan_rate", {"body": {
            "loan_kind": "interest", "year": 2047, "rate": 0.043,
        }}, ok=False)
    finally:
        call("admin_set_maintenance", {"active": False})


def test_operator_rotation_failure_then_retry(client, db_session):
    from cryptography.exceptions import InvalidTag
    from unittest.mock import patch

    _, call = _admin_session(client, OPERATOR)
    with patch("scaffold.rotate_master_key.decrypt_user_key", side_effect=InvalidTag()):
        assert "did not complete" in call("admin_rotate_key", ok=False)
    assert call("admin_get_rotation_status")["result"] == {
        "snapshot_exists": False, "maintenance_active": False,
    }
    result = call("admin_rotate_key")["result"]
    assert result["completed"] and result["steps"][-1] == "done"
    rows = db_session.query(AdminActionJournal).filter_by(action="rotate_key").order_by(AdminActionJournal.id)
    assert [row.outcome for row in rows] == ["failed", "ok"]


def test_operator_reset_revokes_requested_invitation(client, make_client):
    _, call = _admin_session(client, OPERATOR)
    with make_client("owner@example.com") as owner, make_client("guest@example.com") as guest:
        user_id = owner.get("/api/me").json()["id"]
        inv = owner.post("/api/sharing/invite", json={"email": "recipient@example.com"}).json()
        req = {"code": inv["short_code"], "request_access": True, "invitee_account_email": "guest@example.com"}
        assert guest.post("/api/sharing/accept", json=req).json()["status"] == "requested"
        result = call("admin_reset_invitations", {"user_id": user_id})
        assert result["result"] == {"revoked_sent": 1, "access_removed": 0}
        assert owner.get("/api/sharing/sent").json()[0]["status"] == "revoked"
        assert guest.get("/api/me").json()["shared_accounts"] == []


def test_invitation_probe_is_staging_only_and_isolated(client, monkeypatch, db_session):
    import json
    from scaffold.models import Invitation, User
    from tests.test_mcp_admin import _connect_admin

    register_user(client, "admin@example.com")
    monkeypatch.setenv("DOMAIN", "staging.epic-stocks.com")
    monkeypatch.setenv("APP_ENV", "production")
    token = _connect_admin(client, OPERATOR)["access_token"]
    name = "admin_check_invitation_reset"

    def listed():
        return name in {t["name"] for t in _rpc(client, token, "tools/list")["tools"]}

    def call(args, access_token=token):
        return _rpc(client, access_token, "tools/call", {"name": name, "arguments": args})["content"][0]["text"]

    assert not listed()
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("COMMIT_SHA", "fixture-build")
    assert listed()
    assert "Unexpected argument" in call({"user_id": 1})
    before = db_session.query(User).count()
    for _ in range(2):
        assert json.loads(call({})) == {"environment": "staging", "api_build": "fixture-build",
                                        "revoked_sent": 1, "access_removed": 1, "remaining_requests": 0}
    assert db_session.query(User).count() == before
    assert db_session.query(Invitation).count() == 0
    assert "admin:operate" in call({}, _connect_admin(client, WRITE)["access_token"])


@pytest.mark.parametrize("noun,content_key,create,update", [
    ("grant_template", "grant_templates",
     {"year": 2047, "type": "Purchase", "vest_start": "2048-01-01",
      "periods": 4, "exercise_date": "2047-12-31"}, {"periods": 5}),
    ("bonus_variant", "bonus_schedule_variants",
     {"grant_year": 2047, "grant_type": "Bonus", "variant_code": "fixture",
      "periods": 3, "label": "Fictional"}, {"label": "Updated fictional"}),
    ("loan_rate", "loan_rates_all",
     {"loan_kind": "interest", "year": 2047, "rate": 0.04}, {"rate": 0.05}),
    ("loan_refinance", "loan_refinances_all",
     {"chain_kind": "purchase", "grant_year": 2047, "grant_type": "Purchase",
      "date": "2048-01-01", "rate": 0.04, "loan_year": 2048, "due_date": "2050-01-01"},
     {"rate": 0.05}),
])
def test_consolidated_content_operations(client, db_session, noun, content_key, create, update):
    token, call = _admin_session(client, OPERATOR)
    name = "admin_manage_content"
    selector = f"manage_{noun}"

    def manage(args, ok=True):
        return call(name, {"operation": selector, "parameters": args}, ok=ok)
    tools = {t["name"]: t for t in _rpc(client, token["access_token"], "tools/list")["tools"]}
    assert name in tools
    assert f"admin_{selector}" not in tools
    assert selector in tools[name]["inputSchema"]["properties"]["operation"]["enum"]
    assert tools[name]["annotations"]["destructiveHint"]
    assert not tools[name]["annotations"]["idempotentHint"]
    aliases = {f"admin_{action}_{noun}" for action in ("create", "update", "delete")}
    assert not aliases & tools.keys()
    _, limited = _admin_session(client, WRITE)
    assert "admin:operate" in limited(name, {"operation": selector, "parameters": {"action": "create", "body": create}}, ok=False)
    assert "admin:operate" in limited(f"admin_create_{noun}", {"body": create}, ok=False)
    assert "action" in manage({"action": "invented"}, ok=False)
    assert "body" in manage({"action": "create"}, ok=False)
    assert "Unexpected argument" in manage({"action": "create", "id": 1, "body": create}, ok=False)
    assert "Invalid values" in manage({"action": "create", "body": {}}, ok=False)

    def rows():
        result = call("admin_get_content")["result"]
        assert result == client.get("/api/content").json()
        return result[content_key]

    row_id = manage({"action": "create", "body": create})["result"]["id"]
    assert all(next(r for r in rows() if r["id"] == row_id)[k] == v
               for k, v in create.items())
    assert "id" in manage({"action": "update", "body": update}, ok=False)
    manage({"action": "update", "id": row_id, "body": update})
    assert all(next(r for r in rows() if r["id"] == row_id)[k] == v
               for k, v in update.items())
    assert "Unexpected argument" in manage({"action": "delete", "id": row_id, "body": {}}, ok=False)
    manage({"action": "delete", "id": row_id})
    assert all(r["id"] != row_id for r in rows())
    # The old explicit-call names stay usable by hosts with cached schemas.
    old_id = call(f"admin_create_{noun}", {"body": create})["result"]["id"]
    call(f"admin_update_{noun}", {"id": old_id, "body": update})
    call(f"admin_delete_{noun}", {"id": old_id})
    assert all(r["id"] != old_id for r in rows())
    for action in ("create", "update", "delete"):
        assert db_session.query(AdminActionJournal).filter_by(
            action=f"{action}_{noun}", via="mcp", outcome="ok").count() == 2


def test_consolidated_content_writes_respect_maintenance(client):
    _, call = _admin_session(client, OPERATOR)
    call("admin_set_maintenance", {"active": True})
    try:
        assert "paused during maintenance" in call("admin_manage_content", {
            "operation": "manage_loan_rate", "parameters": {
                "action": "create", "body": {"loan_kind": "interest", "year": 2047, "rate": 0.04},
            },
        }, ok=False)
    finally:
        call("admin_set_maintenance", {"active": False})


def test_content_program_and_tax_rate_refusal_retry_shared_with_browser(client):
    _, call = _admin_session(client, OPERATOR)
    before = call("admin_get_content")["result"]
    def settings(body, ok=True):
        return call("admin_update_grant_program_settings", {"body": body}, ok=ok)
    assert "Invalid values" in settings({"dp_min_percent": -0.05, "dp_min_cap": 150}, ok=False)
    assert "Invalid values" in settings({"dp_min_cap": None}, ok=False)
    assert call("admin_get_content")["result"] == before
    settings({"dp_min_percent": 0.05, "dp_min_cap": 150})
    assert client.get("/api/content").json()["grant_program_settings"] == {
        **before["grant_program_settings"], "dp_min_percent": 0.05, "dp_min_cap": 150,
    }
    row = {"loan_kind": "tax", "grant_type": "Free", "year": 2071, "rate": 0.025}
    id = call("admin_create_loan_rate", {"body": row})["result"]["id"]
    assert "already exists" in call("admin_create_loan_rate", {"body": row}, ok=False)
    assert "Invalid values" in call("admin_update_loan_rate", {"id": id, "body": {"rate": None}}, ok=False)
    assert client.get("/api/content").json()["loan_rates"]["tax"]["Free"]["2071"] == 0.025
    call("admin_update_loan_rate", {"id": id, "body": {"rate": 0.035}})
    assert client.get("/api/content").json()["loan_rates"]["tax"]["Free"]["2071"] == 0.035
    call("admin_delete_loan_rate", {"id": id})
    assert "Free" not in client.get("/api/content").json()["loan_rates"]["tax"]
