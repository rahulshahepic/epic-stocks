from datetime import timedelta
from io import StringIO
from pathlib import Path
import re
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import pytest

from scaffold import email_announcements as announcements
from scaffold.email_sender import send_email as real_send_email
from scaffold.models import BlockedEmail, EmailPreference, User
from scaffold.oauth.models import AdminActionJournal, AdminActionRequest
from scaffold.oauth.scopes import ADMIN_OPERATE, ADMIN_READ
from tests.conftest import register_user
from tests.test_mcp_admin import WRITE, _admin_session

URL = "/api/admin/email-announcements"
PREF = "/api/notifications/announcements"
DRAFT = {"subject": "Help improve the importer", "body": "What got in your way?\n\nThanks,\nRahul"}


@pytest.fixture(autouse=True)
def configure_email(monkeypatch):
    monkeypatch.setenv("ADMIN_EMAIL", "admin@example.com")
    monkeypatch.setenv("APP_ENV", "local")
    monkeypatch.setenv("APP_URL", "https://example.com")
    monkeypatch.setenv("EMAIL_PROVIDER", "resend")
    monkeypatch.setenv("RESEND_API_KEY", "re_test_only")
    monkeypatch.setenv("RESEND_FROM", "Epic Stocks <noreply@example.com>")
    monkeypatch.setattr("scaffold.routers.auth_router._notify_admin_new_user", lambda *_: None)
    send = Mock(return_value=True)
    monkeypatch.setattr("scaffold.email_sender.send_email", send)
    return send


def _user(client, email, enabled=True, *, notices=True):
    register_user(client, email)
    assert client.get(PREF).json() == {"enabled": True}
    assert client.put("/api/notifications/email", params={"enabled": enabled}).json()["enabled"] is enabled
    if not notices:
        assert client.put(PREF, params={"enabled": False}).json() == {"enabled": False}


def test_browser_approval_dispatches_only_the_previewed_eligible_audience(client, db_session, configure_email):
    assert client.post(URL, json=DRAFT).status_code == 401
    _user(client, "stay@example.com")
    assert client.post(URL, json=DRAFT).status_code == 403
    _user(client, "leave@example.com")
    _user(client, "disable-email@example.com")
    _user(client, "never@example.com", False)
    _user(client, "no-notices@example.com", notices=False)
    _user(client, "blocked@example.com")
    db_session.add(BlockedEmail(email="blocked@example.com"))
    db_session.commit()
    _user(client, "synthetic@example.com")
    db_session.query(User).filter_by(email="synthetic@example.com").update({"is_synthetic": True})
    db_session.commit()
    register_user(client, "admin@example.com")
    assert client.post(URL, json={**DRAFT, "subject": "Hello\r\nBcc: X"}).status_code == 400
    draft = client.post(URL, json=DRAFT).json()
    assert draft["recipient_count"] == 3
    assert draft["status"] == "draft" and draft["body"] == DRAFT["body"]
    assert not announcements.dispatch(db_session, pause=0)
    configure_email.assert_not_called()
    assert client.post(f"{URL}/{draft['id']}/test", json={}).json() == {"accepted": True}
    assert configure_email.call_args.args[:2] == ("admin@example.com", f"[Test] {DRAFT['subject']}")

    _user(client, "late@example.com")
    register_user(client, "leave@example.com")
    assert client.put(PREF, params={"enabled": False}).status_code == 200
    register_user(client, "disable-email@example.com")
    assert client.put("/api/notifications/email", params={"enabled": False}).status_code == 200
    register_user(client, "admin@example.com")
    approve = f"{URL}/{draft['id']}/approve"
    response = client.post(approve, json={"expected_round": 0})
    assert response.status_code == 200, response.text
    assert response.json()["counts"]["pending"] == 3
    assert client.post(approve, json={"expected_round": 0}).status_code == 400
    assert announcements.dispatch(db_session, pause=0)
    assert not announcements.dispatch(db_session, pause=0)
    assert configure_email.call_count == 2
    to, subject, message = configure_email.call_args.args
    assert (to, subject) == ("stay@example.com", DRAFT["subject"])
    assert message.startswith(DRAFT["body"])
    headers = configure_email.call_args.kwargs["headers"]
    assert headers["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    params = {k: v[0] for k, v in parse_qs(urlsplit(headers["List-Unsubscribe"].strip("<>")).query).items()}
    assert params["type"] == "announcement"
    final = client.get(f"{URL}/{draft['id']}").json()
    assert (final["status"], final["counts"]["accepted"], final["counts"]["skipped"]) == ("complete", 1, 2)

    user = db_session.query(User).filter_by(email=to).one()
    db_session.query(EmailPreference).filter_by(user_id=user.id).update({"enabled": 1})
    db_session.commit()
    assert client.get("/api/unsubscribe", params=params).json()["already_unsubscribed"] is False
    assert client.post("/api/unsubscribe/one-click", params=params).status_code == 200
    assert client.get("/api/unsubscribe", params=params).json()["already_unsubscribed"] is True
    db_session.expire_all()
    assert user.announcement_email_enabled is False
    assert db_session.query(EmailPreference).filter_by(user_id=user.id).one().enabled == 1
    journal = db_session.query(AdminActionJournal).filter_by(target_type="email_announcement").all()
    assert {"create_email_announcement", "test_email_announcement", "approve_send_email_announcement"} <= {
        row.action for row in journal
    }
    assert all(DRAFT["body"] not in (row.after or "") for row in journal)
    accepted = db_session.query(announcements.RECIPIENT).filter_by(status="accepted").one()
    from scaffold.user_deletion import delete_user

    delete_user(db_session, user.id)
    db_session.commit()
    assert accepted.user_id is None and accepted.email_fingerprint is None
    assert accepted.status == "accepted"


def test_failed_retry_does_not_resend_an_accepted_or_ambiguous_delivery(client, db_session, configure_email):
    for address in ("accepted@example.com", "failed@example.com", "uncertain@example.com"):
        _user(client, address)
    register_user(client, "admin@example.com")
    row = client.post(URL, json=DRAFT).json()
    approve = f"{URL}/{row['id']}/approve"
    assert client.post(approve, json={"expected_round": 0}).status_code == 200
    configure_email.side_effect = [True, False, TimeoutError()]
    assert announcements.dispatch(db_session, pause=0)
    result = client.get(f"{URL}/{row['id']}").json()
    counts = result["counts"]
    assert (counts["accepted"], counts["failed"], counts["uncertain"]) == (1, 1, 1)
    assert [(item["email"], item["status"]) for item in result["delivery_issues"]] == [
        ("uncertain@example.com", "uncertain"), ("failed@example.com", "failed"),
    ]
    assert client.post(approve, json={"retry": True, "expected_round": 1}).json()["counts"]["pending"] == 1
    configure_email.side_effect = [False]
    assert announcements.dispatch(db_session, pause=0)
    assert [call.args[0] for call in configure_email.call_args_list] == [
        "accepted@example.com", "failed@example.com", "uncertain@example.com", "failed@example.com",
    ]
    stale = client.post(approve, json={"retry": True, "expected_round": 1})
    assert stale.status_code == 400 and "Refresh the preview" in stale.json()["detail"]
    assert not announcements.dispatch(db_session, pause=0)
    refreshed = client.get(f"{URL}/{row['id']}").json()
    assert refreshed["send_round"] == 2
    assert client.post(approve, json={"retry": True, "expected_round": 2}).json()["counts"]["pending"] == 1


def test_mcp_draft_and_send_request_are_bound_and_need_approval(client, db_session, configure_email, monkeypatch):
    push = Mock(return_value=["push"])
    monkeypatch.setattr("scaffold.oauth.approval_delivery.deliver", push)
    _user(client, "only@example.com")
    _, call = _admin_session(client, WRITE)
    draft = call("admin_draft_email_announcement", {**DRAFT, "recipient_email": "only@example.com"})["announcement"]
    assert draft["recipient_count"] == 1 and draft["recipient_email"] == "only@example.com"
    request = call("admin_request_email_announcement", {"announcement_id": draft["id"]})["request"]
    assert request["status"] == "pending"
    assert request["proposed"]["body"] == DRAFT["body"]
    assert not announcements.dispatch(db_session, pause=0)
    configure_email.assert_not_called()
    code = re.search(r"Code: (\d{4}) (\d{4})", push.call_args.args[3])
    assert code
    assert "Code:" not in push.call_args.kwargs["email_body"]
    response = call("admin_approve_request", {"request_id": request["id"], "code": "".join(code.groups())})
    assert response["request"]["status"] == "approved"
    status = call("admin_get_email_announcement", {"announcement_id": draft["id"]})["announcement"]
    assert status["counts"]["pending"] == 1
    assert announcements.dispatch(db_session, pause=0)
    assert call("admin_list_email_announcements")["announcements"][0]["counts"]["accepted"] == 1


def test_mcp_operator_confirms_saved_announcement_without_push(client, db_session, configure_email, monkeypatch):
    push = Mock()
    monkeypatch.setattr("scaffold.oauth.approval_delivery.deliver", push)
    address = "only@example.com"
    _user(client, address)
    _, limited = _admin_session(client, WRITE)
    draft = limited("admin_draft_email_announcement", {**DRAFT, "recipient_email": address})["announcement"]
    args = {"announcement_id": draft["id"], "expected_round": draft["send_round"]}
    tool = "admin_confirm_email_announcement"
    assert "admin:operate" in limited(tool, {**args, "confirm": True}, ok=False)

    _, call = _admin_session(client, [ADMIN_READ, ADMIN_OPERATE])
    assert "confirm is required" in call(tool, args, ok=False)
    assert "confirm=true" in call(tool, {**args, "confirm": False}, ok=False)
    assert "confirm must be true or false" in call(tool, {**args, "confirm": "true"}, ok=False)
    assert "Refresh the preview" in call(tool, {**args, "expected_round": 1, "confirm": True}, ok=False)
    assert not announcements.dispatch(db_session, pause=0)
    configure_email.assert_not_called()

    approved = call(tool, {**args, "confirm": True})
    assert approved["result"]["outcome"] == "Email announcement queued"
    assert "Refresh the preview" in call(tool, {**args, "confirm": True}, ok=False)
    assert db_session.query(AdminActionRequest).count() == 0
    push.assert_not_called()
    configure_email.assert_not_called()

    configure_email.return_value = False
    assert announcements.dispatch(db_session, pause=0)
    preview = call("admin_get_email_announcement", {"announcement_id": draft["id"]})["announcement"]
    assert preview["counts"]["failed"] == 1
    call(tool, {**args, "retry": True, "expected_round": preview["send_round"], "confirm": True})
    configure_email.return_value = True
    assert announcements.dispatch(db_session, pause=0)
    final = call("admin_get_email_announcement", {"announcement_id": draft["id"]})["announcement"]
    assert final["counts"]["accepted"] == 1
    assert [entry.args[0] for entry in configure_email.call_args_list] == [address, address]
    push.assert_not_called()
    assert db_session.query(AdminActionJournal).filter_by(
        action="send_email_announcement", via="mcp", outcome="ok",
    ).count() == 2


def test_staging_does_not_queue_live_deliveries_and_interrupted_claims_are_not_retried(
    client, db_session, monkeypatch, configure_email,
):
    _user(client, "person@example.com")
    register_user(client, "admin@example.com")
    monkeypatch.setenv("APP_ENV", "staging")
    row = client.post(URL, json=DRAFT).json()
    assert "Staging" in row["delivery_problem"]
    url = f"{URL}/{row['id']}/approve"
    assert client.post(url, json={"expected_round": 0}).status_code == 400
    assert not announcements.dispatch(db_session, pause=0)
    monkeypatch.setenv("APP_ENV", "production")
    assert client.post(url, json={"expected_round": 0}).status_code == 200
    recipient = db_session.query(announcements.RECIPIENT).one()
    recipient.status = announcements.SENDING
    recipient.claimed_at = announcements._now() - timedelta(minutes=20)
    db_session.commit()
    assert announcements.dispatch(db_session, pause=0)
    assert client.get(f"{URL}/{row['id']}").json()["counts"]["uncertain"] == 1
    assert client.post(url, json={"retry": True, "expected_round": 1}).status_code == 400
    configure_email.assert_not_called()


def test_announcement_migration_compiles_for_postgresql_and_opts_out_existing_users():
    from alembic.config import Config
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from alembic.script import ScriptDirectory
    from sqlalchemy import create_engine, inspect

    config = Config(Path(__file__).parents[1] / "alembic.ini")
    migration = ScriptDirectory.from_config(config).get_revision("f8b4e2c9015d").module
    sql = StringIO()
    with Operations.context(MigrationContext.configure(
        dialect_name="postgresql", opts={"as_sql": True, "output_buffer": sql},
    )):
        migration.upgrade()
    assert "announcement_id INTEGER NOT NULL" in sql.getvalue()
    assert "FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE SET NULL" in sql.getvalue()

    with create_engine("sqlite://").begin() as db:
        db.exec_driver_sql("CREATE TABLE users (id INTEGER PRIMARY KEY)")
        db.exec_driver_sql("INSERT INTO users VALUES (1)")
        with Operations.context(MigrationContext.configure(db)):
            migration.upgrade()
        assert db.exec_driver_sql("SELECT announcement_email_enabled FROM users").scalar_one() == 0
        assert set(inspect(db).get_table_names()) == {"users", "email_announcements", "email_announcement_recipients"}
        with Operations.context(MigrationContext.configure(db)):
            migration.downgrade()
        assert inspect(db).get_table_names() == ["users"]


def test_notice_unsubscribe_link_can_disable_all_notification_email(client, db_session):
    from scaffold.email_sender import generate_unsubscribe_token

    email = "member@example.com"
    _user(client, "legacy@example.com")
    legacy = db_session.query(User).filter_by(email="legacy@example.com").one()
    legacy.email = "Member@example.com"
    db_session.commit()
    _user(client, email)
    params = {"email": email, "type": "announcement", "token": generate_unsubscribe_token(email, "announcement")}
    assert client.get("/api/unsubscribe", params=params).json()["email_notifications_enabled"] is True
    assert client.post("/api/unsubscribe", json={**params, "all_notifications": True}).status_code == 200
    assert client.get("/api/notifications/email").json()["enabled"] is False
    db_session.expire_all()
    assert legacy.email_preference.enabled == 0
    assert client.get(PREF).json()["enabled"] is True
    assert client.get("/api/unsubscribe", params=params).json()["email_notifications_enabled"] is False
    assert client.put("/api/notifications/email", params={"enabled": True}).status_code == 200
    assert client.post("/api/unsubscribe", json=params).status_code == 200
    assert client.get("/api/notifications/email").json()["enabled"] is True
    assert client.get(PREF).json()["enabled"] is False
    invite = {**params, "type": "invite", "token": generate_unsubscribe_token(email, "invite")}
    assert client.post("/api/unsubscribe", json={**invite, "all_notifications": True}).status_code == 400


def test_notices_migration_defaults_on_for_existing_and_new_users():
    from alembic.config import Config
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from alembic.script import ScriptDirectory
    from sqlalchemy import create_engine

    config = Config(Path(__file__).parents[1] / "alembic.ini")
    migration = ScriptDirectory.from_config(config).get_revision("a2e8c6f9041b").module
    with create_engine("sqlite://").begin() as db:
        db.exec_driver_sql("CREATE TABLE users (id INTEGER PRIMARY KEY, announcement_email_enabled BOOLEAN NOT NULL DEFAULT 0)")
        db.exec_driver_sql("CREATE TABLE email_announcement_recipients (user_id INTEGER)")
        db.exec_driver_sql("INSERT INTO users (id) VALUES (1), (2)")
        db.exec_driver_sql("INSERT INTO email_announcement_recipients (user_id) VALUES (2), (NULL)")
        with Operations.context(MigrationContext.configure(db)):
            migration.upgrade()
        db.exec_driver_sql("INSERT INTO users (id) VALUES (3)")
        assert db.exec_driver_sql("SELECT announcement_email_enabled FROM users ORDER BY id").scalars().all() == [1, 0, 1]


@pytest.mark.parametrize("provider,problem,expected", [
    ("resend", 422, "failed"),
    ("resend", 408, "uncertain"),
    ("resend", 409, "uncertain"),
    ("resend", 503, "uncertain"),
    ("smtp", "rejected", "failed"),
    ("smtp", "disconnect", "uncertain"),
])
def test_provider_retry_only_after_definite_rejection(client, db_session, monkeypatch, provider, problem, expected):
    import smtplib
    from unittest.mock import MagicMock

    import httpx

    monkeypatch.setenv("EMAIL_PROVIDER", provider)
    monkeypatch.setenv("SMTP_HOST", "smtp.example.test")
    monkeypatch.setenv("SMTP_FROM", "sender@example.com")
    recipient = "recipient@example.com"
    _user(client, recipient)
    _user(client, "optout@example.com", notices=False)
    register_user(client, "admin@example.com")
    row = client.post(URL, json=DRAFT).json()
    assert row["recipient_count"] == 1
    path = f"{URL}/{row['id']}"
    assert client.post(path + "/approve", json={"expected_round": 0}).status_code == 200

    deliveries = []

    def post(url, *, json, **kwargs):
        deliveries.extend(json["to"])
        assert json["headers"]["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
        status = problem if len(deliveries) == 1 else 200
        return httpx.Response(status, request=httpx.Request("POST", url))

    def sendmail(sender, recipients, message):
        deliveries.extend(recipients)
        assert "List-Unsubscribe-Post: List-Unsubscribe=One-Click" in message
        if len(deliveries) == 1:
            if problem == "rejected":
                raise smtplib.SMTPDataError(550, b"Rejected")
            raise smtplib.SMTPServerDisconnected()

    smtp = MagicMock()
    smtp.return_value.__enter__.return_value.sendmail.side_effect = sendmail
    monkeypatch.setattr(smtplib, "SMTP", smtp)
    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr("scaffold.email_sender.send_email", real_send_email)
    assert announcements.dispatch(db_session, pause=0)
    first = client.get(path).json()
    assert first["counts"][expected] == 1 and first["counts"]["accepted"] == 0
    retry = client.post(path + "/approve", json={"retry": True, "expected_round": 1})
    if expected == "failed":
        assert retry.status_code == 200
        assert announcements.dispatch(db_session, pause=0)
        assert client.get(path).json()["counts"]["accepted"] == 1
        assert deliveries == [recipient, recipient]
    else:
        assert retry.status_code == 400
        assert client.get(path).json()["counts"]["uncertain"] == 1
        assert deliveries == [recipient]
    assert not announcements.dispatch(db_session, pause=0)


@pytest.mark.parametrize("change", ["blocked", "address", "opt_out", "synthetic"])
def test_retry_rechecks_recipient_and_hides_replacement_address(client, db_session, configure_email, change):
    address = "original@example.com"
    _user(client, address)
    register_user(client, "admin@example.com")
    draft = client.post(URL, json={**DRAFT, "recipient_email": address}).json()
    path = f"{URL}/{draft['id']}"
    assert client.post(f"{path}/approve", json={"expected_round": 0}).status_code == 200
    configure_email.return_value = False
    assert announcements.dispatch(db_session, pause=0)
    failed = client.get(path).json()
    assert failed["counts"]["failed"] == 1
    assert failed["delivery_issues"][0]["email"] == address
    assert client.post(f"{path}/approve", json={"retry": True, "expected_round": 1}).status_code == 200

    if change == "blocked":
        db_session.add(BlockedEmail(email=address))
    elif change == "address":
        db_session.query(User).filter_by(email=address).update({"email": "replacement@example.com"})
    elif change == "opt_out":
        register_user(client, address)
        assert client.put(PREF, params={"enabled": False}).json() == {"enabled": False}
        register_user(client, "admin@example.com")
    else:
        db_session.query(User).filter_by(email=address).update({"is_synthetic": True})
    db_session.commit()

    configure_email.return_value = True
    assert announcements.dispatch(db_session, pause=0)
    final = client.get(path).json()
    assert final["status"] == "complete" and final["counts"]["skipped"] == 1
    assert final["delivery_issues"] == []
    if change == "address":
        assert final["recipient_email"] is None
    assert client.post(f"{path}/approve", json={"retry": True, "expected_round": 2}).status_code == 400
    configure_email.assert_called_once()
    assert configure_email.call_args.args[0] == address


def test_sender_change_stops_draft_and_queued_delivery_until_restored(client, db_session, configure_email):
    _user(client, "reader@example.com")
    register_user(client, "admin@example.com")
    draft = client.post(URL, json=DRAFT).json()
    path = f"{URL}/{draft['id']}"
    sender = "/api/admin/email-sender"
    original = client.get(sender).json()
    change = {"display_name": "Other", "email_address": "other@example.com", "expected_from": draft["from"]}
    assert client.put(sender, json=change).status_code == 200
    assert "sender changed" in client.get(path).json()["delivery_problem"]
    assert client.post(f"{path}/test", json={}).status_code == 400
    assert client.post(f"{path}/approve", json={"expected_round": 0}).status_code == 400
    assert client.get(path).json()["send_round"] == 0
    restore = {key: original[key] for key in ("display_name", "email_address")}
    restore["expected_from"] = client.get(sender).json()["from"]
    assert client.put(sender, json=restore).json()["from"] == draft["from"]
    assert client.post(f"{path}/approve", json={"expected_round": 0}).status_code == 200
    assert client.put(sender, json=change).status_code == 200
    assert announcements.dispatch(db_session, pause=0)
    assert client.get(path).json()["counts"]["failed"] == 1
    retry = {"retry": True, "expected_round": 1}
    assert client.post(f"{path}/approve", json=retry).status_code == 400
    configure_email.assert_not_called()

    assert client.put(sender, json=restore).json()["from"] == draft["from"]
    assert client.post(f"{path}/approve", json=retry).status_code == 200
    assert announcements.dispatch(db_session, pause=0)
    assert client.get(path).json()["counts"]["accepted"] == 1
    configure_email.assert_called_once()
    assert configure_email.call_args.kwargs["expected_from"] == draft["from"]


@pytest.mark.parametrize("action,status", [("cancel", "cancelled"), ("reject", "rejected")])
def test_closed_announcement_request_cannot_be_approved(client, db_session, configure_email, monkeypatch, action, status):
    push = Mock(return_value=["push"])
    monkeypatch.setattr("scaffold.oauth.approval_delivery.deliver", push)
    _user(client, "reader@example.com")
    _, call = _admin_session(client, WRITE)
    draft = call("admin_draft_email_announcement", DRAFT)["announcement"]
    args = {"announcement_id": draft["id"]}
    request = call("admin_request_email_announcement", args)["request"]
    code = re.search(r"Code: (\d{4}) (\d{4})", push.call_args.args[3])
    assert code
    target = {"request_id": request["id"]}
    assert call(f"admin_{action}_request", target)["request"]["status"] == status
    assert status in call("admin_approve_request", {**target, "code": "".join(code.groups())}, ok=False)
    current = call("admin_get_email_announcement", args)["announcement"]
    assert current["status"] == "draft" and current["send_round"] == 0
    assert not announcements.dispatch(db_session, pause=0)
    configure_email.assert_not_called()
