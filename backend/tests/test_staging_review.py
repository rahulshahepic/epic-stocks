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
    review_tools = {"admin_prepare_review_account", "admin_pair_review_browser",
                    "admin_list_staging_fixtures", "admin_read_staging_fixture", "admin_change_staging_fixture"}
    first_client_tools = {t["name"] for t in _rpc(stage, first_client, "tools/list")["tools"]}
    second_client_tools = {t["name"] for t in _rpc(stage, second_client, "tools/list")["tools"]}
    if admin_permissions != "test-only":
        assert review_tools | {"admin_deployment_status", "admin_triage"} <= first_client_tools
        assert ("admin_private_report" in first_client_tools) == (admin_permissions == "direct-sensitive")
        assert review_tools | {"admin_deployment_status"} <= second_client_tools
        assert not {"admin_triage", "admin_private_report"} & second_client_tools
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
        assert not {"admin_prepare_review_account", "admin_pair_review_browser",
                    "admin_list_staging_fixtures", "admin_read_staging_fixture", "admin_change_staging_fixture"} & names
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
    assert len(names) <= 60
    assert {"admin_prepare_review_account", "admin_pair_review_browser",
            "admin_manage_content", "admin_deployment_status", "admin_triage", "admin_private_report"} <= names
    assert {"admin_read_operator_status", "admin_show_recovery", "admin_recovery_status",
            "admin_submit_sealed_recovery_test"} <= names
    assert not {"admin_get_backups", "admin_get_site_switches", "admin_get_rotation_status",
                "admin_get_client_ip"} & names


def _fixture_ref(row):
    return {key: row[key] for key in ("kind", "fixture_id", "generation")}


def test_admins_share_workspace_and_restore_only_selected_records(stage, db_session, monkeypatch):
    from scaffold.models import MCPTestAccount
    from tests.test_mcp_tools import Mcp

    # The first account is a normal, separately isolated User MCP fixture.
    first = Mcp(stage)
    first_context = first.call("setup_test_account", scenario="established")
    other = Mcp(stage)
    other.call("setup_test_account", scenario="established")
    date = "2026-11-27"
    first.save("price", {"effective_date": date, "price": 500, "is_estimate": False})
    original = other.call("list_prices")["prices"]
    assert not any(p["effective_date"] == date for p in original)

    reader = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    # A second human administrator, not merely a second OAuth connection.
    monkeypatch.setenv("ADMIN_EMAIL", "owner@example.invalid;second@example.invalid")
    with monkeypatch.context() as login_config:
        login_config.delenv("DOMAIN")
        login_config.setenv("APP_ENV", "development")
        register_user(stage, "second@example.invalid")
    editor = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    ordinary_admin = _connect_admin(stage)["access_token"]

    fixtures = call(stage, reader, "admin_list_staging_fixtures", kind="workspace")["fixtures"]
    assert {r["generation"] for r in fixtures} == {
        first_context["generation"], other.call("get_account_context")["generation"]}
    ref = _fixture_ref(next(r for r in fixtures if r["generation"] == first_context["generation"]))
    page = call(stage, editor, "admin_list_staging_fixtures", kind="workspace", limit=1)
    assert page["next_after_id"]
    assert call(stage, editor, "admin_list_staging_fixtures", kind="workspace",
                after_id=page["next_after_id"])["fixtures"]
    assert call(stage, ordinary_admin, "admin_read_staging_fixture", **ref, section="prices").get("isError")
    stale = call(stage, editor, "admin_read_staging_fixture", **{**ref, "generation": "stale"},
                 section="prices")
    assert stale["isError"]
    assert stale["content"][0]["text"] == "Fixture generation changed; list fixtures again."
    invalid_section = call(stage, editor, "admin_read_staging_fixture", **ref, section="secret")
    assert invalid_section["isError"]
    assert invalid_section["content"][0]["text"] == "Choose a supported equity record section."
    records = call(stage, editor, "admin_read_staging_fixture", **ref, section="prices")["prices"]
    added = next(p for p in records if p["effective_date"] == date)
    changes = [{"kind": "price", "action": "delete", "id": added["id"], "version": added["version"]}]
    preview = call(stage, editor, "admin_change_staging_fixture", **ref, changes=changes)
    assert preview["applied"] is False
    assert any(p["effective_date"] == date for p in first.call("list_prices")["prices"])
    result = call(stage, editor, "admin_change_staging_fixture", **ref, changes=changes, confirm=preview["confirm"])
    assert result["applied"] is True
    assert not any(p["effective_date"] == date for p in first.call("list_prices")["prices"])
    assert other.call("list_prices")["prices"] == original
    assert call(stage, editor, "admin_change_staging_fixture", **ref, changes=changes,
                confirm=preview["confirm"]).get("isError")
    assert not any(p["effective_date"] == date for p in
                   call(stage, reader, "admin_read_staging_fixture", **ref, section="prices")["prices"])

    # An invalid registry reference to a real principal must never be returned
    # or decrypted. Simulate damaged metadata, and restore it afterwards.
    row = db_session.get(MCPTestAccount, ref["fixture_id"])
    previous = row.synthetic_id
    row.synthetic_id = row.user_id
    db_session.commit()
    assert call(stage, editor, "admin_read_staging_fixture", **ref, section="prices").get("isError")
    assert ref["fixture_id"] not in {r["fixture_id"] for r in call(
        stage, editor, "admin_list_staging_fixtures", kind="workspace")["fixtures"]}
    row.synthetic_id = previous
    db_session.commit()


def test_admin_fixture_access_includes_browser_and_pr_fixtures(stage):
    token = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    assert stage.post("/api/demo/seed", json={"profile": "early"}).status_code == 200
    browser = call(stage, token, "admin_list_staging_fixtures", kind="workspace")["fixtures"]
    ref = _fixture_ref(next(row for row in browser if row["source"] == "browser"))
    assert len(call(stage, token, "admin_read_staging_fixture", **ref, section="grants")["grants"]) == 6

    account = prepare(stage, token)
    internal = call(stage, token, "admin_list_staging_fixtures", kind="internal")["fixtures"]
    ref = _fixture_ref(next(row for row in internal if row["fixture_id"] == account))
    assert call(stage, token, "admin_read_staging_fixture", **ref, section="grants")["grants"]


def _registered_fixture(stage, db_session, token, kind):
    from scaffold import reviewers
    from scaffold.models import MCPTestAccount, ReviewerAccount

    if kind == "workspace":
        assert stage.post("/api/demo/seed", json={"profile": "early"}).status_code == 200
        model = MCPTestAccount
        ident = db_session.query(model).one().id
    elif kind == "internal":
        model = InternalTestAccount
        ident = prepare(stage, token)
    else:
        assert kind == "directory"
        model = ReviewerAccount
        # Provision an isolated fictional directory fixture through its normal
        # service. No credential is used to call the staging admin tools.
        state = reviewers.grant_access(db_session, {
            "platform": "openai", "scenario": "established", "days": 30,
            "credential_hash": "a" * 64,
        })
        db_session.commit()
        ident = state["id"]
    fixtures = call(stage, token, "admin_list_staging_fixtures", kind=kind)["fixtures"]
    receipt = next(row for row in fixtures if row["fixture_id"] == ident)
    assert receipt["active"] is True
    assert not {"credential_hash", "login", "password", "token", "cookie"} & receipt.keys()
    return _fixture_ref(receipt), db_session.get(model, ident)


def _new_fixture_price():
    return [{"kind": "price", "action": "create", "values": {
        "effective_date": "2026-11-27", "price": 500, "is_estimate": False,
    }}]


def test_directory_fixture_read_change_and_redacted_journal(stage, db_session):
    from scaffold.oauth.models import AdminActionJournal

    reader = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    editor = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    ref, _ = _registered_fixture(stage, db_session, reader, "directory")
    initial = call(stage, reader, "admin_read_staging_fixture", **ref, section="prices")["prices"]
    changes = _new_fixture_price()
    date = changes[0]["values"]["effective_date"]
    assert not any(p["effective_date"] == date for p in initial)

    def journal():
        return (db_session.query(AdminActionJournal)
                .filter_by(action="staging_fixture_change")
                .order_by(AdminActionJournal.id).populate_existing().all())

    preview = call(stage, editor, "admin_change_staging_fixture", **ref, changes=changes)
    assert preview["applied"] is False
    assert call(stage, reader, "admin_read_staging_fixture", **ref, section="prices")["prices"] == initial
    assert journal() == []
    confirm = preview["confirm"]
    assert call(stage, editor, "admin_change_staging_fixture", **ref,
                changes=changes, confirm=confirm)["applied"] is True
    current = call(stage, reader, "admin_read_staging_fixture", **ref, section="prices")["prices"]
    assert any(p["effective_date"] == date and p["price"] == 500 for p in current)

    replay = call(stage, editor, "admin_change_staging_fixture", **ref, changes=changes, confirm=confirm)
    assert replay["isError"]
    assert call(stage, reader, "admin_read_staging_fixture", **ref, section="prices")["prices"] == current
    ok, failed = journal()
    for entry in (ok, failed):
        assert entry.target_type == "staging_directory"
        assert entry.target_id == ref["fixture_id"]
        assert entry.environment == "staging" and entry.via == "mcp"
        assert entry.grant_id is not None
        assert entry.before is None
        # The exact allowed states below also prove no financial inputs,
        # preview tokens or private error detail reach these journal fields.
        for value in (entry.before, entry.after, entry.detail):
            assert confirm not in (value or "")
            assert date not in (value or "")
    assert ok.outcome == "ok" and json.loads(ok.after) == {"applied": True}
    assert ok.detail is None
    assert failed.outcome == "failed" and failed.after is None
    assert failed.detail == "Fictional fixture change rejected."


@pytest.mark.parametrize("kind,state", [
    ("workspace", "expired"),
    ("internal", "revoked"), ("internal", "expired"),
    ("directory", "revoked"), ("directory", "expired"),
])
def test_inactive_fixture_cannot_be_read_or_changed(stage, db_session, kind, state):
    from scaffold.synthetic_accounts import RETENTION_DAYS

    token = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    ref, row = _registered_fixture(stage, db_session, token, kind)
    changes = _new_fixture_price()
    preview = call(stage, token, "admin_change_staging_fixture", **ref, changes=changes)
    assert preview["applied"] is False
    if kind == "workspace":
        row.last_used_at = test_users.now() - timedelta(days=RETENTION_DAYS + 1)
    elif state == "revoked":
        row.revoked_at = test_users.now()
    else:
        row.expires_at = test_users.now() - timedelta(seconds=1)
    db_session.commit()
    receipts = call(stage, token, "admin_list_staging_fixtures", kind=kind)["fixtures"]
    assert next(item for item in receipts if item["fixture_id"] == ref["fixture_id"])["active"] is False
    for name, args in (("admin_read_staging_fixture", {"section": "prices"}),
                       ("admin_change_staging_fixture", {"changes": changes}),
                       ("admin_change_staging_fixture", {"changes": changes, "confirm": preview["confirm"]})):
        result = call(stage, token, name, **ref, **args)
        assert result["isError"]
        assert result["content"][0]["text"] == "Active fictional fixture not found."


@pytest.mark.parametrize("kind", ["internal", "directory"])
@pytest.mark.parametrize("email", ["owner@example.invalid", "ordinary@example.invalid"])
def test_registered_nonworkspace_fixture_excludes_real_identities(stage, db_session, monkeypatch, kind, email):
    from scaffold.models import User

    token = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    ref, row = _registered_fixture(stage, db_session, token, kind)
    if email != "owner@example.invalid":
        with monkeypatch.context() as login_config:
            login_config.delenv("DOMAIN")
            login_config.setenv("APP_ENV", "development")
            register_user(stage, email)
    real = db_session.query(User).filter_by(email=email).one()
    assert not real.is_synthetic
    original = row.user_id
    row.user_id = real.id
    db_session.commit()
    try:
        receipts = call(stage, token, "admin_list_staging_fixtures", kind=kind)["fixtures"]
        assert ref["fixture_id"] not in {item["fixture_id"] for item in receipts}
        for name, args in (("admin_read_staging_fixture", {"section": "prices"}),
                           ("admin_change_staging_fixture", {"changes": _new_fixture_price()})):
            result = call(stage, token, name, **ref, **args)
            assert result["isError"]
            assert result["content"][0]["text"] == "Active fictional fixture not found."
    finally:
        row.user_id = original
        db_session.commit()


def test_fixture_changes_require_live_admin_scope_and_generation(stage, db_session, monkeypatch):
    token = _connect_admin(stage, [TEST_SCOPE])["access_token"]
    ordinary = _connect_admin(stage)["access_token"]
    ref, _ = _registered_fixture(stage, db_session, token, "internal")
    initial = call(stage, token, "admin_read_staging_fixture", **ref, section="prices")["prices"]
    changes = _new_fixture_price()
    preview = call(stage, token, "admin_change_staging_fixture", **ref, changes=changes)
    assert preview["applied"] is False

    for confirm in ({}, {"confirm": preview["confirm"]}):
        result = call(stage, ordinary, "admin_change_staging_fixture", **ref, changes=changes, **confirm)
        assert result["isError"]
        assert TEST_SCOPE in result["content"][0]["text"]
        assert "permission" in result["content"][0]["text"].lower()
        stale = call(stage, token, "admin_change_staging_fixture",
                     **{**ref, "generation": "stale"}, changes=changes, **confirm)
        assert stale["isError"]
        assert stale["content"][0]["text"] == "Fixture generation changed; list fixtures again."

    # A previously consented connector whose human lost site-admin status
    # cannot use its existing staging-test scope to change fictional records.
    with monkeypatch.context() as config:
        config.setenv("ADMIN_EMAIL", "another@example.invalid")
        result = call(stage, token, "admin_change_staging_fixture", **ref,
                      changes=changes, confirm=preview["confirm"])
        assert result["isError"]
        assert "revoked" in result["content"][0]["text"].lower()
    assert call(stage, token, "admin_read_staging_fixture", **ref, section="prices")["prices"] == initial
