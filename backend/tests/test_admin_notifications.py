"""Tests for admin notifications, dedup, and new notification features."""
import sys
import os
from datetime import date, datetime, timezone
from unittest.mock import patch, MagicMock
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from tests.conftest import register_user, user_key


def _mock_resend_env():
    return patch.dict(os.environ, {
        "RESEND_API_KEY": "re_test_key",
        "RESEND_FROM": "Epic Stocks <n@t.com>",
    })


def _mock_resend_post():
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.raise_for_status = MagicMock()
    return patch("scaffold.providers.email.resend.httpx.post", return_value=mock_response)


# ============================================================
# DEDUP: last_notified_at prevents duplicate notifications
# ============================================================

def test_dedup_skips_already_notified_user(client, db_session):
    from scaffold.models import User, Grant, Price
    from scaffold.notifications import send_daily_notifications

    register_user(client)
    user = db_session.query(User).first()

    client.put("/api/notifications/email?enabled=true", json={})
    with user_key(user):
        db_session.add(Grant(
            user_id=user.id, year=2020, type="Purchase", shares=100, price=5.0,
            vest_start=date(2025, 3, 20), periods=5,
            exercise_date=date(2030, 3, 20), dp_shares=0,
        ))
        db_session.add(Price(user_id=user.id, effective_date=date(2020, 1, 1), price=5.0))
        db_session.commit()

    today = date(2026, 3, 20)

    with _mock_resend_env():
        with _mock_resend_post() as mock_post:
            # First run — should send
            send_daily_notifications(today=today)
            first_count = mock_post.call_count
            assert first_count >= 1

            # Second run — should skip (already notified today)
            send_daily_notifications(today=today)
            assert mock_post.call_count == first_count  # no additional sends


def test_dedup_allows_next_day(client, db_session):
    from scaffold.models import User
    from scaffold.notifications import _already_notified_today

    register_user(client)
    user = db_session.query(User).first()
    user.last_notified_at = datetime(2026, 3, 19, 12, 0, tzinfo=timezone.utc)
    db_session.commit()

    assert _already_notified_today(user, date(2026, 3, 19)) is True
    assert _already_notified_today(user, date(2026, 3, 20)) is False


def test_dedup_none_last_notified(client, db_session):
    from scaffold.models import User
    from scaffold.notifications import _already_notified_today

    register_user(client)
    user = db_session.query(User).first()
    assert user.last_notified_at is None
    assert _already_notified_today(user, date(2026, 3, 20)) is False


# ============================================================
# ADMIN: new user signup notification
# ============================================================

def test_admin_new_user_notification(client, db_session):
    """Registering a new user sends an email to admins."""
    with patch.dict(os.environ, {
        "ADMIN_EMAIL": "admin@test.com",
        "RESEND_API_KEY": "re_test_key",
        "RESEND_FROM": "n@t.com",
    }):
        with _mock_resend_post() as mock_post:
            register_user(client, "newuser@test.com")
            assert mock_post.call_count >= 1
            call_kwargs = mock_post.call_args
            payload = call_kwargs.kwargs["json"]
            assert "admin@test.com" in payload["to"]


def test_admin_no_notification_without_resend(client, db_session):
    """No crash when Resend not configured."""
    with patch.dict(os.environ, {"ADMIN_EMAIL": "admin@test.com", "RESEND_API_KEY": ""}):
        register_user(client, "newuser2@test.com")


@pytest.mark.parametrize("provider", ["smtp", "resend"])
@pytest.mark.parametrize("failure", ["timeout", "rejected"])
def test_signup_and_milestone_delivery_isolated_per_admin(client, db_session, monkeypatch, provider, failure):
    import smtplib
    from email import message_from_string
    import httpx
    from scaffold.models import User

    monkeypatch.setenv("EMAIL_PROVIDER", provider)
    monkeypatch.delenv("ADMIN_EMAIL", raising=False)
    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    monkeypatch.delenv("SMTP_HOST", raising=False)
    for i in range(9):
        register_user(client, f"signup-{i}@example.test")

    addresses = {"first@example.test", "second@example.test", "third@example.test"}
    monkeypatch.setenv("ADMIN_EMAIL", ";".join(sorted(addresses)))
    attempts = {"signup": [], "milestone": []}

    def deliver(address, subject):
        kind = "milestone" if "Milestone" in subject else "signup"
        attempts[kind].append(address)
        return len(attempts[kind]) > 1

    if provider == "smtp":
        monkeypatch.setenv("SMTP_HOST", "smtp.example.test")
        monkeypatch.setenv("SMTP_FROM", "sender@example.test")
        smtp = MagicMock()
        monkeypatch.setattr(smtplib, "SMTP", smtp)

        def sendmail(sender, recipients, message):
            if not deliver(recipients[0], message_from_string(message)["Subject"]):
                if failure == "timeout":
                    raise TimeoutError("simulated provider outage")
                raise smtplib.SMTPRecipientsRefused({recipients[0]: (550, b"rejected")})
            return {}

        smtp.return_value.__enter__.return_value.sendmail.side_effect = sendmail
    else:
        monkeypatch.setenv("RESEND_API_KEY", "test")
        monkeypatch.setenv("RESEND_FROM", "sender@example.test")

        def post(url, *, json, **kwargs):
            ok = deliver(json["to"][0], json["subject"])
            if not ok and failure == "timeout":
                raise httpx.ReadTimeout("simulated provider outage")
            return httpx.Response(200 if ok else 422, request=httpx.Request("POST", url))

        monkeypatch.setattr(httpx, "post", post)

    register_user(client, "tenth@example.test")
    db_session.expire_all()
    assert db_session.query(User).count() == 10
    assert len(attempts["signup"]) == len(attempts["milestone"]) == 3
    assert set(attempts["signup"]) == set(attempts["milestone"]) == addresses

    # Signing in again doesn't replay either best-effort notice.
    register_user(client, "tenth@example.test")
    assert len(attempts["signup"]) == len(attempts["milestone"]) == 3


# ============================================================
# ADMIN: milestone notifications
# ============================================================

def test_milestone_notification_at_10_users(client, db_session, make_client):
    from scaffold.notifications import check_user_milestone

    for i in range(9):
        with make_client(f"user{i}@test.com"):
            pass

    with patch.dict(os.environ, {
        "ADMIN_EMAIL": "admin@test.com",
        "RESEND_API_KEY": "re_test_key",
        "RESEND_FROM": "n@t.com",
    }):
        with _mock_resend_post() as mock_post:
            register_user(client, "user10@test.com")
            check_user_milestone(db_session)
            assert mock_post.call_count >= 1


def test_no_milestone_at_7_users(client, db_session, make_client):
    from scaffold.notifications import check_user_milestone

    for i in range(7):
        with make_client(f"u{i}@test.com"):
            pass

    with patch.dict(os.environ, {
        "ADMIN_EMAIL": "admin@test.com",
        "RESEND_API_KEY": "re_test_key",
        "RESEND_FROM": "n@t.com",
    }):
        with _mock_resend_post() as mock_post:
            check_user_milestone(db_session)
            assert mock_post.call_count == 0


# ============================================================
# ADMIN: daily digest
# ============================================================

def test_admin_daily_digest(client, db_session, make_client):
    from scaffold.notifications import send_admin_daily_digest

    with make_client("u1@test.com"):
        pass
    with make_client("u2@test.com"):
        pass

    with patch.dict(os.environ, {
        "ADMIN_EMAIL": "admin@test.com",
        "RESEND_API_KEY": "re_test_key",
        "RESEND_FROM": "n@t.com",
    }):
        with _mock_resend_post() as mock_post:
            send_admin_daily_digest()
            assert mock_post.call_count == 1
            payload = mock_post.call_args.kwargs["json"]
            assert "2" in payload["text"]  # total users


def test_admin_daily_digest_no_resend(client, db_session):
    from scaffold.notifications import send_admin_daily_digest
    with patch.dict(os.environ, {"RESEND_API_KEY": ""}):
        send_admin_daily_digest()  # should not raise


def test_admin_daily_digest_no_admins(client, db_session):
    from scaffold.notifications import send_admin_daily_digest
    with patch.dict(os.environ, {"RESEND_API_KEY": "re_test_key", "ADMIN_EMAIL": ""}):
        send_admin_daily_digest()  # should not raise


def test_admin_digest_retries_only_failed_recipient(client, db_session):
    from scaffold.notifications import send_admin_daily_digest

    sent = []

    def send(address, *_args, **_kwargs):
        sent.append(address)
        return address != "second@test.com" or sent.count(address) > 1

    with patch.dict(os.environ, {"ADMIN_EMAIL": "first@test.com;second@test.com"}):
        with patch("scaffold.email_sender.email_configured", return_value=True), \
             patch("scaffold.email_sender.send_email", side_effect=send):
            with pytest.raises(RuntimeError, match="delivery failed"):
                send_admin_daily_digest(today=date(2026, 10, 17))
            send_admin_daily_digest(today=date(2026, 10, 17))

    assert sent == ["first@test.com", "second@test.com", "second@test.com"]


# ============================================================
# MIGRATION: last_notified_at column exists
# ============================================================

def test_last_notified_at_column_exists(client, db_session):
    from scaffold.models import User
    register_user(client)
    user = db_session.query(User).first()
    assert hasattr(user, "last_notified_at")
    assert user.last_notified_at is None

    user.last_notified_at = datetime.now(timezone.utc)
    db_session.commit()
    db_session.refresh(user)
    assert user.last_notified_at is not None


@pytest.mark.parametrize("provider", ["smtp", "resend", "false"])
def test_digest_attempts_every_admin_and_retries_only_failures(client, db_session, monkeypatch, provider):
    from datetime import timedelta
    import hashlib
    import smtplib
    import httpx
    import scheduled_jobs as jobs
    from scaffold.models import SystemSettings

    now = datetime(2026, 10, 17, 8, tzinfo=timezone.utc)
    addresses = [f"{name}@example.com" for name in "abcd"]
    monkeypatch.setenv("ADMIN_EMAIL", ";".join(addresses))
    monkeypatch.setattr(jobs, "_JOBS", tuple(job for job in jobs._JOBS if job[0] == "admin_digest"))
    attempts = []

    def deliver(address):
        attempts.append(address)
        return address in addresses[::2] or attempts.count(address) > 1

    if provider == "smtp":
        monkeypatch.setenv("EMAIL_PROVIDER", "smtp")
        monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
        monkeypatch.setenv("SMTP_FROM", "test@example.com")
        smtp = MagicMock()
        monkeypatch.setattr(smtplib, "SMTP", smtp)

        def sendmail(sender, recipients, message):
            if not deliver(recipients[0]):
                raise smtplib.SMTPRecipientsRefused({recipients[0]: (450, b"unavailable")})
            return {}

        smtp.return_value.__enter__.return_value.sendmail.side_effect = sendmail
    elif provider == "resend":
        monkeypatch.setenv("EMAIL_PROVIDER", "resend")
        monkeypatch.setenv("RESEND_API_KEY", "test")
        monkeypatch.setenv("RESEND_FROM", "test@example.com")

        def post(url, *, json, **kwargs):
            status = 200 if deliver(json["to"][0]) else 503
            return httpx.Response(status, request=httpx.Request("POST", url))

        monkeypatch.setattr(httpx, "post", post)
    else:
        monkeypatch.setattr("scaffold.email_sender.email_configured", lambda: True)
        monkeypatch.setattr("scaffold.email_sender.send_email", lambda address, *_: deliver(address))

    def completed(key):
        db_session.expire_all()
        marker = db_session.get(SystemSettings, f"scheduled:admin_digest:{key}last_completed")
        return marker.value if marker else None

    assert jobs.run_due(now)["admin_digest"] == "failed"
    assert attempts == addresses
    assert completed("") is None
    for address in addresses:
        recipient = hashlib.sha256(address.encode()).hexdigest()
        expected = "2026-10-17" if address in addresses[::2] else None
        assert completed(f"recipient:{recipient}:") == expected
    assert jobs.run_due(now + timedelta(minutes=15))["admin_digest"] == "completed"
    assert completed("") == "2026-10-17"
    assert jobs.run_due(now + timedelta(minutes=30))["admin_digest"] == "already_done_or_running"
    assert attempts == addresses + addresses[1::2]
    assert jobs.run_due(now + timedelta(days=1))["admin_digest"] == "completed"
    assert attempts == addresses + addresses[1::2] + addresses


def test_digest_scheduler_owns_lock_through_failure_and_retry(monkeypatch):
    import database
    import scheduled_jobs as jobs
    from sqlalchemy import create_engine, text

    url = os.getenv("TEST_POSTGRES_URL")
    if not url:
        pytest.skip("CI supplies TEST_POSTGRES_URL")
    from scaffold import notifications
    from sqlalchemy.orm import sessionmaker

    engine = create_engine(url)
    database.Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(notifications, "SessionLocal", sessions)
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(database, "_is_sqlite", False)
    monkeypatch.setenv("ADMIN_EMAIL", "a@example.com;b@example.com")
    monkeypatch.setattr("scaffold.email_sender.email_configured", lambda: True)
    name, _, lock_id, action = next(job for job in jobs._JOBS if job[0] == "admin_digest")
    day = date(2026, 10, 17)
    attempts = []
    try:
        with engine.connect() as other:
            def deliver(address, *_):
                attempts.append(address)
                assert not jobs._run_once(name, day, lock_id, action)
                return len(attempts) != 2

            monkeypatch.setattr("scaffold.email_sender.send_email", deliver)
            lock = text("SELECT pg_try_advisory_xact_lock(:key)")
            assert other.scalar(lock, {"key": lock_id})
            assert not jobs._run_once(name, day, lock_id, action)
            assert not attempts
            other.rollback()
            # Metrics aggregation uses this unrelated lock. It must not suppress the digest.
            assert other.scalar(lock, {"key": 333333333})
            with pytest.raises(RuntimeError, match="delivery failed for 1"):
                jobs._run_once(name, day, lock_id, action)
            assert jobs._run_once(name, day, lock_id, action)
            assert attempts == ["a@example.com", "b@example.com", "b@example.com"]
            assert other.scalar(lock, {"key": lock_id})
    finally:
        database.Base.metadata.drop_all(engine)
        engine.dispose()
