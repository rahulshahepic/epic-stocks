"""Real MCP consent, browser pairing, fixture handoff and rejection boundaries."""
from datetime import timedelta
import json
import re

import httpx
import pytest
from starlette.testclient import TestClient

from main import app
from scaffold import staging_review, test_users
from scaffold.models import InternalTestAccount, StagingReviewPair
from scaffold.oauth.models import OAuthGrant
from tests.conftest import register_user
from tests.test_mcp_admin import _connect_admin, _rpc

HEAD = "a" * 40
PR = 947
BASE = "https://staging.epic-stocks.com"
TEST_SCOPE = "admin:staging:test"

@pytest.fixture()
def stage(client, monkeypatch):
    client.base_url = httpx.URL(BASE)
    monkeypatch.setenv("ADMIN_EMAIL", "owner@example.invalid")
    register_user(client, "owner@example.invalid")
    monkeypatch.setenv("DOMAIN", "staging.epic-stocks.com")
    monkeypatch.setenv("APP_ENV", "staging")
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


def pair_browser(stage, token, account, pairing):
    return call(stage, token, "admin_pair_review_browser", account_id=account, head=HEAD,
                pairing_id=pairing)


@pytest.mark.parametrize("admin_permissions", ["test-only", "read-write", "direct-sensitive"])
def test_generic_consent_and_shared_fixture(stage, db_session, admin_permissions):
    scopes = stage.get("/.well-known/oauth-protected-resource/admin-mcp").json()["scopes_supported"]
    assert TEST_SCOPE in scopes and not any(s.startswith("admin:review") for s in scopes)
    first_client_scopes = [TEST_SCOPE]
    second_client_scopes = [TEST_SCOPE]
    if admin_permissions != "test-only":
        first_client_scopes += ["admin:read"]
        first_client_scopes += (["admin:write"] if admin_permissions == "read-write" else
                         ["admin:operate", "admin:reports:sensitive"])
        second_client_scopes += ["admin:read"]
    first_client_grant = _connect_admin(stage, first_client_scopes)
    second_client_grant = _connect_admin(stage, second_client_scopes)
    assert set(first_client_grant["scope"].split()) == set(first_client_scopes)
    assert set(second_client_grant["scope"].split()) == set(second_client_scopes)
    first_client, second_client = first_client_grant["access_token"], second_client_grant["access_token"]
    read = _connect_admin(stage)["access_token"]
    review_tools = {"admin_prepare_review_account", "admin_pair_review_browser"}
    first_client_tools = {t["name"] for t in _rpc(stage, first_client, "tools/list")["tools"]}
    second_client_tools = {t["name"] for t in _rpc(stage, second_client, "tools/list")["tools"]}
    if admin_permissions != "test-only":
        assert review_tools | {"admin_deployment_status", "admin_set_report_status"} <= first_client_tools
        assert ("admin_private_report" in first_client_tools) == (admin_permissions == "direct-sensitive")
        assert review_tools | {"admin_deployment_status"} <= second_client_tools
        assert not {"admin_set_report_status", "admin_private_report"} & second_client_tools
        assert call(stage, first_client, "admin_deployment_status")["environment"] == "staging"
    else:
        assert first_client_tools == second_client_tools == review_tools
    assert all(t["name"] != "admin_prepare_review_account" for t in _rpc(stage, read, "tools/list")["tools"])
    assert call(stage, read, "admin_prepare_review_account", pr=PR, head=HEAD).get("isError")
    account = prepare(stage, first_client)
    assert prepare(stage, first_client) == prepare(stage, second_client) == account
    with TestClient(app, base_url=BASE) as author, TestClient(app, base_url=BASE) as reviewer:
        first, second = browser_pair(author), browser_pair(reviewer)
        assert first != second
        assert finish(reviewer, second).status_code == 409
        assert pair_browser(stage, first_client, account, first)["account_id"] == account
        assert pair_browser(stage, second_client, account, second)["account_id"] == account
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
        grant = db_session.get(OAuthGrant, db_session.get(StagingReviewPair, second).grant_id)
        db_session.delete(grant)
        db_session.commit()
        assert reviewer.get("/api/prices").status_code == 401
        assert author.get("/api/prices").status_code == 200
    row = db_session.get(InternalTestAccount, account)
    assert row.review_pr == PR


def test_wrong_browser_cross_origin_replay_and_expiry(stage, db_session):
    first_client = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    account = prepare(stage, first_client)
    with TestClient(app, base_url=BASE) as a, TestClient(app, base_url=BASE) as b:
        pair = browser_pair(a)
        browser_pair(b)
        assert pair_browser(stage, first_client, account, pair)["account_id"] == account
        assert finish(b, pair).status_code == 403
        assert finish(a, pair, "https://epic-stocks.com").status_code == 403
        secret = a.cookies.get("staging_review_browser")
        assert finish(a, pair).status_code == 303
        assert pair_browser(stage, first_client, account, pair).get("isError")
        # Restore the original browser secret to test DB consumption itself,
        # rather than depending on the browser deleting the cookie.
        b.cookies.clear()
        b.cookies.set("staging_review_browser", secret, domain="staging.epic-stocks.com", path=staging_review.LOGIN_PATH)
        assert finish(b, pair).status_code == 409
        fresh = browser_pair(b)
        assert pair_browser(stage, first_client, account, fresh)["account_id"] == account
        row = db_session.get(StagingReviewPair, fresh)
        row.expires_at = test_users.now() - timedelta(seconds=1)
        db_session.commit()
        assert finish(b, fresh).status_code == 409


def test_production_and_invalid_head_refused(stage, db_session, monkeypatch):
    token = _connect_admin(stage, [TEST_SCOPE, "admin:read"])["access_token"]
    account = prepare(stage, token)
    assert call(stage, token, "admin_prepare_review_account", pr=0, head=HEAD).get("isError")
    assert call(stage, token, "admin_prepare_review_account", pr=PR, head="not-a-sha").get("isError")
    with TestClient(app, base_url=BASE) as browser:
        pair = browser_pair(browser)
        assert call(stage, token, "admin_pair_review_browser", account_id=account, head="bad", pairing_id=pair).get("isError")
        # Arbitrary well-formed head: no claim, authorship or live GitHub lookup.
        assert call(stage, token, "admin_pair_review_browser", account_id=account, head="b"*40, pairing_id=pair)["account_id"] == account
        monkeypatch.setenv("APP_ENV", "production")
        assert browser.get(staging_review.LOGIN_PATH).status_code == 404
        assert finish(browser, pair).status_code == 404
        assert TEST_SCOPE not in stage.get("/.well-known/oauth-protected-resource/admin-mcp").json()["scopes_supported"]
        names = {t["name"] for t in _rpc(stage, token, "tools/list")["tools"]}
        assert "admin_deployment_status" in names
        assert not {"admin_prepare_review_account", "admin_pair_review_browser"} & names
        refused = stage.post("/admin-mcp", headers={"Authorization": f"Bearer {token}"}, json={
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "admin_prepare_review_account", "arguments": {"pr": PR, "head": HEAD}},
        }).json()
        assert "Unknown tool" in refused["error"]["message"]


def test_legacy_grant_cannot_pair_or_redeem(stage, db_session):
    token = _connect_admin(stage, [TEST_SCOPE, "admin:read"])["access_token"]
    account = prepare(stage, token)
    with TestClient(app, base_url=BASE) as browser:
        pair = browser_pair(browser)
        assert pair_browser(stage, token, account, pair)["account_id"] == account
        grant = db_session.get(OAuthGrant, db_session.get(StagingReviewPair, pair).grant_id)
        grant.scope = "admin:review:codex admin:read"
        db_session.commit()
        names = {t["name"] for t in _rpc(stage, token, "tools/list")["tools"]}
        assert "admin_deployment_status" in names
        assert not {"admin_prepare_review_account", "admin_pair_review_browser"} & names
        assert call(stage, token, "admin_prepare_review_account", pr=PR, head=HEAD).get("isError")
        assert finish(browser, pair).status_code == 409


def test_cookie_challenge_signature_and_age(monkeypatch):
    secret = staging_review.browser_secret()
    assert staging_review.valid_browser_secret(secret)
    assert not staging_review.valid_browser_secret(secret[:-1] + ("0" if secret[-1] != "0" else "1"))
    future = staging_review._now() + timedelta(seconds=staging_review.BROWSER_TTL_SECONDS)
    monkeypatch.setattr(staging_review, "_now", lambda: future)
    assert not staging_review.valid_browser_secret(secret)


def test_revoke_pending_and_expire_session(stage, db_session):
    first_client = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    second_client = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    account = prepare(stage, first_client)
    with TestClient(app, base_url=BASE) as a, TestClient(app, base_url=BASE) as b:
        first, second = browser_pair(a), browser_pair(b)
        assert pair_browser(stage, first_client, account, first)["account_id"] == account
        assert pair_browser(stage, second_client, account, second)["account_id"] == account
        assert finish(a, first).status_code == 303
        grant = db_session.get(OAuthGrant, db_session.get(StagingReviewPair, second).grant_id)
        db_session.delete(grant)
        db_session.commit()
        assert finish(b, second).status_code == 409
        row = db_session.get(StagingReviewPair, first)
        row.session_expires_at = test_users.now() - timedelta(seconds=1)
        db_session.commit()
        assert a.get("/api/me").status_code == 401


def test_account_generation_change_invalidates_pending_and_session(stage, db_session):
    first_client = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    account = prepare(stage, first_client)
    with TestClient(app, base_url=BASE) as a, TestClient(app, base_url=BASE) as b:
        first, second = browser_pair(a), browser_pair(b)
        assert pair_browser(stage, first_client, account, first)["account_id"] == account
        assert pair_browser(stage, first_client, account, second)["account_id"] == account
        assert finish(a, first).status_code == 303
        row = db_session.get(InternalTestAccount, account)
        row.generation = "b" * 32
        db_session.commit()
        assert a.get("/api/me").status_code == 401
        assert finish(b, second).status_code == 409


@pytest.mark.parametrize("selection,error", [
    (["admin:review:codex"], "Invalid permissions"),
    ([TEST_SCOPE, "admin:write"], "also requires admin:read"),
    ([TEST_SCOPE, "admin:operate"], "also requires admin:read"),
    ([TEST_SCOPE, "admin:reports:sensitive"], "also requires admin:read"),
])
def test_test_consent_requires_explicit_selection_and_admin_dependencies(stage, selection, error):
    from tests.test_oauth_server import pkce_pair
    client = stage.post("/admin-oauth/register", json={
        "client_name": "Review test", "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
    }).json()
    _, challenge = pkce_pair()
    page = stage.get("/admin-oauth/authorize", params={
        "response_type": "code", "client_id": client["client_id"],
        "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
        "code_challenge": challenge, "code_challenge_method": "S256",
        "scope": TEST_SCOPE,
    })
    assert page.status_code == 200
    checkbox = re.search(r'<input[^>]*value="admin:staging:test"[^>]*>', page.text)[0]
    assert "checked" not in checkbox
    token = re.search(r'name="request" value="([^"]+)"', page.text)[1]
    csrf = re.search(r'name="csrf" value="([^"]+)"', page.text)[1]
    reply = stage.post("/admin-oauth/authorize", data={
        "request": token, "csrf": csrf, "decision": "allow",
        "permission_selection": "1", "selected_scope": selection,
    }, follow_redirects=False)
    assert reply.status_code == 400
    assert error in reply.text


@pytest.mark.parametrize("domain,environment,e2e,local,allowed", [
    ("", "staging", "1", "1", True),
    ("", "production", "1", "1", False),
    ("epic-stocks.com", "staging", "1", "1", False),
    ("", "staging", "0", "1", False),
    ("", "staging", "1", "0", False),
])
def test_local_browser_environment_gate(monkeypatch, domain, environment, e2e, local, allowed):
    from scaffold.oauth.scopes import admin_scopes
    from scaffold.synthetic_accounts import staging_test_access_available
    for k, v in {"DOMAIN": domain, "APP_ENV": environment, "E2E_TEST": e2e, "E2E_LOCAL_STAGING": local}.items():
        monkeypatch.setenv(k, v)
    assert staging_test_access_available() == allowed
    assert (TEST_SCOPE in admin_scopes()) == allowed


def test_local_ci_browser_can_pair_only_pr_fixture(stage, db_session, monkeypatch):
    monkeypatch.delenv("DOMAIN")
    monkeypatch.setenv("E2E_TEST", "1")
    monkeypatch.setenv("E2E_LOCAL_STAGING", "1")
    stage.base_url = httpx.URL("http://127.0.0.1:8000")
    register_user(stage, "owner@example.invalid")
    token = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    account = prepare(stage, token)
    with TestClient(app, base_url=str(stage.base_url).rstrip("/")) as browser:
        response = browser.get(staging_review.LOGIN_PATH)
        assert response.status_code == 200
        assert "HttpOnly" in response.headers["set-cookie"]
        pair = re.search(r'name="pairing_id" value="([0-9a-f]{64})"', response.text)[1]
        fixture = db_session.get(InternalTestAccount, account)
        fixture.review_pr = None
        db_session.commit()
        assert pair_browser(stage, token, account, pair).get("isError")
        fixture.review_pr = PR
        db_session.commit()
        assert pair_browser(stage, token, account, pair)["account_id"] == account
        assert finish(browser, pair, "http://127.0.0.1:8000").status_code == 303
        assert browser.get("/api/me").json()["test_user_account"]["id"] == account


def test_full_staging_admin_catalog_has_discovery_headroom(stage):
    token = _connect_admin(stage, [TEST_SCOPE, "admin:read", "admin:write",
                                   "admin:operate", "admin:reports:sensitive"])["access_token"]
    tools = _rpc(stage, token, "tools/list")["tools"]
    names = {tool["name"] for tool in tools}
    print(f"Full staging Admin MCP tool catalog: {len(names)} tools")
    # Keep headroom below clients that expose at most 128 tools.
    assert len(names) == len(tools)
    assert len(names) <= 124
    assert {"admin_prepare_review_account", "admin_pair_review_browser",
            "admin_manage_grant_template", "admin_manage_bonus_variant",
            "admin_manage_loan_rate", "admin_manage_loan_refinance",
            "admin_deployment_status", "admin_set_report_status", "admin_private_report"} <= names
