"""Real MCP consent, browser pairing, fixture handoff and rejection boundaries."""
from datetime import datetime, timedelta, timezone
import json
import re

import httpx
import pytest
from starlette.testclient import TestClient

from main import app
from scaffold import staging_review, test_users
from scaffold.models import InternalTestAccount, StagingReviewPair
from scaffold.oauth.models import OAuthGrant
from services import staging_review_claims
from tests.conftest import register_user
from tests.test_mcp_admin import _connect_admin, _rpc

HEAD = "a" * 40
PR = 947
BASE = "https://staging.epic-stocks.com"
STAMP = datetime(2026, 1, 1, tzinfo=timezone.utc)


def pr(head=HEAD, **kwargs):
    return {"number": PR, "base": {"ref": "staging", "repo": {"full_name": staging_review_claims.REPO}},
            "head": {"sha": head, "repo": {"full_name": staging_review_claims.REPO}},
            "state": "open", "draft": False, "body": "Implemented by: Codex",
            "labels": [{"name": "Implemented by: Codex"}, {"name": "Under Review"}], **kwargs}


def comment(line, seconds, owner="rahulshahepic"):
    return {"body": line, "user": {"login": owner}, "created_at": (STAMP + timedelta(seconds=seconds)).isoformat()}


def comments(head=HEAD):
    return [comment(f"Review request: head {head}", 0),
            comment(f"Review claim: Claude (Claude review routine), head {head}", 20)]


@pytest.fixture()
def stage(client, monkeypatch):
    client.base_url = httpx.URL(BASE)
    monkeypatch.setenv("ADMIN_EMAIL", "owner@example.invalid")
    register_user(client, "owner@example.invalid")
    monkeypatch.setenv("DOMAIN", "staging.epic-stocks.com")
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setattr(staging_review_claims, "_pull", lambda _: pr())
    monkeypatch.setattr(staging_review_claims, "_comments", lambda _: comments())
    return client


def call(client, token, name, **args):
    result = _rpc(client, token, "tools/call", {"name": name, "arguments": args})
    if result.get("isError"):
        return result
    return json.loads(result["content"][0]["text"])


def browser_pair(browser):
    response = browser.get(staging_review.LOGIN_PATH)
    assert response.status_code == 200, response.text
    assert "HttpOnly" in response.headers["set-cookie"]
    assert "Secure" in response.headers["set-cookie"]
    assert response.headers["cache-control"] == "no-store"
    pairing = re.search(r'name="pairing_id" value="([0-9a-f]{64})"', response.text)[1]
    cookie = browser.cookies.get("staging_review_browser")
    assert cookie not in response.text and cookie != pairing
    return pairing


def finish(browser, pairing, origin=BASE):
    return browser.post(staging_review.LOGIN_PATH, data={"pairing_id": pairing}, headers={"Origin": origin},
                        follow_redirects=False)


def prepare(stage, token):
    result = call(stage, token, "admin_prepare_review_account", pr=PR, head=HEAD, scenario="established")
    assert result["account_id"] > 0
    assert not {"password", "login", "token", "cookie"} & result.keys()
    return result["account_id"]


def approve(stage, token, account, pairing, reviewer):
    return call(stage, token, "admin_pair_review_browser", account_id=account, head=HEAD,
                pairing_id=pairing, reviewer=reviewer)


@pytest.mark.parametrize("admin_permissions", ["review-only", "read-write", "direct-sensitive"])
def test_separate_named_consent_and_shared_fixture(stage, db_session, admin_permissions):
    scopes = stage.get("/.well-known/oauth-protected-resource/admin-mcp").json()["scopes_supported"]
    assert "admin:review:codex" in scopes and "admin:review" not in scopes
    codex_scopes = ["admin:review:codex"]
    claude_scopes = ["admin:review:claude"]
    if admin_permissions != "review-only":
        codex_scopes += ["admin:read"]
        codex_scopes += (["admin:write"] if admin_permissions == "read-write" else
                         ["admin:operate", "admin:reports:sensitive"])
        claude_scopes += ["admin:read"]
    codex_grant = _connect_admin(stage, codex_scopes)
    claude_grant = _connect_admin(stage, claude_scopes)
    assert set(codex_grant["scope"].split()) == set(codex_scopes)
    assert set(claude_grant["scope"].split()) == set(claude_scopes)
    codex, claude = codex_grant["access_token"], claude_grant["access_token"]
    read = _connect_admin(stage)["access_token"]
    review_tools = {"admin_prepare_review_account", "admin_pair_review_browser"}
    codex_tools = {t["name"] for t in _rpc(stage, codex, "tools/list")["tools"]}
    claude_tools = {t["name"] for t in _rpc(stage, claude, "tools/list")["tools"]}
    if admin_permissions != "review-only":
        assert review_tools | {"admin_deployment_status", "admin_set_report_status"} <= codex_tools
        assert ("admin_private_report" in codex_tools) == (admin_permissions == "direct-sensitive")
        assert review_tools | {"admin_deployment_status"} <= claude_tools
        assert not {"admin_set_report_status", "admin_private_report"} & claude_tools
        assert call(stage, codex, "admin_deployment_status")["environment"] == "staging"
    else:
        assert codex_tools == claude_tools == review_tools
    assert all(t["name"] != "admin_prepare_review_account" for t in _rpc(stage, read, "tools/list")["tools"])
    assert call(stage, read, "admin_prepare_review_account", pr=PR, head=HEAD).get("isError")
    assert call(stage, claude, "admin_prepare_review_account", pr=PR, head=HEAD).get("isError")
    account = prepare(stage, codex)
    assert prepare(stage, codex) == account
    with TestClient(app, base_url=BASE) as author, TestClient(app, base_url=BASE) as reviewer:
        first, second = browser_pair(author), browser_pair(reviewer)
        assert first != second
        assert finish(reviewer, second).status_code == 409
        assert approve(stage, codex, account, first, False)["account_id"] == account
        assert approve(stage, codex, account, second, True).get("isError")
        assert approve(stage, claude, account, second, False).get("isError")
        assert approve(stage, claude, account, second, True)["account_id"] == account
        assert finish(author, first).status_code == 303
        assert finish(reviewer, second).status_code == 303
        assert author.cookies.get("session") != reviewer.cookies.get("session")
        assert author.get("/api/me").json()["test_user_account"]["id"] == account
        assert reviewer.get("/api/me").json()["test_user_account"]["id"] == account
        assert reviewer.get("/api/grants").json()
        assert author.post("/api/prices", json={"effective_date": "2043-01-01", "price": 1000}).status_code == 201
        assert any(p["effective_date"] == "2043-01-01" and p["price"] == 1000 for p in reviewer.get("/api/prices").json())
        assert reviewer.get("/api/admin/test-users").status_code == 403
        assert reviewer.get("/api/sharing").status_code == 403
        assert reviewer.get("/admin-mcp").status_code == 405
        # Refresh cannot strip the revocable review-session grant binding.
        old_cookie = reviewer.cookies.get("session")
        assert reviewer.post("/api/auth/refresh").status_code == 200
        assert reviewer.cookies.get("session") == old_cookie
        grant = db_session.query(OAuthGrant).filter(OAuthGrant.scope.contains("admin:review:claude")).one()
        db_session.delete(grant)
        db_session.commit()
        assert reviewer.get("/api/prices").status_code == 401
        assert author.get("/api/prices").status_code == 200
    row = db_session.get(InternalTestAccount, account)
    assert row.review_pr == PR and row.review_implementer == "Codex"


def test_wrong_browser_cross_origin_replay_and_expiry(stage, db_session):
    codex = _connect_admin(stage, ["admin:review:codex"])["access_token"]
    account = prepare(stage, codex)
    with TestClient(app, base_url=BASE) as a, TestClient(app, base_url=BASE) as b:
        pair = browser_pair(a)
        browser_pair(b)
        assert approve(stage, codex, account, pair, False)["account_id"] == account
        assert finish(b, pair).status_code == 403
        assert finish(a, pair, "https://epic-stocks.com").status_code == 403
        secret = a.cookies.get("staging_review_browser")
        assert finish(a, pair).status_code == 303
        assert approve(stage, codex, account, pair, False).get("isError")
        # Restore the original browser secret to test DB consumption itself,
        # rather than depending on the browser deleting the cookie.
        b.cookies.clear()
        b.cookies.set("staging_review_browser", secret, domain="staging.epic-stocks.com", path=staging_review.LOGIN_PATH)
        assert finish(b, pair).status_code == 409
        fresh = browser_pair(b)
        assert approve(stage, codex, account, fresh, False)["account_id"] == account
        row = db_session.get(StagingReviewPair, fresh)
        row.expires_at = test_users.now() - timedelta(seconds=1)
        db_session.commit()
        assert finish(b, fresh).status_code == 409


def test_production_and_stale_or_wrong_claim_refused(stage, db_session, monkeypatch):
    codex = _connect_admin(stage, ["admin:review:codex"])["access_token"]
    claude = _connect_admin(stage, ["admin:review:claude", "admin:read"])["access_token"]
    account = prepare(stage, codex)
    with TestClient(app, base_url=BASE) as browser:
        pair = browser_pair(browser)
        monkeypatch.setattr(staging_review_claims, "_comments", lambda _: comments("b" * 40))
        assert approve(stage, claude, account, pair, True).get("isError")
        monkeypatch.setattr(staging_review_claims, "_comments", lambda _: comments())
        assert approve(stage, claude, account, pair, True)["account_id"] == account
        monkeypatch.setattr(staging_review_claims, "_pull", lambda _: pr("b" * 40))
        assert finish(browser, pair).status_code == 409
        monkeypatch.setenv("APP_ENV", "production")
        assert browser.get(staging_review.LOGIN_PATH).status_code == 404
        assert finish(browser, pair).status_code == 404
        assert "admin:review:claude" not in stage.get("/.well-known/oauth-protected-resource/admin-mcp").json()["scopes_supported"]
        names = {t["name"] for t in _rpc(stage, claude, "tools/list")["tools"]}
        assert "admin_deployment_status" in names
        assert not {"admin_prepare_review_account", "admin_pair_review_browser"} & names


@pytest.mark.parametrize("discussion", [
    [comment(f"Review request: head {HEAD}", 0), comment(f"Review claim: Claude (Claude review routine), head {HEAD}", 20, "stranger")],
    [comment(f"Review request: head {HEAD}", 0), comment(f"Review claim: Claude (Claude review routine), head {HEAD}", 1)],
    comments() + [comment(f"Review release: Claude (Claude review routine), head {HEAD}", 22)],
    [comment(f"Review request: head {HEAD}", 0), comment(f"Review claim: Muse (manual), head {HEAD}", 20)] + comments(),
])
def test_live_claim_rejects_invalid_or_other_owner(monkeypatch, discussion):
    monkeypatch.setattr(staging_review_claims, "_pull", lambda _: pr())
    monkeypatch.setattr(staging_review_claims, "_comments", lambda _: discussion)
    with pytest.raises(ValueError):
        staging_review_claims.verify(PR, HEAD, "Claude", reviewer=True)


def test_cookie_challenge_signature_and_age(monkeypatch):
    secret = staging_review.browser_secret()
    assert staging_review.valid_browser_secret(secret)
    assert not staging_review.valid_browser_secret(secret[:-1] + ("0" if secret[-1] != "0" else "1"))
    future = staging_review._now() + timedelta(seconds=staging_review.BROWSER_TTL_SECONDS)
    monkeypatch.setattr(staging_review, "_now", lambda: future)
    assert not staging_review.valid_browser_secret(secret)


def test_revoke_pending_and_expire_session(stage, db_session):
    codex = _connect_admin(stage, ["admin:review:codex"])["access_token"]
    claude = _connect_admin(stage, ["admin:review:claude"])["access_token"]
    account = prepare(stage, codex)
    with TestClient(app, base_url=BASE) as a, TestClient(app, base_url=BASE) as b:
        first, second = browser_pair(a), browser_pair(b)
        assert approve(stage, codex, account, first, False)["account_id"] == account
        assert approve(stage, claude, account, second, True)["account_id"] == account
        assert finish(a, first).status_code == 303
        grant = db_session.query(OAuthGrant).filter_by(scope="admin:review:claude").one()
        db_session.delete(grant)
        db_session.commit()
        assert finish(b, second).status_code == 409
        row = db_session.get(StagingReviewPair, first)
        row.session_expires_at = test_users.now() - timedelta(seconds=1)
        db_session.commit()
        assert a.get("/api/me").status_code == 401


def test_account_generation_change_invalidates_pending_and_session(stage, db_session):
    codex = _connect_admin(stage, ["admin:review:codex"])["access_token"]
    account = prepare(stage, codex)
    with TestClient(app, base_url=BASE) as a, TestClient(app, base_url=BASE) as b:
        first, second = browser_pair(a), browser_pair(b)
        assert approve(stage, codex, account, first, False)["account_id"] == account
        assert approve(stage, codex, account, second, False)["account_id"] == account
        assert finish(a, first).status_code == 303
        row = db_session.get(InternalTestAccount, account)
        row.generation = "b" * 32
        db_session.commit()
        assert a.get("/api/me").status_code == 401
        assert finish(b, second).status_code == 409


@pytest.mark.parametrize("selection,error", [
    (["admin:review:codex", "admin:review:claude"], "Select only one named staging review permission"),
    (["admin:review:codex", "admin:write"], "also requires admin:read"),
    (["admin:review:codex", "admin:operate"], "also requires admin:read"),
    (["admin:review:codex", "admin:reports:sensitive"], "also requires admin:read"),
])
def test_review_consent_requires_single_identity_and_admin_dependencies(stage, selection, error):
    from tests.test_oauth_server import pkce_pair
    client = stage.post("/admin-oauth/register", json={
        "client_name": "Review test", "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
    }).json()
    _, challenge = pkce_pair()
    page = stage.get("/admin-oauth/authorize", params={
        "response_type": "code", "client_id": client["client_id"],
        "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
        "code_challenge": challenge, "code_challenge_method": "S256",
        "scope": "admin:review:codex",
    })
    assert page.status_code == 200
    checkbox = re.search(r'<input[^>]*value="admin:review:codex"[^>]*>', page.text)[0]
    assert "checked" not in checkbox
    token = re.search(r'name="request" value="([^"]+)"', page.text)[1]
    csrf = re.search(r'name="csrf" value="([^"]+)"', page.text)[1]
    reply = stage.post("/admin-oauth/authorize", data={
        "request": token, "csrf": csrf, "decision": "allow",
        "permission_selection": "1", "selected_scope": selection,
    }, follow_redirects=False)
    assert reply.status_code == 400
    assert error in reply.text
