"""Package 13: isolated HTTP content writes and downstream purchase validation."""
import pytest

from tests.conftest import register_user


@pytest.fixture
def admin(client, monkeypatch):
    monkeypatch.setenv("ADMIN_EMAIL", "package13-admin@example.test")
    register_user(client, "package13-admin@example.test")
    return client


SETTINGS = "/api/content/grant-program-settings"


def content(client):
    response = client.get("/api/content")
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("patch", [
    {"tax_fallback_federal": -0.01}, {"tax_fallback_federal": 1.01},
    {"tax_fallback_state": -0.01}, {"tax_fallback_state": 1.01},
    {"dp_min_percent": -0.01}, {"dp_min_percent": 1.01},
    {"dp_min_cap": -1},
    {"tax_fallback_federal": None}, {"tax_fallback_state": None},
    {"dp_min_percent": None}, {"dp_min_cap": None}, {"flexible_payoff_enabled": None},
])
def test_invalid_program_patch_is_atomic(admin, patch):
    before = content(admin)["grant_program_settings"]
    response = admin.put(SETTINGS, json={"dp_min_cap": 700, **patch})
    assert response.status_code == 422, response.text
    assert content(admin)["grant_program_settings"] == before


def test_program_settings_change_real_purchase_minimum(admin, make_client):
    before = content(admin)["grant_program_settings"]
    desired = {"tax_fallback_federal": 0.22, "tax_fallback_state": 0.05,
               "dp_min_percent": 0.25, "dp_min_cap": 150, "flexible_payoff_enabled": True}
    assert admin.put(SETTINGS, json=desired).status_code == 200
    after = content(admin)["grant_program_settings"]
    assert after == {**before, **desired}
    with make_client("package13-buyer@example.test") as buyer:
        assert content(buyer)["grant_program_settings"] == after
        # Fictional $1,000 purchase: min(25% * $1,000, $150) = $150.
        body = {"year": 2086, "shares": 100, "price": 10,
                "vest_start": "2087-01-01", "periods": 4,
                "exercise_date": "2086-01-01", "loan_amount": 851,
                "loan_rate": 0.025, "loan_due_date": "2089-01-01",
                "generate_payoff_sale": False}
        failed = buyer.post("/api/flows/new-purchase", json=body)
        assert failed.status_code == 422, failed.text
        assert "at least $150.00" in failed.json()["detail"]
        assert buyer.get("/api/grants").json() == []
        assert buyer.get("/api/loans").json() == []
        saved = buyer.post("/api/flows/new-purchase", json={**body, "loan_amount": 850})
        assert saved.status_code == 201, saved.text
        grant = buyer.get("/api/grants").json()[0]
        loan = buyer.get("/api/loans").json()[0]
        assert (grant["shares"], grant["price"], grant["periods"]) == (100, 10, 4)
        assert (loan["amount"], loan["interest_rate"], loan["grant_year"]) == (850, 0.025, 2086)
    partial = admin.put(SETTINGS, json={"dp_min_cap": 0, "dp_min_percent": 0})
    assert partial.status_code == 200
    assert content(admin)["grant_program_settings"] == {**after, "dp_min_cap": 0, "dp_min_percent": 0}


@pytest.mark.parametrize("kind,grant_type", [
    ("tax", "Bonus"), ("interest", None), ("purchase_original", None),
])
def test_duplicate_rate_create_and_move_roll_back(admin, kind, grant_type):
    url = "/api/content/loan-rates"
    first = {"loan_kind": kind, "grant_type": grant_type, "year": 2086, "rate": 0.025}
    a = admin.post(url, json=first)
    assert a.status_code == 201, a.text
    a_id = a.json()["id"]
    b = admin.post(url, json={**first, "year": 2087, "rate": 0.03})
    assert b.status_code == 201, b.text
    b_id = b.json()["id"]
    before = content(admin)
    r = admin.post(url, json=first)
    assert r.status_code == 409, r.text
    r = admin.put(f"{url}/{b_id}", json={"year": 2086, "rate": 0.99})
    assert r.status_code == 409, r.text
    assert content(admin) == before
    for invalid in [{"rate": None}, {"rate": -0.01}, {"rate": 1.01}, {"year": None}]:
        r = admin.put(f"{url}/{a_id}", json=invalid)
        assert r.status_code == 422, r.text
    assert admin.put(f"{url}/{a_id}", json={"rate": 0.04}).status_code == 200
    if kind == "tax":
        # Consumption by the actual import schedule, not another copy of rates.
        from app.epic_import.skeleton import build_skeleton
        sk, _ = build_skeleton(content(admin))
        assert sk.rate_for("Tax", "Bonus", 2086) == 0.04
    assert admin.delete(f"{url}/{a_id}").status_code == 204
    assert admin.delete(f"{url}/{a_id}").status_code == 404
    assert admin.put(f"{url}/{a_id}", json={"rate": 0.04}).status_code == 404


@pytest.mark.parametrize("endpoint,body", [
    ("grant-templates", {"year": 2086, "type": "Purchase", "vest_start": "2087-01-01",
                         "periods": 4, "exercise_date": "2086-01-01"}),
    ("bonus-schedule-variants", {"grant_year": 2086, "grant_type": "Bonus", "variant_code": "AUDIT", "periods": 3}),
    ("loan-rates", {"loan_kind": "tax", "grant_type": "Bonus", "year": 2086, "rate": 0.03}),
    ("loan-refinances", {"chain_kind": "tax", "grant_year": 2086, "grant_type": "Bonus",
                         "orig_loan_year": 2087, "date": "2088-01-01", "rate": 0.03,
                         "loan_year": 2088, "due_date": "2090-01-01"}),
])
def test_all_content_mutations_forbidden_after_role_revoke(admin, make_client, endpoint, body):
    url = f"/api/content/{endpoint}"
    with make_client(f"editor-{endpoint}@example.test") as editor:
        editor_id = editor.get("/api/me").json()["id"]
        before = content(editor)
        assert editor.post(url, json=body).status_code == 403
        assert editor.put(SETTINGS, json={"dp_min_cap": 50}).status_code == 403
        assert admin.post(f"/api/admin/users/{editor_id}/content-admin").status_code == 204
        row = editor.post(url, json=body)
        assert row.status_code == 201, row.text
        row_id = row.json()["id"]
        assert admin.delete(f"/api/admin/users/{editor_id}/content-admin").status_code == 204
        saved = content(editor)
        assert saved != before
        assert editor.post(url, json=body).status_code == 403
        assert editor.put(f"{url}/{row_id}", json=body).status_code == 403
        assert editor.delete(f"{url}/{row_id}").status_code == 403
        assert editor.put(SETTINGS, json={"dp_min_cap": 50}).status_code == 403
        assert content(editor) == saved


@pytest.mark.parametrize("endpoint,body,patch", [
    ("grant-templates", {"year": 2086, "type": "Purchase", "vest_start": "2087-01-01",
                         "periods": 4, "exercise_date": "2086-01-01"}, {"periods": None}),
    ("bonus-schedule-variants", {"grant_year": 2086, "grant_type": "Bonus", "variant_code": "AUDIT",
                                 "periods": 3}, {"variant_code": None}),
    ("loan-refinances", {"chain_kind": "tax", "grant_year": 2086, "grant_type": "Bonus",
                         "orig_loan_year": 2087, "date": "2088-01-01", "rate": 0.03,
                         "loan_year": 2088, "due_date": "2090-01-01"}, {"rate": -0.01}),
])
def test_remaining_invalid_update_is_atomic(admin, endpoint, body, patch):
    url = f"/api/content/{endpoint}"
    r = admin.post(url, json=body)
    assert r.status_code == 201, r.text
    row_id = r.json()["id"]
    before = content(admin)
    r = admin.put(f"{url}/{row_id}", json=patch)
    assert r.status_code == 422, r.text
    assert content(admin) == before
    assert admin.delete(f"{url}/{row_id}").status_code == 204
    assert admin.put(f"{url}/{row_id}", json=patch if not any(v is None for v in patch.values()) else {}).status_code in (404, 422)


@pytest.mark.parametrize("endpoint,body,duplicate_patch", [
    ("grant-templates", {"year": 2086, "type": "Purchase", "vest_start": "2087-01-01",
                         "periods": 4, "exercise_date": "2086-01-01"}, {"year": 2087}),
    ("bonus-schedule-variants", {"grant_year": 2086, "grant_type": "Bonus", "variant_code": "AUDIT",
                                 "periods": 3}, {"variant_code": "RETRY"}),
    ("loan-refinances", {"chain_kind": "tax", "grant_year": 2086, "grant_type": "Bonus",
                         "orig_loan_year": 2087, "order_idx": 0, "date": "2088-01-01", "rate": 0.03,
                         "loan_year": 2088, "due_date": "2090-01-01"}, {"order_idx": 1}),
])
def test_duplicate_editor_create_and_update_are_atomic(admin, endpoint, body, duplicate_patch):
    url = f"/api/content/{endpoint}"
    a = admin.post(url, json=body)
    b = admin.post(url, json={**body, **duplicate_patch})
    assert a.status_code == b.status_code == 201
    before = content(admin)
    assert admin.post(url, json=body).status_code == 409
    assert admin.put(f"{url}/{a.json()['id']}", json=duplicate_patch).status_code == 409
    assert content(admin) == before
    assert admin.delete(f"{url}/{b.json()['id']}").status_code == 204
    assert admin.put(f"{url}/{a.json()['id']}", json=duplicate_patch).status_code == 200
