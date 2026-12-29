"""Exercise the timer through real email and web push adapters with isolated I/O."""
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import httpx
import pytest

import scheduled_jobs as jobs
from scaffold import notifications
from scaffold.models import Price, PushSubscription, SystemSettings, User
from tests.conftest import push_transport, register_user, user_key
from tests.test_push import _real_subscriber_keys, _real_vapid_private_key

NOW = datetime(2026, 3, 20, 7, tzinfo=timezone.utc)
DONE = "scheduled:notifications:last_completed"


@pytest.fixture(autouse=True)
def notifications_only(monkeypatch):
    monkeypatch.setattr(jobs, "_JOBS", tuple(job for job in jobs._JOBS if job[0] == "notifications"))
    monkeypatch.setenv("EMAIL_PROVIDER", "resend")
    monkeypatch.delenv("RESEND_API_KEY", raising=False)


def account(client, address, *, email=True, push=False):
    register_user(client, address)
    assert client.put(f"/api/notifications/email?enabled={str(email).lower()}", json={}).is_success
    assert client.post("/api/prices", json={
        "effective_date": "2026-01-01", "price": 100, "is_estimate": True,
    }).status_code == 201
    if push:
        key, auth = _real_subscriber_keys()
        assert client.post("/api/push/subscribe", json={
            "endpoint": "https://push.example.com/send/test",
            "keys": {"p256dh": key, "auth": auth},
        }).status_code == 201


def check_delivery(db, address, expected):
    db.expire_all()
    user = db.query(User).filter_by(email=address).one()
    assert (user.last_notified_at is not None) == expected
    with user_key(user):
        price = db.query(Price).filter_by(user_id=user.id).one()
        assert (price.announcement_notified_at is not None) == expected


@pytest.mark.parametrize("provider,failure", [
    ("smtp", "timeout"), ("smtp", "temporary_reply"),
    ("resend", "timeout"), ("resend", "throttled"),
])
def test_retry_only_undelivered_recipients(client, db_session, monkeypatch, provider, failure):
    from smtplib import SMTPRecipientsRefused

    for name in ("one", "two", "three"):
        account(client, f"{name}@example.com")
    attempts = []

    def record_attempt(address):
        attempts.append(address)
        failed = len(attempts) == 2
        if failed and failure == "timeout":
            raise TimeoutError("simulated outage")
        if failed and failure == "temporary_reply":
            raise SMTPRecipientsRefused({address: (450, b"mailbox temporarily unavailable")})
        return failed

    monkeypatch.setenv("EMAIL_PROVIDER", provider)
    if provider == "smtp":
        monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
        monkeypatch.setenv("SMTP_FROM", "test@example.com")
        smtp = MagicMock()
        monkeypatch.setattr("smtplib.SMTP", smtp)
        smtp.return_value.__enter__.return_value.sendmail.side_effect = (
            lambda sender, recipients, message: record_attempt(recipients[0])
        )
    else:
        monkeypatch.setenv("RESEND_API_KEY", "test")
        monkeypatch.setenv("RESEND_FROM", "test@example.com")

        def post(url, *, json, **kwargs):
            status = 429 if record_attempt(json["to"][0]) else 200
            return httpx.Response(status, request=httpx.Request("POST", url))

        monkeypatch.setattr(httpx, "post", post)

    assert jobs.run_due(NOW)["notifications"] == "failed"
    assert db_session.get(SystemSettings, DONE) is None
    assert len(set(attempts)) == 3
    for index, address in enumerate(attempts):
        check_delivery(db_session, address, index != 1)
    assert jobs.run_due(NOW + timedelta(minutes=15))["notifications"] == "completed"
    assert attempts[3:] == [attempts[1]]
    check_delivery(db_session, attempts[1], True)
    assert db_session.get(SystemSettings, DONE).value == NOW.date().isoformat()
    assert jobs.run_due(NOW + timedelta(minutes=30))["notifications"] == "already_done_or_running"
    assert len(attempts) == 4


@pytest.mark.parametrize("status", [404, 410, 503])
def test_timer_distinguishes_expired_and_retryable_push(client, db_session, monkeypatch, status):
    account(client, "push@example.com", email=False, push=True)
    monkeypatch.setattr(notifications, "VAPID_PRIVATE_KEY", _real_vapid_private_key())
    with push_transport(lambda req, calls: (status if len(calls) == 1 else 201, {}, b"")) as calls:
        result = jobs.run_due(NOW)["notifications"]
        assert len(calls) == 1
        check_delivery(db_session, "push@example.com", False)
        assert db_session.query(PushSubscription).count() == int(status == 503)
        if status == 503:
            assert result == "failed"
            assert db_session.get(SystemSettings, DONE) is None
            assert jobs.run_due(NOW + timedelta(minutes=15))["notifications"] == "completed"
            check_delivery(db_session, "push@example.com", True)
            assert len(calls) == 2
        else:
            assert result == "completed"
            assert jobs.run_due(NOW + timedelta(minutes=15))["notifications"] == "already_done_or_running"
            assert len(calls) == 1


@pytest.mark.parametrize("push_status,email_sent", [(201, False), (503, True), (503, False)])
def test_one_successful_channel_is_enough(client, db_session, monkeypatch, push_status, email_sent):
    account(client, "both@example.com", push=True)
    monkeypatch.setattr(notifications, "VAPID_PRIVATE_KEY", _real_vapid_private_key())
    monkeypatch.setattr("scaffold.email_sender.email_configured", lambda: True)
    send = MagicMock(return_value=email_sent)
    monkeypatch.setattr("scaffold.email_sender.send_email", send)
    with push_transport(lambda req, calls: (push_status, {}, b"")) as calls:
        result = jobs.run_due(NOW)["notifications"]
        delivered = push_status == 201 or email_sent
        assert result == ("completed" if delivered else "failed")
        check_delivery(db_session, "both@example.com", delivered)
        assert len(calls) == send.call_count == 1
        if not delivered:
            assert client.put("/api/notifications/email?enabled=false", json={}).is_success
            monkeypatch.setattr(notifications, "VAPID_PRIVATE_KEY", "")
        jobs.run_due(NOW + timedelta(minutes=15))
        assert len(calls) == send.call_count == 1
        check_delivery(db_session, "both@example.com", delivered)


@pytest.mark.parametrize("viewer_advance_days, when", [
    (0, " today"),
    (1, ""),
    (7, ""),
    (30, ""),
])
def test_shared_summary_wording_uses_viewer_preference(
    client, db_session, monkeypatch, viewer_advance_days, when,
):
    from scaffold.models import Invitation, Sale

    register_user(client, "owner@example.com", name="Test Owner")
    assert client.put("/api/notifications/email?enabled=true", json={}).is_success
    assert client.put("/api/notifications/advance-days?advance_days=3", json={}).is_success
    owner = db_session.query(User).filter_by(email="owner@example.com").one()

    register_user(client, "viewer@example.com")
    assert client.put("/api/notifications/email?enabled=true", json={}).is_success
    assert client.put(
        f"/api/notifications/advance-days?advance_days={viewer_advance_days}", json={},
    ).is_success
    key, auth = _real_subscriber_keys()
    assert client.post("/api/push/subscribe", json={
        "endpoint": "https://push.example.com/send/viewer",
        "keys": {"p256dh": key, "auth": auth},
    }).status_code == 201
    viewer = db_session.query(User).filter_by(email="viewer@example.com").one()
    db_session.add(Invitation(
        inviter_id=owner.id, invitee_id=viewer.id, invitee_email=viewer.email,
        status="accepted", notify_enabled=1, token="test-token",
        short_code="test-code", expires_at=NOW + timedelta(days=10),
    ))
    with user_key(owner):
        db_session.add(Sale(
            user_id=owner.id, date=NOW.date() + timedelta(days=viewer_advance_days),
            shares=1, price_per_share=100,
        ))
        db_session.commit()

    push = MagicMock(return_value=notifications.PushResult.SENT)
    email = MagicMock(return_value=True)
    monkeypatch.setattr(notifications, "send_push", push)
    monkeypatch.setattr("scaffold.email_sender.email_configured", lambda: True)
    monkeypatch.setattr("scaffold.email_sender.send_email", email)

    assert jobs.run_due(NOW)["notifications"] == "completed"
    push.assert_called_once()
    _, payload = push.call_args.args
    assert payload["title"] == "Shared Data Events"
    body = f"Test Owner: 1 event{when} — 1 Sale"
    assert payload["body"] == body
    email.assert_called_once_with(viewer.email, f"Epic Stocks: Test Owner has events{when}", body)


def test_shared_summary_is_not_replayed_on_personal_retry(client, db_session, monkeypatch):
    from scaffold.models import Invitation, Sale

    account(client, "owner@example.com")
    register_user(client, "viewer@example.com")
    assert client.put("/api/notifications/email?enabled=true", json={}).is_success
    owner = db_session.query(User).filter_by(email="owner@example.com").one()
    viewer = db_session.query(User).filter_by(email="viewer@example.com").one()
    db_session.add(Invitation(inviter_id=owner.id, invitee_id=viewer.id, invitee_email=viewer.email,
                              status="accepted", notify_enabled=1, token="test-token",
                              short_code="test-code", expires_at=NOW + timedelta(days=10)))
    with user_key(owner):
        for offset in (0, 1):
            db_session.add(Sale(user_id=owner.id, date=NOW.date() + timedelta(days=offset),
                                shares=1, price_per_share=100))
        db_session.commit()
    monkeypatch.setattr("scaffold.email_sender.email_configured", lambda: True)
    attempts = []

    def send(address, *args, **kwargs):
        attempts.append(address)
        if address == "owner@example.com" and attempts.count(address) % 2:
            raise TimeoutError
        return True

    monkeypatch.setattr("scaffold.email_sender.send_email", send)
    for offset in (0, 1):
        day = NOW + timedelta(days=offset)
        assert jobs.run_due(day)["notifications"] == "failed"
        assert jobs.run_due(day + timedelta(minutes=15))["notifications"] == "completed"
        assert attempts == ["owner@example.com", "viewer@example.com", "owner@example.com"] * (offset + 1)


def test_busy_notification_lock_does_not_mark_job_complete(monkeypatch):
    import database

    session = MagicMock()
    session.execute.return_value.scalar.return_value = False
    monkeypatch.setattr(database, "_is_sqlite", False)
    monkeypatch.setattr(notifications, "SessionLocal", lambda: session)
    with pytest.raises(RuntimeError, match="undelivered"):
        jobs._notifications(NOW.date())
    session.query.assert_not_called()
    session.commit.assert_not_called()
    session.close.assert_called_once()


def test_postgres_lock_released_on_empty_batch(monkeypatch):
    import os

    import database
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker

    url = os.getenv("TEST_POSTGRES_URL")
    if not url:
        pytest.skip("CI supplies TEST_POSTGRES_URL")
    engine = create_engine(url)
    database.Base.metadata.create_all(engine)
    monkeypatch.setattr(database, "_is_sqlite", False)
    monkeypatch.setattr(notifications, "SessionLocal", sessionmaker(bind=engine))
    lock = text("SELECT pg_try_advisory_xact_lock(111111111)")
    try:
        with engine.connect() as other:
            assert other.scalar(lock)
            assert not notifications.send_daily_notifications(NOW.date())
            other.rollback()
            assert notifications.send_daily_notifications(NOW.date())
            assert other.scalar(lock)
    finally:
        database.Base.metadata.drop_all(engine)
        engine.dispose()


@pytest.mark.parametrize("channel", ["push", "resend", "smtp"])
def test_permanent_rejection_finishes_without_claiming_delivery(client, db_session, monkeypatch, channel):
    from smtplib import SMTPRecipientsRefused

    account(client, "invalid@example.com", email=channel != "push", push=channel == "push")
    monkeypatch.setattr(notifications, "VAPID_PRIVATE_KEY", _real_vapid_private_key())
    if channel == "smtp":
        monkeypatch.setenv("EMAIL_PROVIDER", "smtp")
        monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
        monkeypatch.setenv("SMTP_FROM", "test@example.com")
        smtp = MagicMock()
        monkeypatch.setattr("smtplib.SMTP", smtp)
        send = smtp.return_value.__enter__.return_value.sendmail
        send.side_effect = SMTPRecipientsRefused({"invalid@example.com": (550, b"rejected")})
    else:
        monkeypatch.setenv("RESEND_API_KEY", "test")
        monkeypatch.setenv("RESEND_FROM", "test@example.com")
        send = MagicMock(return_value=httpx.Response(422, request=httpx.Request("POST", "https://example.com")))
        monkeypatch.setattr(httpx, "post", send)
    with push_transport(lambda req, calls: (403, {}, b"")) as calls:
        assert jobs.run_due(NOW)["notifications"] == "completed"
        check_delivery(db_session, "invalid@example.com", False)
        assert jobs.run_due(NOW + timedelta(minutes=15))["notifications"] == "already_done_or_running"
        assert len(calls) == int(channel == "push")
        assert send.call_count == int(channel != "push")
        assert db_session.query(PushSubscription).count() == int(channel == "push")


def test_retry_skips_permanent_channels_and_other_rejected_accounts(client, db_session, monkeypatch):
    account(client, "both@example.com", push=True)
    account(client, "other@example.com")
    monkeypatch.setattr(notifications, "VAPID_PRIVATE_KEY", _real_vapid_private_key())
    monkeypatch.setenv("RESEND_API_KEY", "test")
    monkeypatch.setenv("RESEND_FROM", "test@example.com")
    post = MagicMock(return_value=httpx.Response(422, request=httpx.Request("POST", "https://example.com")))
    monkeypatch.setattr(httpx, "post", post)
    with push_transport(lambda req, calls: (429 if len(calls) == 1 else 201, {}, b"")) as calls:
        assert jobs.run_due(NOW)["notifications"] == "failed"
        assert jobs.run_due(NOW + timedelta(minutes=15))["notifications"] == "completed"
        assert len(calls) == 2
        assert post.call_count == 2
        check_delivery(db_session, "both@example.com", True)
        check_delivery(db_session, "other@example.com", False)


@pytest.mark.parametrize("status,temporary", [(450, True), (550, False)])
def test_smtp_temporary_and_permanent_replies(status, temporary):
    import smtplib

    assert notifications._retryable_delivery(smtplib.SMTPDataError(status, b"error")) is temporary
    refused = smtplib.SMTPRecipientsRefused({"test@example.com": (status, b"error")})
    assert notifications._retryable_delivery(refused) is temporary


def test_pending_email_expires_on_next_day_and_respects_opt_out(client, db_session, monkeypatch):
    import json

    account(client, "first@example.com")
    monkeypatch.setattr("scaffold.email_sender.email_configured", lambda: True)
    send = MagicMock(side_effect=httpx.ConnectError("offline"))
    monkeypatch.setattr("scaffold.email_sender.send_email", send)
    key = "scheduled:notifications:pending"
    assert jobs.run_due(NOW)["notifications"] == "failed"
    user_id = db_session.query(User).one().id
    assert json.loads(db_session.get(SystemSettings, key).value) == {
        "day": NOW.date().isoformat(), "accounts": {str(user_id): ["email"]},
    }
    assert client.put("/api/notifications/email?enabled=false", json={}).is_success
    assert jobs.run_due(NOW + timedelta(minutes=15))["notifications"] == "completed"
    assert send.call_count == 1
    db_session.expire_all()
    assert db_session.get(SystemSettings, key) is None
    assert client.put("/api/notifications/email?enabled=true", json={}).is_success
    assert jobs.run_due(NOW + timedelta(days=1))["notifications"] == "failed"
    account(client, "second@example.com")
    send.side_effect = None
    send.return_value = True
    assert jobs.run_due(NOW + timedelta(days=2))["notifications"] == "completed"
    assert send.call_count == 4
    check_delivery(db_session, "second@example.com", True)
    assert db_session.get(SystemSettings, key) is None


@pytest.mark.parametrize("provider", ["smtp", "resend"])
@pytest.mark.parametrize("personal_retry", [False, True])
def test_shared_transport_failure_isolated_per_viewer(
    client, db_session, monkeypatch, provider, personal_retry,
):
    import json
    import smtplib

    from scaffold.models import Invitation, Sale

    account(client, "owner@example.com")
    owner = db_session.query(User).filter_by(email="owner@example.com").one()
    with user_key(owner):
        db_session.add(Sale(user_id=owner.id, date=NOW.date(), shares=1, price_per_share=100))
        db_session.commit()

    endpoints = {}
    for name in ("gone", "busy", "ok", "muted"):
        address = f"{name}@example.com"
        register_user(client, address)
        assert client.put("/api/notifications/email?enabled=true", json={}).is_success
        key, auth = _real_subscriber_keys()
        endpoints[name] = f"https://push.example.com/send/{name}"
        assert client.post("/api/push/subscribe", json={
            "endpoint": endpoints[name], "keys": {"p256dh": key, "auth": auth},
        }).status_code == 201
        viewer = db_session.query(User).filter_by(email=address).one()
        db_session.add(Invitation(
            inviter_id=owner.id, invitee_id=viewer.id, invitee_email=address,
            status="accepted", notify_enabled=int(name != "muted"), token=f"token-{name}",
            short_code=name, expires_at=NOW + timedelta(days=10),
        ))
        db_session.commit()

    personal = []
    shared = []
    accepted = []

    def attempt(address):
        if address == "owner@example.com":
            personal.append(address)
            if personal_retry and len(personal) == 1:
                raise TimeoutError
        else:
            shared.append(address)
            # Fail the first viewer regardless of database iteration order.
            if len(shared) == 1:
                if provider == "smtp":
                    raise smtplib.SMTPRecipientsRefused({address: (550, b"rejected")})
                return 503
            accepted.append(address)
        return 200

    monkeypatch.setenv("EMAIL_PROVIDER", provider)
    if provider == "smtp":
        monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
        monkeypatch.setenv("SMTP_FROM", "test@example.com")
        smtp = MagicMock()
        monkeypatch.setattr("smtplib.SMTP", smtp)
        smtp.return_value.__enter__.return_value.sendmail.side_effect = (
            lambda sender, recipients, message: attempt(recipients[0])
        )
    else:
        monkeypatch.setenv("RESEND_API_KEY", "test")
        monkeypatch.setenv("RESEND_FROM", "test@example.com")

        def post(url, *, json, **kwargs):
            return httpx.Response(attempt(json["to"][0]), request=httpx.Request("POST", url))

        monkeypatch.setattr(httpx, "post", post)

    monkeypatch.setattr(notifications, "VAPID_PRIVATE_KEY", _real_vapid_private_key())
    statuses = {endpoints["gone"]: 410, endpoints["busy"]: 503, endpoints["ok"]: 201}
    pending = "scheduled:notifications:pending"
    with push_transport(lambda req, calls: (statuses[req.url], {}, b"")) as calls:
        result = jobs.run_due(NOW)["notifications"]
        assert result == ("failed" if personal_retry else "completed")
        assert sorted(shared) == ["busy@example.com", "gone@example.com", "ok@example.com"]
        assert accepted == shared[1:]
        assert sorted(calls) == sorted(statuses)
        check_delivery(db_session, "owner@example.com", not personal_retry)
        if personal_retry:
            assert json.loads(db_session.get(SystemSettings, pending).value) == {
                "day": NOW.date().isoformat(), "accounts": {str(owner.id): ["email"]},
            }
            assert jobs.run_due(NOW + timedelta(minutes=15))["notifications"] == "completed"
        assert jobs.run_due(NOW + timedelta(minutes=30))["notifications"] == "already_done_or_running"
        assert len(personal) == 1 + int(personal_retry)
        assert len(shared) == 3
        assert sorted(calls) == sorted(statuses)

    check_delivery(db_session, "owner@example.com", True)
    assert db_session.get(SystemSettings, pending) is None
    assert db_session.get(SystemSettings, DONE).value == NOW.date().isoformat()
    assert {s.endpoint for s in db_session.query(PushSubscription)} == set(endpoints.values()) - {endpoints["gone"]}
    assert all(u.last_notified_at is None for u in db_session.query(User).filter(User.id != owner.id))
