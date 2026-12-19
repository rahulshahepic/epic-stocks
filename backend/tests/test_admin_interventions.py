"""Site Admin interventions against disposable records in the test database."""

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from scaffold.models import EmailPreference, ErrorLog, InvitationOptOut, UserReport
from tests.conftest import TestSession, register_user


@pytest.fixture
def admin(client, monkeypatch):
    monkeypatch.setenv("ADMIN_EMAIL", "operator@example.com")
    register_user(client, "operator@example.com")
    return client


def test_clear_all_includes_hidden_and_resolved_errors_but_preserves_reports(admin, db_session):
    now = datetime.now(timezone.utc)
    db_session.add_all([
        ErrorLog(timestamp=now - timedelta(minutes=i), error_ref=f"case-{i}",
                 traceback="synthetic trace", resolved_at=now if i % 2 else None)
        for i in range(55)
    ])
    db_session.add(UserReport(message="Keep this report", error_ref="case-54"))
    db_session.commit()
    visible = admin.get("/api/admin/errors").json()
    assert len(visible) == 50
    assert sum(row["resolved_at"] is not None for row in visible) == 25

    for _ in range(2):
        assert admin.delete("/api/admin/errors").status_code == 204
        assert admin.get("/api/admin/errors").json() == []
        with TestSession() as check:
            assert check.query(ErrorLog).count() == 0
            report = check.query(UserReport).one()
            assert (report.message, report.error_ref) == ("Keep this report", "case-54")


def test_clear_all_aborted_mid_delete_can_retry(admin, db_session):
    db_session.add_all([ErrorLog(error_ref="first"), ErrorLog(error_ref="second")])
    db_session.commit()

    # Fail on the second row so the database must undo a partial DELETE.
    db_session.execute(text("""
        CREATE TRIGGER stop_clear BEFORE DELETE ON error_logs
        WHEN (SELECT count(*) FROM error_logs) = 1
        BEGIN SELECT RAISE(ABORT, 'simulated storage interruption'); END
    """))
    db_session.commit()
    with pytest.raises(IntegrityError, match="simulated storage interruption"):
        admin.delete("/api/admin/errors")
    db_session.rollback()
    with TestSession() as check:
        # The application's exception handler can also log the failed DELETE.
        assert {"first", "second"} <= {e.error_ref for e in check.query(ErrorLog)}
    db_session.execute(text("DROP TRIGGER stop_clear"))
    db_session.commit()
    assert admin.delete("/api/admin/errors").status_code == 204
    assert admin.get("/api/admin/errors").json() == []


def lookup(admin, email):
    response = admin.get("/api/admin/email-lookup", params={"email": email})
    assert response.status_code == 200
    return response.json()


@pytest.mark.parametrize("existing", [False, True])
def test_reenable_only_changes_target_notification_preference(admin, make_client, db_session, existing):
    email = "target@example.com"
    other = "other@example.com"
    with make_client(email), make_client(other):
        target_id = lookup(admin, email)["user_id"]
        other_id = lookup(admin, other)["user_id"]
        db_session.add(InvitationOptOut(email=email))
        db_session.query(EmailPreference).filter_by(user_id=other_id).one().enabled = 0
        target = db_session.query(EmailPreference).filter_by(user_id=target_id).one()
        if existing:
            target.enabled = 0
            target.advance_days = 9
        else:
            db_session.delete(target)
        db_session.commit()
        before = lookup(admin, other)
        response = admin.post("/api/admin/blocked", json={"email": email.upper(), "reason": "fixture"})
        assert response.status_code == 201
        block_id = response.json()["id"]
        assert admin.post("/api/admin/blocked", json={"email": email}).status_code == 409
        assert lookup(admin, email)["email_notifications_enabled"] is (False if existing else None)
        for _ in range(2):
            assert admin.post(f"/api/admin/users/{target_id}/reenable-email").status_code == 200
            status = lookup(admin, f" {email.upper()} ")
            assert status["email_notifications_enabled"] is True
            assert status["blocked_from_receiving"] and status["blocked_id"] == block_id
            assert status["blocked_reason"] == "fixture" and status["invitation_opt_out"]
        assert admin.delete(f"/api/admin/blocked/{block_id}").status_code == 204
        assert admin.delete(f"/api/admin/blocked/{block_id}").status_code == 404
        after = lookup(admin, email)
        assert not after["blocked_from_receiving"] and after["blocked_reason"] is None
        assert after["invitation_opt_out"] and after["email_notifications_enabled"]
        assert lookup(admin, other) == before
        with TestSession() as check:
            pref = check.query(EmailPreference).filter_by(user_id=target_id).one()
            assert pref.enabled == 1 and pref.advance_days == (9 if existing else 0)


def test_content_role_never_allows_site_interventions(admin, make_client, db_session):
    email = "editor@example.com"
    with make_client(email) as editor:
        user_id = lookup(admin, email)["user_id"]
        root = f"/api/admin/users/{user_id}"
        db_session.add(ErrorLog(traceback="private fixture"))
        db_session.commit()
        block = admin.post("/api/admin/blocked", json={"email": email, "reason": "private fixture"})
        assert block.status_code == 201
        block_id = block.json()["id"]
        before = lookup(admin, email)
        for action, granted in ((None, False), (admin.post, True), (admin.delete, False)):
            if action:
                assert action(f"{root}/content-admin").status_code == 204
            users = admin.get("/api/admin/users").json()["users"]
            assert next(u for u in users if u["id"] == user_id)["is_content_admin"] is granted
            for response in (
                editor.get("/api/admin/errors"),
                editor.delete("/api/admin/errors"),
                editor.get("/api/admin/email-lookup", params={"email": email}),
                editor.delete(f"/api/admin/blocked/{block_id}"),
                editor.post(f"{root}/reenable-email"),
                editor.post(f"{root}/reset-invitations"),
            ):
                assert response.status_code == 403
                assert "private fixture" not in response.text
            assert lookup(admin, email) == before
            assert admin.get("/api/admin/errors").json()[0]["traceback"] == "private fixture"


@pytest.mark.parametrize("outcome", ["sent", "refused", "disabled", "unconfigured"])
def test_test_notification_email_outcome_uses_only_disposable_target(admin, make_client, db_session, monkeypatch, outcome):
    """Exercise the real admin HTTP route with an isolated provider stub, never mail."""
    from unittest.mock import Mock
    from scaffold import email_sender

    with make_client("notify-target@example.invalid") as target, make_client("notify-other@example.invalid") as other:
        target_id = target.get("/api/me").json()["id"]
        other_id = other.get("/api/me").json()["id"]
        db_session.query(EmailPreference).filter_by(user_id=target_id).one().enabled = int(outcome != "disabled")
        db_session.query(EmailPreference).filter_by(user_id=other_id).one().enabled = 1
        db_session.commit()
        delivery = Mock(return_value=outcome == "sent")
        monkeypatch.setattr(email_sender, "email_configured", lambda: outcome != "unconfigured")
        monkeypatch.setattr(email_sender, "send_email", delivery)
        result = admin.post("/api/admin/test-notify", json={
            "user_id": target_id, "title": "Fictional notice", "body": "Synthetic message",
        })
        assert result.status_code == 200
        body = result.json()
        assert body["push_sent"] == body["push_failed"] == 0
        assert body["email_sent"] is (outcome == "sent")
        if outcome in {"sent", "refused"}:
            delivery.assert_called_once()
            assert delivery.call_args.args[:3] == ("notify-target@example.invalid", "Fictional notice", "Synthetic message")
        else:
            delivery.assert_not_called()
        if outcome == "disabled":
            assert "disabled" in body["email_skipped_reason"]
        if outcome == "unconfigured":
            assert "not configured" in body["email_skipped_reason"]
        if outcome == "refused":
            assert "send failed" in body["email_skipped_reason"]
        assert other.get("/api/notifications/email").json()["enabled"] is True
        assert target.get("/api/notifications/email").json()["enabled"] is (outcome != "disabled")


def test_content_editor_cannot_read_site_health_or_usage(admin, make_client):
    """Content editing access does not grant site diagnostic/usage access."""
    with make_client("content-only@example.invalid") as editor:
        user_id = lookup(admin, "content-only@example.invalid")["user_id"]
        assert admin.post(f"/api/admin/users/{user_id}/content-admin").status_code == 204
        for path in (
            "deployment-status", "metrics?hours=24", "db-tables", "edge-summary",
            "product-usage?days=7", "trial-funnel?days=7", "tips-report", "stats",
        ):
            response = editor.get(f"/api/admin/{path}")
            assert response.status_code == 403
            assert set(response.json()) == {"detail"}
        assert editor.post("/api/admin/test-notify", json={
            "user_id": user_id, "title": "Fictional", "body": "Not authorized",
        }).status_code == 403
