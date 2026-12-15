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
    assert call("admin_run_backup")["result"]["queued"]
    assert "Confirm" in call("admin_record_backup_restore_test", {"body": {
        "run_id": "20261201T000000Z", "confirmed": False,
    }}, ok=False)


def test_operator_tools_reject_unrecognized_arguments(client):
    from app.mcp.tools import REGISTRY

    _, call = _admin_session(client, OPERATOR)
    for tool in REGISTRY.values():
        if tool.scope == ADMIN_OPERATE:
            assert "Unexpected argument" in call(tool.name, {"unknown": True}, ok=False)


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
