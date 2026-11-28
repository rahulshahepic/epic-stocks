from email.utils import getaddresses

import pytest

from scaffold.email_sender import send_email
from scaffold.oauth.models import AdminActionJournal
from tests.conftest import register_user
from tests.test_mcp_admin import WRITE, _admin_session


LEGACY = "Equity (Staging) <noreply@example.com>"
STAGING = {"display_name": "Epic Stocks (Staging)", "email_address": "noreply-staging@example.com"}
NEW_FROM = '"Epic Stocks (Staging)" <noreply-staging@example.com>'


@pytest.fixture(autouse=True)
def resend_post(monkeypatch):
    from unittest.mock import Mock

    post = Mock()
    monkeypatch.setattr("scaffold.providers.email.resend.httpx.post", post)
    return post


def _configure(monkeypatch):
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")
    monkeypatch.setenv("RESEND_API_KEY", "re_test_only")
    monkeypatch.setenv("RESEND_FROM", LEGACY)


def test_browser_saves_sender_used_by_outgoing_mail(client, db_session, monkeypatch, resend_post):
    _configure(monkeypatch)
    path = "/api/admin/email-sender"
    assert client.get(path).status_code == 401
    register_user(client, "member@example.com")
    assert client.put(path, json={**STAGING, "expected_from": LEGACY}).status_code == 403
    assert client.get("/api/config").json()["resend_from"] == ""
    register_user(client, "admin@example.com")
    status = client.get(path).json()
    assert status["source"] == "deployment"
    assert status["display_name"] == "Equity (Staging)"
    invalid = {**STAGING, "display_name": "Sender\r\nBcc: member@example.com", "expected_from": LEGACY}
    assert client.put(path, json=invalid).status_code == 400

    saved = client.put(path, json={**STAGING, "expected_from": LEGACY})
    assert saved.status_code == 200
    assert saved.json()["from"] == NEW_FROM
    assert saved.json()["source"] == "admin"
    assert saved.json()["display_name"] == STAGING["display_name"]
    assert getaddresses([NEW_FROM]) == [(STAGING["display_name"], STAGING["email_address"])]
    assert "re_test_only" not in saved.text
    assert client.get("/api/config").json()["resend_from"] == NEW_FROM

    monkeypatch.delenv("RESEND_FROM")
    assert send_email("recipient@example.com", "Test", "Test message")
    assert resend_post.call_args.kwargs["json"]["from"] == NEW_FROM
    outcomes = db_session.query(AdminActionJournal).filter_by(action="set_email_sender", via="browser")
    assert {entry.outcome for entry in outcomes} == {"ok", "failed"}


def test_admin_mcp_reads_and_changes_sender_only_after_approval(client, monkeypatch):
    _configure(monkeypatch)
    monkeypatch.setenv("APP_ENV", "staging")
    _, read_only = _admin_session(client, ["admin:read"])
    assert read_only("admin_email_sender")["from"] == LEGACY
    read_only("admin_request_email_sender", STAGING, ok=False)

    _, call = _admin_session(client, WRITE)
    request = call("admin_request_email_sender", STAGING)["request"]
    assert request["status"] == "pending" and NEW_FROM in request["description"]
    assert call("admin_email_sender")["from"] == LEGACY
    approved = client.post(f"/api/admin/mcp/requests/{request['id']}/approve")
    assert approved.status_code == 200
    status = call("admin_email_sender")
    assert status["from"] == NEW_FROM
    assert status["environment"] == "staging"


def test_stale_sender_request_cannot_overwrite_newer_browser_save(client, monkeypatch):
    _configure(monkeypatch)
    _, call = _admin_session(client, WRITE)
    request = call("admin_request_email_sender", STAGING)["request"]
    update = {**STAGING, "display_name": "Staging Mail", "expected_from": LEGACY}
    assert client.put("/api/admin/email-sender", json=update).status_code == 200
    assert client.put("/api/admin/email-sender", json={**STAGING, "expected_from": LEGACY}).status_code == 409
    client.post(f"/api/admin/mcp/requests/{request['id']}/approve")
    assert call("admin_email_sender")["from"] == "Staging Mail <noreply-staging@example.com>"


def test_smtp_is_reported_and_cannot_be_changed_by_resend_controls(client, monkeypatch):
    _configure(monkeypatch)
    monkeypatch.setenv("EMAIL_PROVIDER", "smtp")
    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_FROM", "smtp@example.com")
    register_user(client, "admin@example.com")
    path = "/api/admin/email-sender"
    status = client.get(path).json()
    assert (status["provider"], status["from"], status["configured"]) == ("smtp", "smtp@example.com", True)
    assert client.put(path, json={**STAGING, "expected_from": "smtp@example.com"}).status_code == 400


def test_display_names_with_commas_describe_one_mailbox():
    from scaffold.email_settings import validate_sender

    sender = validate_sender("Epic Stocks, Inc.", "noreply@example.com")
    assert getaddresses([sender]) == [("Epic Stocks, Inc.", "noreply@example.com")]
