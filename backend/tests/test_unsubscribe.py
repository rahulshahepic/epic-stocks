"""Tests for the email unsubscribe system and admin email management."""
import os
from unittest.mock import patch
from tests.conftest import register_user

ADMIN_EMAIL = "admin@example.com"


def _admin_env():
    return patch.dict(os.environ, {"ADMIN_EMAIL": ADMIN_EMAIL})


def _register_admin(client):
    client.post("/api/auth/test-login", json={"email": ADMIN_EMAIL})


# ── Unsubscribe token helpers ──────────────────────────────────────────────

class TestUnsubscribeTokens:
    def test_generate_and_verify(self):
        from scaffold.email_sender import generate_unsubscribe_token, verify_unsubscribe_token
        token = generate_unsubscribe_token("test@example.com", "invite")
        assert verify_unsubscribe_token(token, "test@example.com", "invite")
        assert not verify_unsubscribe_token(token, "other@example.com", "invite")
        assert not verify_unsubscribe_token(token, "test@example.com", "notify")
        assert not verify_unsubscribe_token("badtoken", "test@example.com", "invite")

    def test_case_insensitive(self):
        from scaffold.email_sender import generate_unsubscribe_token, verify_unsubscribe_token
        token = generate_unsubscribe_token("Test@Example.COM", "notify")
        assert verify_unsubscribe_token(token, "test@example.com", "notify")

    def test_unsubscribe_url(self):
        from scaffold.email_sender import unsubscribe_url
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            url = unsubscribe_url("test@example.com", "invite")
            assert "https://example.com/unsubscribe" in url
            assert "token=" in url
            assert "email=test" in url
            assert "type=invite" in url



# ── RFC 8058 one-click unsubscribe ─────────────────────────────────────────

class TestOneClickUnsubscribe:
    """The path Gmail and Outlook actually take.

    Their "Unsubscribe" button POSTs to whatever is in List-Unsubscribe, with
    the fixed body RFC 8058 specifies and no session. For a long time that
    header pointed at the SPA page, so the POST reached static file serving and
    did nothing at all while the message went on advertising one-click support.
    """

    def _headers(self, email="bob@test.com", category="notify"):
        from scaffold.email_sender import list_unsubscribe_headers
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            return list_unsubscribe_headers(email, category)

    def test_header_uri_is_an_endpoint_that_answers_post(self, client):
        """The URI in the header, POSTed to exactly as a mail client would."""
        hdrs = self._headers()
        assert hdrs["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
        uri = hdrs["List-Unsubscribe"].strip("<>")
        assert uri.startswith("https://example.com/api/unsubscribe/one-click?")

        register_user(client, "bob@test.com")
        path = uri[len("https://example.com"):]
        resp = client.post(path, content=b"List-Unsubscribe=One-Click",
                           headers={"Content-Type": "application/x-www-form-urlencoded"})
        assert resp.status_code == 200

        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "notify")
        check = client.get("/api/unsubscribe", params={
            "token": token, "email": "bob@test.com", "type": "notify",
        }).json()
        assert check["already_unsubscribed"] is True

    def test_missing_body_still_unsubscribes(self, client):
        """A client that sends no body still pressed the button."""
        register_user(client, "bob@test.com")
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "notify")
        resp = client.post("/api/unsubscribe/one-click", params={
            "token": token, "email": "bob@test.com", "type": "notify",
        })
        assert resp.status_code == 200

    def test_invite_category_opts_out(self, client):
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("cold@test.com", "invite")
        resp = client.post("/api/unsubscribe/one-click", params={
            "token": token, "email": "cold@test.com", "type": "invite",
        })
        assert resp.status_code == 200
        check = client.get("/api/unsubscribe", params={
            "token": token, "email": "cold@test.com", "type": "invite",
        }).json()
        assert check["already_unsubscribed"] is True

    def test_bad_token_is_refused(self, client):
        resp = client.post("/api/unsubscribe/one-click", params={
            "token": "nope", "email": "bob@test.com", "type": "notify",
        })
        assert resp.status_code == 403

    def test_bad_type_is_refused(self, client):
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "notify")
        resp = client.post("/api/unsubscribe/one-click", params={
            "token": token, "email": "bob@test.com", "type": "everything",
        })
        assert resp.status_code == 400

    def test_get_does_not_unsubscribe(self, client):
        """A link scanner opens every URL in a message before it is delivered.

        If GET unsubscribed, the gateway protecting the recipient would do it
        for them — which is the whole reason RFC 8058 asks for a POST.
        """
        register_user(client, "bob@test.com")
        client.put("/api/notifications/email?enabled=true", json={})
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "notify")
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            resp = client.get("/api/unsubscribe/one-click", params={
                "token": token, "email": "bob@test.com", "type": "notify",
            }, follow_redirects=False)
        assert resp.status_code == 302
        assert resp.headers["location"].startswith("https://example.com/unsubscribe?")

        check = client.get("/api/unsubscribe", params={
            "token": token, "email": "bob@test.com", "type": "notify",
        }).json()
        assert check["already_unsubscribed"] is False

    def test_get_does_not_mint_a_token_for_an_arbitrary_address(self, client):
        """The redirect carries the token it was given, never a fresh one.

        Rebuilding the destination with a newly minted token would turn this
        into an oracle: name any address, receive a working unsubscribe link
        for it.
        """
        from scaffold.email_sender import generate_unsubscribe_token
        real = generate_unsubscribe_token("victim@test.com", "notify")
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            resp = client.get("/api/unsubscribe/one-click", params={
                "token": "garbage", "email": "victim@test.com", "type": "notify",
            }, follow_redirects=False)
        assert resp.status_code == 302
        assert real not in resp.headers["location"]
        assert "garbage" in resp.headers["location"]

    def test_get_cannot_shape_the_location_header(self, client):
        """Everything on the redirect is re-encoded, so no CR/LF gets through."""
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            resp = client.get("/api/unsubscribe/one-click", params={
                "token": "a\r\nX-Injected: yes", "email": "bob@test.com", "type": "notify",
            }, follow_redirects=False)
        location = resp.headers["location"]
        assert "\r" not in location and "\n" not in location
        assert "x-injected" not in resp.headers

    def test_plus_addressed_recipient_can_unsubscribe(self):
        """A query string decodes "+" as a space.

        Left unencoded, bob+epic@… came back as "bob epic@…", hashed to
        something else, and the recipient was told their own link was invalid.
        """
        from urllib.parse import parse_qs, urlparse
        from scaffold.email_sender import unsubscribe_url, verify_unsubscribe_token
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            url = unsubscribe_url("bob+epic@test.com", "notify")
        params = parse_qs(urlparse(url).query)
        assert params["email"] == ["bob+epic@test.com"]
        assert verify_unsubscribe_token(params["token"][0], params["email"][0], params["type"][0])

    def test_one_click_is_not_advertised_over_plain_http(self):
        """RFC 8058 §7 requires an https URI, and a client may ignore anything
        else — so promising one-click from a dev APP_URL promises nothing."""
        from scaffold.email_sender import list_unsubscribe_headers
        with patch.dict(os.environ, {"APP_URL": "http://localhost:5173"}):
            hdrs = list_unsubscribe_headers("bob@test.com", "notify")
        assert "List-Unsubscribe" in hdrs
        assert "List-Unsubscribe-Post" not in hdrs


# ── Unsubscribe API ────────────────────────────────────────────────────────

class TestUnsubscribeAPI:
    def test_check_valid_token(self, client):
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "invite")
        resp = client.get("/api/unsubscribe", params={
            "token": token, "email": "bob@test.com", "type": "invite"
        })
        assert resp.status_code == 200
        data = resp.json()
        assert data["valid"] is True
        assert data["already_unsubscribed"] is False

    def test_check_invalid_token(self, client):
        resp = client.get("/api/unsubscribe", params={
            "token": "bad", "email": "bob@test.com", "type": "invite"
        })
        assert resp.status_code == 200
        data = resp.json()
        assert data["valid"] is False

    def test_check_invalid_type(self, client):
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "invite")
        resp = client.get("/api/unsubscribe", params={
            "token": token, "email": "bob@test.com", "type": "bad"
        })
        assert resp.status_code == 200
        assert resp.json()["valid"] is False

    def test_process_invite_unsubscribe(self, client):
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "invite")
        resp = client.post("/api/unsubscribe", json={
            "token": token, "email": "bob@test.com", "type": "invite"
        })
        assert resp.status_code == 200
        assert resp.json()["success"] is True

        # Verify opt-out is recorded
        resp2 = client.get("/api/unsubscribe", params={
            "token": token, "email": "bob@test.com", "type": "invite"
        })
        assert resp2.json()["already_unsubscribed"] is True

    def test_process_notify_unsubscribe(self, client):
        register_user(client, "bob@test.com")
        # Enable email prefs first
        client.put("/api/notifications/email?enabled=true")

        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "notify")
        resp = client.post("/api/unsubscribe", json={
            "token": token, "email": "bob@test.com", "type": "notify"
        })
        assert resp.status_code == 200

        # Verify email notifications are disabled
        resp2 = client.get("/api/unsubscribe", params={
            "token": token, "email": "bob@test.com", "type": "notify"
        })
        assert resp2.json()["already_unsubscribed"] is True

    def test_process_invalid_token_rejected(self, client):
        resp = client.post("/api/unsubscribe", json={
            "token": "bad", "email": "bob@test.com", "type": "invite"
        })
        assert resp.status_code == 403

    def test_idempotent_unsubscribe(self, client):
        from scaffold.email_sender import generate_unsubscribe_token
        token = generate_unsubscribe_token("bob@test.com", "invite")
        # First unsubscribe
        resp1 = client.post("/api/unsubscribe", json={
            "token": token, "email": "bob@test.com", "type": "invite"
        })
        assert resp1.status_code == 200
        # Second unsubscribe (idempotent)
        resp2 = client.post("/api/unsubscribe", json={
            "token": token, "email": "bob@test.com", "type": "invite"
        })
        assert resp2.status_code == 200

    def test_self_unsubscribe_notify(self, client):
        """Authenticated /self endpoint works without a token (expired-link fallback)."""
        register_user(client, "self-unsub@test.com")
        client.put("/api/notifications/email?enabled=true")

        resp = client.post("/api/unsubscribe/self?type=notify")
        assert resp.status_code == 200
        assert resp.json()["success"] is True

        # Email prefs should now be disabled
        pref = client.get("/api/notifications/email").json()
        assert pref["enabled"] is False

    def test_self_unsubscribe_invite(self, client):
        register_user(client, "self-unsub-inv@test.com")

        resp = client.post("/api/unsubscribe/self?type=invite")
        assert resp.status_code == 200
        assert resp.json()["success"] is True

        # Email should now be on the opt-out list
        from tests.conftest import TEST_ENGINE
        from sqlalchemy import text
        with TEST_ENGINE.connect() as conn:
            row = conn.execute(
                text("SELECT 1 FROM invitation_opt_outs WHERE email = 'self-unsub-inv@test.com'")
            ).fetchone()
        assert row is not None

    def test_self_unsubscribe_requires_auth(self, client):
        # No login — should get 401
        from starlette.testclient import TestClient
        from main import app
        with TestClient(app) as anon:
            resp = anon.post("/api/unsubscribe/self?type=notify")
        assert resp.status_code == 401

    def test_self_unsubscribe_invalid_type(self, client):
        register_user(client, "self-unsub-bad@test.com")
        resp = client.post("/api/unsubscribe/self?type=bad")
        assert resp.status_code == 400


# ── Invitation opt-out blocks sending ──────────────────────────────────────

class TestOptOutBlocksInvites:
    def test_opted_out_email_cannot_be_invited(self, client):
        from scaffold.email_sender import generate_unsubscribe_token
        # Bob opts out
        token = generate_unsubscribe_token("bob@test.com", "invite")
        client.post("/api/unsubscribe", json={
            "token": token, "email": "bob@test.com", "type": "invite"
        })
        # Alice tries to invite Bob
        register_user(client, "alice@test.com")
        resp = client.post("/api/sharing/invite", json={"email": "bob@test.com"})
        assert resp.status_code == 422
        assert "opted out" in resp.json()["detail"]

    def test_unsubscribe_declines_pending_invites(self, client, make_client):
        """When a recipient unsubscribes, all pending invites to them should be declined."""
        from scaffold.email_sender import generate_unsubscribe_token
        # Alice invites Bob
        with make_client("alice@test.com", "Alice") as alice:
            alice.post("/api/sharing/invite", json={"email": "bob@test.com"})
            sent = alice.get("/api/sharing/sent").json()
            assert len(sent) == 1
            assert sent[0]["status"] == "pending"

        # Bob unsubscribes
        unsub_token = generate_unsubscribe_token("bob@test.com", "invite")
        resp = client.post("/api/unsubscribe", json={
            "token": unsub_token, "email": "bob@test.com", "type": "invite"
        })
        assert resp.status_code == 200

        # Alice's invite should now be declined
        with make_client("alice@test.com", "Alice") as alice:
            sent = alice.get("/api/sharing/sent").json()
            assert len(sent) == 1
            assert sent[0]["status"] == "declined"

    def test_resend_blocked_after_recipient_opts_out(self, client, make_client):
        """Resending an invite should fail if the recipient has opted out."""
        from scaffold.email_sender import generate_unsubscribe_token
        # Alice invites Bob
        with make_client("alice@test.com", "Alice") as alice:
            alice.post("/api/sharing/invite", json={"email": "bob@test.com"})
            sent = alice.get("/api/sharing/sent").json()
            invite_id = sent[0]["id"]

        # Bob unsubscribes — this also declines the invite
        unsub_token = generate_unsubscribe_token("bob@test.com", "invite")
        client.post("/api/unsubscribe", json={
            "token": unsub_token, "email": "bob@test.com", "type": "invite"
        })

        # Alice tries to resend — should fail (invite is now declined, not pending)
        with make_client("alice@test.com", "Alice") as alice:
            resp = alice.post(f"/api/sharing/invite/{invite_id}/resend")
            assert resp.status_code == 422


# ── Sending block ──────────────────────────────────────────────────────────

class TestSendingBlock:
    def test_blocked_user_cannot_send(self, client, make_client):
        with _admin_env():
            _register_admin(client)
            # Create a user
            with make_client("alice@test.com") as alice:
                # Admin blocks alice from sending
                me = alice.get("/api/me").json()
                client.post(f"/api/admin/users/{me['id']}/block-sending", json={"reason": "abuse"})
                # Alice tries to invite
                resp = alice.post("/api/sharing/invite", json={"email": "bob@test.com"})
                assert resp.status_code == 403
                assert "restricted" in resp.json()["detail"]

    def test_unblock_allows_sending(self, client, make_client):
        with _admin_env():
            _register_admin(client)
            with make_client("alice@test.com") as alice:
                me = alice.get("/api/me").json()
                # Block then unblock
                client.post(f"/api/admin/users/{me['id']}/block-sending", json={"reason": "test"})
                client.delete(f"/api/admin/users/{me['id']}/block-sending")
                # Alice can now invite
                resp = alice.post("/api/sharing/invite", json={"email": "bob@test.com"})
                assert resp.status_code == 200


# ── Admin email lookup ─────────────────────────────────────────────────────

class TestAdminEmailLookup:
    def test_lookup_existing_user(self, client):
        with _admin_env():
            _register_admin(client)
            register_user(client, "alice@test.com", "Alice")
            _register_admin(client)  # re-login as admin
            resp = client.get("/api/admin/email-lookup", params={"email": "alice@test.com"})
            assert resp.status_code == 200
            data = resp.json()
            assert data["has_account"] is True
            assert data["user_name"] == "Alice"
            assert data["invitation_opt_out"] is False

    def test_lookup_nonexistent(self, client):
        with _admin_env():
            _register_admin(client)
            resp = client.get("/api/admin/email-lookup", params={"email": "nobody@test.com"})
            assert resp.status_code == 200
            data = resp.json()
            assert data["has_account"] is False

    def test_lookup_shows_opt_out(self, client):
        with _admin_env():
            _register_admin(client)
            from scaffold.email_sender import generate_unsubscribe_token
            token = generate_unsubscribe_token("bob@test.com", "invite")
            client.post("/api/unsubscribe", json={
                "token": token, "email": "bob@test.com", "type": "invite"
            })
            resp = client.get("/api/admin/email-lookup", params={"email": "bob@test.com"})
            data = resp.json()
            assert data["invitation_opt_out"] is True
            assert data["opt_out_id"] is not None


# ── Admin user detail ──────────────────────────────────────────────────────

class TestAdminUserDetail:
    def test_user_detail(self, client, make_client):
        with _admin_env():
            _register_admin(client)
            with make_client("alice@test.com", "Alice") as alice:
                me = alice.get("/api/me").json()

            resp = client.get(f"/api/admin/users/{me['id']}/detail")
            assert resp.status_code == 200
            data = resp.json()
            assert data["email"] == "alice@test.com"
            assert data["name"] == "Alice"
            assert isinstance(data["invitations_sent"], list)
            assert isinstance(data["invitations_received"], list)

    def test_user_detail_not_found(self, client):
        with _admin_env():
            _register_admin(client)
            resp = client.get("/api/admin/users/99999/detail")
            assert resp.status_code == 404


# ── Admin opt-out clearing ─────────────────────────────────────────────────

class TestAdminOptOutClearing:
    def test_clear_opt_out_by_id(self, client):
        with _admin_env():
            _register_admin(client)
            from scaffold.email_sender import generate_unsubscribe_token
            token = generate_unsubscribe_token("bob@test.com", "invite")
            client.post("/api/unsubscribe", json={
                "token": token, "email": "bob@test.com", "type": "invite"
            })
            # Find the opt-out id
            lookup = client.get("/api/admin/email-lookup", params={"email": "bob@test.com"}).json()
            opt_out_id = lookup["opt_out_id"]

            resp = client.delete(f"/api/admin/opt-outs/{opt_out_id}")
            assert resp.status_code == 204

            # Verify it's cleared
            lookup2 = client.get("/api/admin/email-lookup", params={"email": "bob@test.com"}).json()
            assert lookup2["invitation_opt_out"] is False

    def test_clear_opt_out_by_email(self, client):
        with _admin_env():
            _register_admin(client)
            from scaffold.email_sender import generate_unsubscribe_token
            token = generate_unsubscribe_token("carol@test.com", "invite")
            client.post("/api/unsubscribe", json={
                "token": token, "email": "carol@test.com", "type": "invite"
            })

            resp = client.delete("/api/admin/opt-outs", params={"email": "carol@test.com"})
            assert resp.status_code == 204


# ── Admin reset invitations ───────────────────────────────────────────────

class TestAdminResetInvitations:
    def test_reset_revokes_sent_and_received(self, client, make_client):
        with _admin_env():
            _register_admin(client)

            with make_client("alice@test.com", "Alice") as alice:
                alice.post("/api/sharing/invite", json={"email": "bob@test.com"})
                sent = alice.get("/api/sharing/sent").json()
                assert len(sent) == 1
                invite_token = sent[0]["short_code"].replace("-", "")

                # Bob accepts
                with make_client("bob@test.com", "Bob") as bob:
                    bob.post("/api/sharing/accept", json={"code": invite_token})

                alice_me = alice.get("/api/me").json()

            # Admin resets Alice's invitations
            resp = client.post(f"/api/admin/users/{alice_me['id']}/reset-invitations")
            assert resp.status_code == 200
            data = resp.json()
            assert data["revoked_sent"] == 1

            # Verify Bob no longer has access
            with make_client("bob@test.com", "Bob") as bob:
                received = bob.get("/api/sharing/received").json()
                assert len(received) == 0


# ── Admin re-enable email ─────────────────────────────────────────────────

class TestAdminReenableEmail:
    def test_reenable_after_unsubscribe(self, client):
        with _admin_env():
            _register_admin(client)
            register_user(client, "alice@test.com")
            client.put("/api/notifications/email?enabled=true")

            # Alice unsubscribes
            from scaffold.email_sender import generate_unsubscribe_token
            token = generate_unsubscribe_token("alice@test.com", "notify")
            client.post("/api/unsubscribe", json={
                "token": token, "email": "alice@test.com", "type": "notify"
            })

            # Re-login as admin
            _register_admin(client)
            me_resp = client.get("/api/admin/email-lookup", params={"email": "alice@test.com"}).json()
            assert me_resp["email_notifications_enabled"] is False

            # Admin re-enables
            resp = client.post(f"/api/admin/users/{me_resp['user_id']}/reenable-email")
            assert resp.status_code == 200

            lookup = client.get("/api/admin/email-lookup", params={"email": "alice@test.com"}).json()
            assert lookup["email_notifications_enabled"] is True


# ── Email footer inclusion ─────────────────────────────────────────────────

class TestEmailFooters:
    def test_invitation_email_has_unsubscribe(self):
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            from scaffold.email_sender import build_invitation_email
            _, text, html, hdrs = build_invitation_email("Alice", "tok123", "ABCD-EFGH", "bob@test.com")
            assert "unsubscribe" in text.lower()
            assert "unsubscribe" in html.lower()
            assert "bob@test.com" in text or "bob" in text
            assert "List-Unsubscribe" in hdrs
            assert "List-Unsubscribe-Post" in hdrs
            assert "One-Click" in hdrs["List-Unsubscribe-Post"]

    def test_invitation_email_disclaims_epic_affiliation(self):
        """An invite is a cold ask to sign in with a work account. It has to say
        whose app this is, or it reads as phishing."""
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            from scaffold.email_sender import build_invitation_email
            _, text, html, _ = build_invitation_email("Alice", "tok123", "ABCD-EFGH", "bob@test.com")
            for body in (text, html):
                assert "Epic Stocks is an independent, personal project" in body
                assert "not built, endorsed, or supported by Epic Systems Corporation" in body

    def test_event_email_has_unsubscribe(self):
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            from scaffold.email_sender import build_event_email
            events = [{"event_type": "Vesting"}]
            _, text, html, hdrs = build_event_email(events, recipient_email="alice@test.com")
            assert "unsubscribe" in text.lower()
            assert "unsubscribe" in html.lower()
            assert "List-Unsubscribe" in hdrs

    def test_event_email_no_footer_without_recipient(self):
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            from scaffold.email_sender import build_event_email
            events = [{"event_type": "Vesting"}]
            _, text, html, hdrs = build_event_email(events)
            # No unsubscribe without recipient
            assert "unsubscribe" not in text.lower()
            assert hdrs == {}


# ============================================================
# Hostile input on the public unsubscribe routes
# ============================================================

class TestUnsubscribeHostileInput:
    """These routes take an HMAC off a query string and need no session.

    A token is arbitrary text, so anything the verifier cannot cope with is an
    unauthenticated 500 — and each 500 writes an error_logs row that the
    nightly trim uses to push a real traceback out of the 500-row window.
    """

    def test_non_ascii_token_is_rejected_not_crashed(self):
        from scaffold.email_sender import verify_unsubscribe_token
        # hmac.compare_digest raises TypeError on a str with non-ASCII in it.
        assert verify_unsubscribe_token("é", "alice@test.com", "notify") is False
        assert verify_unsubscribe_token("tokén", "alice@test.com", "invite") is False

    def test_empty_and_none_token_rejected(self):
        from scaffold.email_sender import verify_unsubscribe_token
        assert verify_unsubscribe_token("", "alice@test.com", "notify") is False
        assert verify_unsubscribe_token(None, "alice@test.com", "notify") is False

    def test_valid_token_still_verifies(self):
        """The guard must not have broken the thing it guards."""
        from scaffold.email_sender import (generate_unsubscribe_token,
                                           verify_unsubscribe_token)
        token = generate_unsubscribe_token("alice@test.com", "notify")
        assert verify_unsubscribe_token(token, "alice@test.com", "notify") is True
        assert verify_unsubscribe_token(token, "alice@test.com", "invite") is False

    def test_get_with_non_ascii_token_is_not_a_500(self, client):
        resp = client.get("/api/unsubscribe",
                          params={"token": "é", "email": "a@test.com", "type": "notify"})
        assert resp.status_code == 200
        assert resp.json()["valid"] is False

    def test_post_with_non_ascii_token_is_not_a_500(self, client):
        resp = client.post("/api/unsubscribe",
                           json={"token": "é", "email": "a@test.com", "type": "notify"})
        assert resp.status_code == 403

    def test_public_routes_are_rate_limited(self, client):
        """Wired through scaffold.rate_limit, which is a no-op under E2E_TEST.

        The shared (Redis-backed) variant specifically: a per-process limit on
        an anonymous route resets on every deploy and multiplies by worker.
        """
        from unittest.mock import patch as upatch
        with upatch("scaffold.rate_limit.check_rate_ip_shared") as limiter:
            client.get("/api/unsubscribe",
                       params={"token": "x", "email": "a@test.com", "type": "notify"})
            assert limiter.called, "GET /api/unsubscribe is not rate limited"
        with upatch("scaffold.rate_limit.check_rate_ip_shared") as limiter:
            client.post("/api/unsubscribe",
                        json={"token": "x", "email": "a@test.com", "type": "notify"})
            assert limiter.called, "POST /api/unsubscribe is not rate limited"


class TestInvitationEmailProvenance:
    """An invitation is a cold mail whose display name its sender chooses.

    "Epic IT Security" is a valid Google display name, and the mail links to
    the real login page, so the account it actually came from has to be visible
    next to the name.
    """

    def test_body_shows_the_sending_account(self):
        from scaffold.email_sender import build_invitation_email
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            _, text, html, _ = build_invitation_email(
                "Epic IT Security", "tok", "ABCD-EFGH", "bob@test.com",
                inviter_email="mallory@gmail.com",
            )
        assert "mallory@gmail.com" in text
        assert "mallory@gmail.com" in html

    def test_display_name_is_escaped_and_bounded(self):
        from scaffold.email_sender import MAX_INVITER_NAME, build_invitation_email
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            _, _, html, _ = build_invitation_email(
                "<script>alert(1)</script>" + "A" * 500, "tok", "ABCD-EFGH",
                "bob@test.com", inviter_email="mallory@gmail.com",
            )
        assert "<script>" not in html
        assert "A" * (MAX_INVITER_NAME + 1) not in html

    def test_still_works_without_an_inviter_address(self):
        from scaffold.email_sender import build_invitation_email
        with patch.dict(os.environ, {"APP_URL": "https://example.com"}):
            subject, text, html, _ = build_invitation_email(
                "Alice", "tok", "ABCD-EFGH", "bob@test.com")
        assert "Alice" in subject and "Alice" in text and "Alice" in html


def test_admin_reset_removes_received_access_and_preserves_other_guests(client, make_client):
    with _admin_env():
        _register_admin(client)
        with make_client("owner@test.com") as owner, make_client("guest@test.com") as guest:
            target = guest.get("/api/me").json()["id"]
            reset = f"/api/admin/users/{target}/reset-invitations"
            invite = owner.post("/api/sharing/invite", json={"email": "guest@test.com"}).json()
            assert guest.post("/api/sharing/accept", json={"code": invite["short_code"]}).status_code == 200
            assert guest.post("/api/sharing/invite", json={"email": "other@test.com"}).status_code == 200
            assert owner.post("/api/sharing/invite", json={"email": "spare@test.com"}).status_code == 200
            assert owner.post(reset).status_code == 403
            assert len(guest.get("/api/me").json()["shared_accounts"]) == 1
            assert client.post(reset).json() == {"revoked_sent": 1, "access_removed": 1}
            assert guest.get("/api/me").json()["shared_accounts"] == []
            assert guest.get(f"/api/sharing/view/{invite['id']}/dashboard").status_code == 404
            assert guest.get("/api/sharing/sent").json()[0]["status"] == "revoked"
            assert {i["invitee_email"]: i["status"] for i in owner.get("/api/sharing/sent").json()} == {
                "guest@test.com": "revoked", "spare@test.com": "pending",
            }
            assert client.post(reset).json() == {"revoked_sent": 0, "access_removed": 0}


def test_invitation_email_describes_sender_approval():
    from scaffold.email_sender import build_invitation_email
    _, text, html, _ = build_invitation_email("Alice", "tok", "ABCD-EFGH")
    for message in (text, html):
        assert "verified email address" in message
        assert "sender to approve your account" in message


def test_requested_access_is_cancelled_by_unsubscribe_and_admin_reset(client, make_client):
    from scaffold.email_sender import generate_unsubscribe_token
    with _admin_env():
        _register_admin(client)
        with make_client("owner@test.com") as owner, make_client("guest@test.com") as guest:
            for action in ["unsubscribe", "sender", "guest"]:
                email = f"{action}@example.com"
                inv = owner.post("/api/sharing/invite", json={"email": email}).json()
                request = {"code": inv["short_code"], "request_access": True, "invitee_account_email": "guest@test.com"}
                assert guest.post("/api/sharing/accept", json=request).json()["status"] == "requested"
                if action == "unsubscribe":
                    assert client.post("/api/unsubscribe", json={
                        "token": generate_unsubscribe_token(email, "invite"), "email": email, "type": "invite",
                    }).status_code == 200
                else:
                    target = (owner if action == "sender" else guest).get("/api/me").json()["id"]
                    assert client.post(f"/api/admin/users/{target}/reset-invitations").status_code == 200
                approval = {"invitee_id": guest.get("/api/me").json()["id"], "invitee_account_email": "guest@test.com"}
                assert owner.post(f"/api/sharing/invite/{inv['id']}/approve", json=approval).status_code == 409
                assert guest.get("/api/sharing/received").json() == []
