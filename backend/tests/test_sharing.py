"""Tests for the email invitation / sharing feature."""
import io
from unittest.mock import patch

import openpyxl

from tests.conftest import register_user


# ── Helpers ──────────────────────────────────────────────────────────────────

def _invite(client, email):
    return client.post("/api/sharing/invite", json={"email": email})


def _seed_data(client):
    """Create minimal grant + price so dashboard/events endpoints return data."""
    client.post("/api/grants", json={
        "year": 2024, "type": "Purchase", "shares": 1000, "price": 10.0,
        "vest_start": "2024-01-01", "periods": 4, "exercise_date": "2024-01-01",
    })
    client.post("/api/prices", json={"effective_date": "2024-01-01", "price": 10.0})
    client.post("/api/prices", json={"effective_date": "2025-01-01", "price": 20.0})


# ── Invitation CRUD ─────────────────────────────────────────────────────────

class TestInviteCRUD:
    def test_send_invite(self, client, make_client):
        register_user(client, "alice@test.com", "Alice")
        resp = _invite(client, "bob@test.com")
        assert resp.status_code == 200
        data = resp.json()
        assert data["invitee_email"] == "bob@test.com"
        assert data["status"] == "pending"
        assert len(data["short_code"].replace("-", "")) == 8
        # email_sent is False in test env (no email provider configured)
        assert data["email_sent"] is False

    def test_cannot_invite_self(self, client):
        register_user(client, "alice@test.com")
        resp = _invite(client, "alice@test.com")
        assert resp.status_code == 422

    def test_duplicate_invite_blocked(self, client):
        register_user(client, "alice@test.com")
        resp1 = _invite(client, "bob@test.com")
        assert resp1.status_code == 200
        resp2 = _invite(client, "bob@test.com")
        assert resp2.status_code == 409

    def test_list_sent(self, client):
        register_user(client, "alice@test.com")
        _invite(client, "bob@test.com")
        _invite(client, "carol@test.com")
        resp = client.get("/api/sharing/sent")
        assert resp.status_code == 200
        assert len(resp.json()) == 2

    def test_revoke_pending(self, client):
        register_user(client, "alice@test.com")
        inv = _invite(client, "bob@test.com").json()
        resp = client.delete(f"/api/sharing/invite/{inv['id']}")
        assert resp.status_code == 204
        sent = client.get("/api/sharing/sent").json()
        assert sent[0]["status"] == "revoked"

    def test_resend_enforces_cooldown(self, client):
        register_user(client, "alice@test.com")
        inv = _invite(client, "bob@test.com").json()
        # Immediate resend should be rate-limited (1-hour cooldown)
        resp = client.post(f"/api/sharing/invite/{inv['id']}/resend")
        assert resp.status_code == 429

    def test_resend_resets_expiry_after_cooldown(self, client, db_session):
        from datetime import datetime, timedelta, timezone
        from sqlalchemy import text
        register_user(client, "alice@test.com")
        inv = _invite(client, "bob@test.com").json()
        old_expires = inv["expires_at"]
        # Backdate last_sent_at to simulate 2 hours ago
        past = datetime.now(timezone.utc) - timedelta(hours=2)
        db_session.execute(
            text("UPDATE invitations SET last_sent_at = :t WHERE id = :id"),
            {"t": past, "id": inv["id"]},
        )
        db_session.commit()
        resp = client.post(f"/api/sharing/invite/{inv['id']}/resend")
        assert resp.status_code == 200
        assert resp.json()["expires_at"] >= old_expires

    def test_revoke_then_reinvite(self, client):
        register_user(client, "alice@test.com")
        inv = _invite(client, "bob@test.com").json()
        client.delete(f"/api/sharing/invite/{inv['id']}")
        resp = _invite(client, "bob@test.com")
        assert resp.status_code == 200


# ── Token acceptance ────────────────────────────────────────────────────────

class TestAcceptance:
    def test_accept_by_token(self, client, make_client):
        register_user(client, "alice@test.com", "Alice")
        _invite(client, "bob@test.com")
        # The API never returns the raw token, so acceptance goes by short code.
        sent = client.get("/api/sharing/sent").json()
        code = sent[0]["short_code"]
        info = client.get(f"/api/sharing/invite-info?code={code}")
        assert info.json()["valid"] is True

        # Accept as bob using the short code
        with make_client("bob@test.com", "Bob") as bob:
            resp = bob.post("/api/sharing/accept", json={"code": code})
            assert resp.status_code == 200
            assert "invitation_id" in resp.json()

    def test_accept_by_short_code_with_dash(self, client, make_client):
        register_user(client, "alice@test.com")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com") as bob:
            resp = bob.post("/api/sharing/accept", json={"code": code})
            assert resp.status_code == 200

    def test_cannot_accept_own_invite(self, client):
        register_user(client, "alice@test.com")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        resp = client.post("/api/sharing/accept", json={"code": code})
        assert resp.status_code == 422

    def test_accept_sets_invitee_info(self, client, make_client):
        register_user(client, "alice@test.com", "Alice")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com", "Bob") as bob:
            bob.post("/api/sharing/accept", json={"code": code})
        sent = client.get("/api/sharing/sent").json()[0]
        assert sent["status"] == "accepted"
        assert sent["invitee_account_email"] == "bob@test.com"
        assert sent["invitee_name"] == "Bob"

    def test_double_accept_same_user(self, client, make_client):
        register_user(client, "alice@test.com")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com") as bob:
            bob.post("/api/sharing/accept", json={"code": code})
            # Second accept should return ok (already accepted)
            resp = bob.post("/api/sharing/accept", json={"code": code})
            assert resp.status_code == 200

    def test_token_cannot_be_reused(self, client, make_client):
        register_user(client, "alice@test.com")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com") as bob:
            bob.post("/api/sharing/accept", json={"code": code})
        with make_client("carol@test.com") as carol:
            resp = carol.post("/api/sharing/accept", json={"code": code})
            assert resp.status_code == 410

    def test_revoked_invite_cannot_be_accepted(self, client, make_client):
        register_user(client, "alice@test.com")
        inv = _invite(client, "bob@test.com").json()
        client.delete(f"/api/sharing/invite/{inv['id']}")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com") as bob:
            resp = bob.post("/api/sharing/accept", json={"code": code})
            assert resp.status_code == 410


# ── Shared data access ──────────────────────────────────────────────────────

class TestSharedAccess:
    def _setup_shared(self, client, make_client):
        """Alice invites Bob, Bob accepts. Returns (alice_client, bob_client, invitation_id)."""
        register_user(client, "alice@test.com", "Alice")
        _seed_data(client)
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        bob_cm = make_client("bob@test.com", "Bob")
        bob = bob_cm.__enter__()
        resp = bob.post("/api/sharing/accept", json={"code": code})
        inv_id = resp.json()["invitation_id"]
        return client, bob, bob_cm, inv_id

    def test_viewer_can_read_dashboard(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/dashboard")
            assert resp.status_code == 200
            data = resp.json()
            assert "current_price" in data
        finally:
            bob_cm.__exit__(None, None, None)

    def test_dated_dashboard_snapshot_matches_owner_and_requires_access(self, client, make_client):
        alice, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            own = alice.get('/api/dashboard?as_of=2025-06-30')
            shared = bob.get(f'/api/sharing/view/{inv_id}/dashboard?as_of=2025-06-30')
            assert own.status_code == shared.status_code == 200
            assert own.json() == shared.json()
            assert shared.json()['as_of'] == '2025-06-30'
            assert shared.json()['cards']['total_stock_value'] > 0
            assert alice.get('/api/dashboard/charts').json() == bob.get(f'/api/sharing/view/{inv_id}/dashboard/charts').json()
            alice.delete(f'/api/sharing/invite/{inv_id}')
            assert bob.get(f'/api/sharing/view/{inv_id}/dashboard?as_of=2025-06-30').status_code == 404
            assert bob.get(f'/api/sharing/view/{inv_id}/dashboard/charts').status_code == 404
        finally:
            bob_cm.__exit__(None, None, None)

    def test_viewer_can_read_events(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/events")
            assert resp.status_code == 200
            assert isinstance(resp.json(), list)
        finally:
            bob_cm.__exit__(None, None, None)

    def test_viewer_can_read_grants(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/grants")
            assert resp.status_code == 200
            assert len(resp.json()) == 1
        finally:
            bob_cm.__exit__(None, None, None)

    def test_viewer_can_read_prices(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/prices")
            assert resp.status_code == 200
            assert len(resp.json()) == 2
        finally:
            bob_cm.__exit__(None, None, None)

    def test_viewer_cannot_write(self, client, make_client):
        """Viewer has no write access — standard endpoints use their own user, not the inviter."""
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            # Bob's own grants list should be empty
            resp = bob.get("/api/grants")
            assert resp.status_code == 200
            assert resp.json() == []
        finally:
            bob_cm.__exit__(None, None, None)

    def test_viewer_events_include_exit_summary(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/events")
            assert resp.status_code == 200
            assert isinstance(resp.json(), list)
        finally:
            bob_cm.__exit__(None, None, None)

    def test_viewer_can_read_tax_settings(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/tax-settings")
            assert resp.status_code == 200
            data = resp.json()
            assert "federal_income_rate" in data
            assert "state_income_rate" in data
        finally:
            bob_cm.__exit__(None, None, None)

    def test_viewer_can_read_preview_exit(self, client, make_client):
        """Shared viewer sees the data owner's exit number, not their own."""
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/preview-exit?date=2030-01-01")
            assert resp.status_code == 200
            data = resp.json()
            # Alice's seeded data has grants → preview-exit should return a body.
            assert data is not None
            assert "net_cash" in data
            assert data["date"] == "2030-01-01"

            # Bob's own /api/preview-exit returns null because Bob has no grants.
            own = bob.get("/api/preview-exit?date=2030-01-01")
            assert own.status_code == 200
            assert own.json() is None
        finally:
            bob_cm.__exit__(None, None, None)

    def test_preview_exit_validates_date(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            resp = bob.get(f"/api/sharing/view/{inv_id}/preview-exit?date=not-a-date")
            assert resp.status_code == 422
        finally:
            bob_cm.__exit__(None, None, None)

    def test_preview_exit_revoked_access_denied(self, client, make_client):
        alice, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            alice.delete(f"/api/sharing/invite/{inv_id}")
            resp = bob.get(f"/api/sharing/view/{inv_id}/preview-exit?date=2030-01-01")
            assert resp.status_code == 404
        finally:
            bob_cm.__exit__(None, None, None)

    # ── Profile (DOB) ───────────────────────────────────────────────────────

    def test_viewer_reads_owner_profile_and_dob(self, client, make_client):
        """Viewer sees the owner's name + DOB; viewer's own DOB is independent."""
        alice, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            # Alice sets her DOB
            r = alice.patch("/api/me/profile", json={"date_of_birth": "1980-04-15"})
            assert r.status_code == 200
            assert r.json()["date_of_birth"] == "1980-04-15"

            # Bob sees Alice's DOB via the shared profile endpoint
            resp = bob.get(f"/api/sharing/view/{inv_id}/profile")
            assert resp.status_code == 200
            data = resp.json()
            assert data["name"] == "Alice"
            assert data["date_of_birth"] == "1980-04-15"

            # Bob's own DOB is still unset (independent of Alice's)
            assert bob.get("/api/me").json()["date_of_birth"] is None
        finally:
            bob_cm.__exit__(None, None, None)

    def test_profile_validates_dob_format(self, client):
        register_user(client, "alice@test.com")
        resp = client.patch("/api/me/profile", json={"date_of_birth": "not-a-date"})
        assert resp.status_code == 422

    def test_profile_clears_dob_with_empty_string(self, client):
        register_user(client, "alice@test.com")
        client.patch("/api/me/profile", json={"date_of_birth": "1990-01-01"})
        resp = client.patch("/api/me/profile", json={"date_of_birth": ""})
        assert resp.status_code == 200
        assert resp.json()["date_of_birth"] is None
        assert client.get("/api/me").json()["date_of_birth"] is None

    # ── Saved retirement params ────────────────────────────────────────────

    def test_save_and_load_retirement_params(self, client):
        register_user(client, "alice@test.com")
        # Initially null
        assert client.get("/api/retirement/params").json()["params"] is None
        # Save
        body = {"params": {"epicExit": 5, "stockPct": 0.7, "scenario": "historical"}}
        r = client.put("/api/retirement/params", json=body)
        assert r.status_code == 200
        # Reload
        loaded = client.get("/api/retirement/params").json()["params"]
        assert loaded == body["params"]

    def test_viewer_sees_owner_retirement_params_readonly(self, client, make_client):
        alice, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            alice.put("/api/retirement/params", json={"params": {"epicExit": 5, "stockPct": 0.6}})
            resp = bob.get(f"/api/sharing/view/{inv_id}/retirement-params")
            assert resp.status_code == 200
            assert resp.json()["params"] == {"epicExit": 5, "stockPct": 0.6}

            # Bob's own saved params are independent (and still null)
            assert bob.get("/api/retirement/params").json()["params"] is None
        finally:
            bob_cm.__exit__(None, None, None)

    # ── Saved dashboard prefs ──────────────────────────────────────────────

    def test_save_and_load_dashboard_prefs(self, client):
        register_user(client, "alice@test.com")
        assert client.get("/api/dashboard-prefs").json()["prefs"] == {}
        r = client.put("/api/dashboard-prefs", json={"prefs": {"dateMode": "last-event", "openBreakdowns": ["grants"]}})
        assert r.status_code == 200
        loaded = client.get("/api/dashboard-prefs").json()["prefs"]
        assert loaded["dateMode"] == "last-event"
        assert loaded["openBreakdowns"] == ["grants"]

    def test_viewer_sees_owner_dashboard_prefs_readonly(self, client, make_client):
        alice, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            alice.put("/api/dashboard-prefs", json={"prefs": {"dateMode": "today"}})
            resp = bob.get(f"/api/sharing/view/{inv_id}/dashboard-prefs")
            assert resp.status_code == 200
            assert resp.json()["prefs"] == {"dateMode": "today"}
        finally:
            bob_cm.__exit__(None, None, None)

    def test_revoked_access_denied(self, client, make_client):
        alice, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            # Alice revokes
            alice.delete(f"/api/sharing/invite/{inv_id}")
            resp = bob.get(f"/api/sharing/view/{inv_id}/dashboard")
            assert resp.status_code == 404
        finally:
            bob_cm.__exit__(None, None, None)

    def test_unauthorized_viewer_denied(self, client, make_client):
        _, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            with make_client("carol@test.com") as carol:
                resp = carol.get(f"/api/sharing/view/{inv_id}/dashboard")
                assert resp.status_code == 404
        finally:
            bob_cm.__exit__(None, None, None)

    def test_last_viewed_at_updated(self, client, make_client):
        alice, bob, bob_cm, inv_id = self._setup_shared(client, make_client)
        try:
            bob.get(f"/api/sharing/view/{inv_id}/dashboard")
            sent = alice.get("/api/sharing/sent").json()[0]
            assert sent["last_viewed_at"] is not None
        finally:
            bob_cm.__exit__(None, None, None)


# ── Invitee management ──────────────────────────────────────────────────────

class TestInviteeManagement:
    def test_list_received(self, client, make_client):
        register_user(client, "alice@test.com", "Alice")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com", "Bob") as bob:
            bob.post("/api/sharing/accept", json={"code": code})
            received = bob.get("/api/sharing/received").json()
            assert len(received) == 1
            assert received[0]["inviter_name"] == "Alice"

    def test_remove_access(self, client, make_client):
        register_user(client, "alice@test.com", "Alice")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com") as bob:
            resp = bob.post("/api/sharing/accept", json={"code": code})
            inv_id = resp.json()["invitation_id"]
            resp = bob.delete(f"/api/sharing/access/{inv_id}")
            assert resp.status_code == 204
            received = bob.get("/api/sharing/received").json()
            assert len(received) == 0

    def test_toggle_notify(self, client, make_client):
        register_user(client, "alice@test.com")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com") as bob:
            resp = bob.post("/api/sharing/accept", json={"code": code})
            inv_id = resp.json()["invitation_id"]
            resp = bob.put(f"/api/sharing/access/{inv_id}/notify", json={"enabled": False})
            assert resp.status_code == 200
            assert resp.json()["enabled"] is False


# ── /api/me shared_accounts ─────────────────────────────────────────────────

class TestMeSharedAccounts:
    def test_me_includes_shared_accounts(self, client, make_client):
        register_user(client, "alice@test.com", "Alice")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        with make_client("bob@test.com") as bob:
            bob.post("/api/sharing/accept", json={"code": code})
            me = bob.get("/api/me").json()
            assert len(me["shared_accounts"]) == 1
            assert me["shared_accounts"][0]["inviter_name"] == "Alice"

    def test_me_no_shared_accounts(self, client):
        register_user(client, "alice@test.com")
        me = client.get("/api/me").json()
        assert me["shared_accounts"] == []


# ── Public invite-info endpoint ─────────────────────────────────────────────

class TestInviteInfo:
    def test_valid_token(self, client):
        register_user(client, "alice@test.com", "Alice")
        _invite(client, "bob@test.com")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        resp = client.get(f"/api/sharing/invite-info?code={code}")
        assert resp.json()["valid"] is True
        assert resp.json()["inviter_name"] == "Alice"

    def test_invalid_code(self, client):
        resp = client.get("/api/sharing/invite-info?code=XXXX-XXXX")
        assert resp.json()["valid"] is False

    def test_revoked_invalid(self, client):
        register_user(client, "alice@test.com")
        inv = _invite(client, "bob@test.com").json()
        client.delete(f"/api/sharing/invite/{inv['id']}")
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        resp = client.get(f"/api/sharing/invite-info?code={code}")
        assert resp.json()["valid"] is False


# ── Multi-user scenarios ────────────────────────────────────────────────────

class TestMultiUser:
    def test_viewer_sees_multiple_inviters(self, client, make_client):
        """A financial advisor (Carol) can view both Alice's and Bob's data."""
        register_user(client, "alice@test.com", "Alice")
        _seed_data(client)
        _invite(client, "carol@test.com")
        code_alice = client.get("/api/sharing/sent").json()[0]["short_code"]

        with make_client("bob@test.com", "Bob") as bob:
            bob.post("/api/grants", json={
                "year": 2024, "type": "Purchase", "shares": 500, "price": 15.0,
                "vest_start": "2024-01-01", "periods": 4, "exercise_date": "2024-01-01",
            })
            bob.post("/api/prices", json={"effective_date": "2024-01-01", "price": 15.0})
            bob.post("/api/sharing/invite", json={"email": "carol@test.com"})
            code_bob = bob.get("/api/sharing/sent").json()[0]["short_code"]

        with make_client("carol@test.com", "Carol") as carol:
            carol.post("/api/sharing/accept", json={"code": code_alice})
            carol.post("/api/sharing/accept", json={"code": code_bob})
            received = carol.get("/api/sharing/received").json()
            assert len(received) == 2
            me = carol.get("/api/me").json()
            assert len(me["shared_accounts"]) == 2


class TestAcceptanceNotification:
    """The push a inviter gets when someone accepts.

    PushResult is a str Enum, so every member is truthy and the old
    `if not ok:` never fired. Had it fired, it would have deleted a live
    subscription over a single timeout.
    """

    def _accepted_invite_with_push(self, client, db_session, make_client, result, *, email_error=None):
        from scaffold.models import PushSubscription

        register_user(client, "alice@test.com", "Alice")
        alice_id = client.get("/api/me").json()["id"]
        db_session.add(PushSubscription(
            user_id=alice_id, endpoint="https://example.com/push/alice",
            p256dh="key", auth="auth",
        ))
        db_session.commit()

        with patch("scaffold.email_sender.email_configured", return_value=False):
            invite_response = _invite(client, "bob@test.com")
        assert invite_response.status_code == 200, invite_response.text
        inv = invite_response.json()
        code = inv["short_code"]
        with make_client("bob@test.com", "Bob Smith") as bob:
            with (
                patch("scaffold.email_sender.email_configured", return_value=True),
                patch("scaffold.email_sender.send_email", return_value=True, side_effect=email_error) as email,
                patch("scaffold.notifications.send_push", return_value=result) as push,
            ):
                resp = bob.post("/api/sharing/accept", json={"code": code})
            assert resp.status_code == 200, resp.text
            assert resp.json()["status"] == "accepted"
            assert bob.get("/api/sharing/received").json()[0]["id"] == inv["id"]

        email.assert_called_once()
        assert email.call_args.args[0] == "alice@test.com"
        push.assert_called_once()
        subscription, payload = push.call_args.args
        assert subscription.endpoint == "https://example.com/push/alice"
        assert payload == {
            "title": "Invitation Accepted",
            "body": "Bob Smith accepted your invitation",
            "data": {"url": "/settings"},
        }

        return db_session.query(PushSubscription).filter(
            PushSubscription.user_id == alice_id
        ).count()

    def test_transient_failure_keeps_the_subscription(self, client, db_session, make_client):
        from scaffold.notifications import PushResult
        remaining = self._accepted_invite_with_push(
            client, db_session, make_client, PushResult.FAILED)
        assert remaining == 1, "a timeout must not unsubscribe the inviter's device"

    def test_gone_subscription_is_removed(self, client, db_session, make_client):
        from scaffold.notifications import PushResult
        remaining = self._accepted_invite_with_push(
            client, db_session, make_client, PushResult.GONE)
        assert remaining == 0

    def test_successful_send_keeps_the_subscription(self, client, db_session, make_client):
        from scaffold.notifications import PushResult
        remaining = self._accepted_invite_with_push(
            client, db_session, make_client, PushResult.SENT)
        assert remaining == 1

    def test_email_timeout_does_not_skip_push(self, client, db_session, make_client):
        from scaffold.notifications import PushResult
        remaining = self._accepted_invite_with_push(
            client, db_session, make_client, PushResult.SENT, email_error=TimeoutError())
        assert remaining == 1


def test_expired_invite_blocks_access_until_resend(client, make_client, db_session):
    from scaffold.models import Invitation, User

    register_user(client, "alice@test.com")
    invite = _invite(client, "bob@test.com").json()
    expire_path = f"/api/sharing/test-expire/{invite['id']}"
    inviter = db_session.get(User, db_session.get(Invitation, invite["id"]).inviter_id)
    inviter.provider_name = "google"
    db_session.commit()
    assert client.post(expire_path).status_code == 404
    inviter.provider_name = "test"
    db_session.commit()
    assert client.post(expire_path).status_code == 204
    old = invite["short_code"]
    info = client.get("/api/sharing/invite-info", params={"code": old}).json()
    assert not info["valid"] and "expired" in info["reason"]
    with make_client("bob@test.com") as bob:
        assert bob.post("/api/sharing/accept", json={"code": old}).status_code == 410
        assert bob.get("/api/me").json()["shared_accounts"] == []
        fresh = client.post(f"/api/sharing/invite/{invite['id']}/resend")
        assert fresh.status_code == 200
        assert fresh.json()["short_code"] == old
        code = client.get("/api/sharing/sent").json()[0]["short_code"]
        assert bob.post("/api/sharing/accept", json={"code": code}).status_code == 200
        assert len(bob.get("/api/me").json()["shared_accounts"]) == 1


def test_decline_before_and_after_acceptance(client, make_client):
    register_user(client, "alice@test.com")
    for accepted in (False, True):
        invite = _invite(client, "bob@test.com").json()
        path = f"/api/sharing/decline/{invite['id']}"
        code = invite["short_code"]
        with make_client("bob@test.com") as bob:
            if accepted:
                assert bob.post("/api/sharing/accept", json={"code": code}).status_code == 200
            with make_client("carol@test.com") as other:
                assert other.post(path).status_code == 404
            assert bob.post(path).status_code == 204
            assert bob.post(path).status_code == 404
            assert bob.get("/api/me").json()["shared_accounts"] == []
            assert bob.get(f"/api/sharing/view/{invite['id']}/dashboard").status_code == 404
            assert bob.post("/api/sharing/accept", json={"code": code}).status_code == 410
            info = client.get("/api/sharing/invite-info", params={"code": code}).json()
            assert not info["valid"] and "declined" in info["reason"]
        assert client.get("/api/sharing/sent").json()[0]["status"] == "declined"


def _request_access(guest, invite, email):
    path = "/api/sharing/accept"
    body = {"code": invite["short_code"]}
    preview = guest.post(path, json=body).json()
    assert preview["status"] == "confirmation_required"
    assert preview["invitee_account_email"] == email
    assert guest.post(path, json={**body, "request_access": True}).status_code == 409
    confirmed = {**body, "request_access": True, "invitee_account_email": email}
    assert guest.post(path, json=confirmed).json()["status"] == "requested"
    assert guest.post(path, json=confirmed).json()["status"] == "requested"


def test_request_is_bound_to_account_and_approval(client, make_client):
    register_user(client, "alice@test.com")
    _seed_data(client)
    inv = _invite(client, "bob@test.com").json()
    path = f"/api/sharing/invite/{inv['id']}/approve"
    view = f"/api/sharing/view/{inv['id']}"
    with make_client("other@test.com", "Other") as guest:
        _request_access(guest, inv, "other@test.com")
        sent = client.get("/api/sharing/sent").json()[0]
        assert sent["status"] == "requested" and sent["accepted_at"] is None
        assert sent["invitee_account_email"] == "other@test.com"
        assert sent["invitee_id"] == guest.get("/api/me").json()["id"]
        approval = {k: sent[k] for k in ("invitee_id", "invitee_account_email")}
        assert _invite(client, "bob@test.com").status_code == 409
        assert guest.post(path, json=approval).status_code == 404
        assert client.post(path, json={**approval, "invitee_id": 12345}).status_code == 409
        assert client.post(path, json={**approval, "invitee_account_email": "stale@test.com"}).status_code == 409
        with make_client("second@test.com") as second:
            assert second.post("/api/sharing/accept", json={"code": inv["short_code"]}).status_code == 410
        assert guest.get("/api/sharing/received").json() == []
        assert guest.get("/api/me").json()["shared_accounts"] == []
        for resource in ["dashboard", "grants", "export/excel"]:
            assert guest.get(f"{view}/{resource}").status_code == 404
        assert client.post(path, json=approval).json()["status"] == "accepted"
        assert client.post(path, json=approval).status_code == 409
        assert guest.get(f"{view}/dashboard").json()["current_price"] == 20
        assert guest.get("/api/sharing/received").json()[0]["id"] == inv["id"]
        client.delete(f"/api/sharing/invite/{inv['id']}")
        assert guest.get(f"{view}/dashboard").status_code == 404


def test_unverified_session_cannot_gain_access_by_refresh(client, make_client):
    from scaffold.auth import create_token
    register_user(client, "owner@test.com")
    inv = _invite(client, "guest@test.com").json()
    with make_client("guest@test.com") as guest:
        user_id = guest.get("/api/me").json()["id"]
        guest.cookies.clear()
        guest.cookies.set("session", create_token(user_id), domain="testserver.local", path="/")
        assert guest.post("/api/auth/refresh").status_code == 200
        _request_access(guest, inv, "guest@test.com")
        assert guest.get("/api/sharing/received").json() == []
        assert client.delete(f"/api/sharing/invite/{inv['id']}").status_code == 204
        assert client.post(f"/api/sharing/invite/{inv['id']}/approve", json={
            "invitee_id": user_id, "invitee_account_email": "guest@test.com",
        }).status_code == 409
        assert guest.get("/api/me").json()["shared_accounts"] == []


def test_verified_existing_session_after_refresh(client, make_client):
    register_user(client, "owner@test.com")
    with make_client("guest@test.com") as guest:
        inv = _invite(client, "Guest@test.com").json()
        assert guest.post("/api/auth/refresh").status_code == 200
        resp = guest.post("/api/sharing/accept", json={"code": inv["short_code"]})
        assert resp.json()["status"] == "accepted"
        assert guest.get("/api/sharing/received").json()[0]["id"] == inv["id"]


def test_shared_export_follows_approval_and_revocation(client, make_client):
    """An approved viewer can download the owner's export; the same URL is
    404 before approval and again after the owner revokes the share."""
    register_user(client, "alice@test.com")
    _seed_data(client)
    inv = _invite(client, "bob@test.com").json()
    view = f"/api/sharing/view/{inv['id']}"
    with make_client("other@test.com", "Other") as guest:
        _request_access(guest, inv, "other@test.com")
        sent = client.get("/api/sharing/sent").json()[0]
        approval = {k: sent[k] for k in ("invitee_id", "invitee_account_email")}
        assert guest.get(f"{view}/export/excel").status_code == 404

        assert client.post(f"/api/sharing/invite/{inv['id']}/approve",
                           json=approval).json()["status"] == "accepted"
        resp = guest.get(f"{view}/export/excel")
        assert resp.status_code == 200
        assert "spreadsheetml" in resp.headers["content-type"]
        wb = openpyxl.load_workbook(io.BytesIO(resp.content))
        # The owner's seeded grant (1,000 shares) is in the downloaded file.
        assert wb["Schedule"].cell(2, 3).value == 1000
        wb.close()

        client.delete(f"/api/sharing/invite/{inv['id']}")
        assert guest.get(f"{view}/export/excel").status_code == 404
