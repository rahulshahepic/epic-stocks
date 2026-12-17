"""Tests for Excel import/export API endpoints."""
import sys
import os
import io
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import datetime

import openpyxl
from tests.conftest import register_user

FIXTURE = os.path.join(os.path.dirname(__file__), "..", "..", "test_data", "fixture.xlsx")


# ============================================================
# IMPORT
# ============================================================

def test_import_fixture(client):
    """Import test fixture → correct row counts (12 grants, 8 prices, 21 loans)."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        resp = client.post(
            "/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
    assert resp.status_code == 201
    data = resp.json()
    assert data["grants"] == 12
    assert data["prices"] == 8
    assert data["loans"] == 21


def test_import_expected_account_mismatch_refused_before_any_write(client, make_client):
    """An import naming a different expected account ID is refused
    (409) before backups, deletions or writes; the binding travels in
    the multipart body (never the URL) and is the immutable account
    ID — an email is not accepted, and a distinct account whose
    address differs only by case cannot pass the owner's guard."""
    register_user(client, "Owner@test.com")
    owner_id = str(client.get("/api/me").json()["id"])
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 99.99})
    backups_before = client.get("/api/import/backups").json()

    def post_import(c, expected):
        with open(FIXTURE, "rb") as f:
            return c.post(
                "/api/import/excel",
                files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
                data={"expected_account": expected},
            )

    assert post_import(client, "999999").status_code == 409
    assert post_import(client, "Owner@test.com").status_code == 409
    # Nothing was written, replaced or backed up.
    prices = client.get("/api/prices").json()
    assert len(prices) == 1 and prices[0]["price"] == 99.99
    assert client.get("/api/grants").json() == []
    assert client.get("/api/import/backups").json() == backups_before

    # The case-variant account is a different account: the shared
    # session swapped to it, the owner's ID still refuses it, and its
    # own data and backup list stay untouched.
    with make_client("owner@test.com") as other:
        assert str(other.get("/api/me").json()["id"]) != owner_id
        assert post_import(other, owner_id).status_code == 409
        assert other.get("/api/grants").json() == []
        assert other.get("/api/import/backups").json() == []

    assert post_import(client, owner_id).status_code == 201
    assert len(client.get("/api/grants").json()) == 12


def test_import_populates_tables(client):
    """After import, CRUD endpoints return the imported data."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        client.post(
            "/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
    grants = client.get("/api/grants").json()
    loans = client.get("/api/loans").json()
    prices = client.get("/api/prices").json()
    assert len(grants) == 12
    assert len(loans) == 21
    assert len(prices) == 8


def test_import_wipes_existing_data(client):
    """Import replaces existing data — doesn't append."""
    register_user(client)
    # Create some existing data
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 99.99})
    prices_before = client.get("/api/prices").json()
    assert len(prices_before) == 1

    # Import overwrites
    with open(FIXTURE, "rb") as f:
        client.post(
            "/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
    prices_after = client.get("/api/prices").json()
    assert len(prices_after) == 8  # Not 9


def test_import_preserves_other_users(client, make_client):
    """Import wipes only the importing user's data, not other users'."""
    register_user(client, "a@test.com")

    # User A creates a price
    client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 99.99})

    # User B imports
    with make_client("b@test.com") as client_b:
        with open(FIXTURE, "rb") as f:
            client_b.post(
                "/api/import/excel",
                files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )

    # User A's data is untouched
    prices_a = client.get("/api/prices").json()
    assert len(prices_a) == 1


def test_import_events_match_known_values(client):
    """After importing fixture, /api/events produces the known-good totals."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        client.post(
            "/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
    events = client.get("/api/events").json()
    assert len(events) == 89
    assert events[-1]["cum_shares"] == 558500
    # Projected liquidation is no longer injected into /api/events
    assert not any(e.get("is_projected") for e in events)


def test_import_rejects_non_excel(client):
    register_user(client)
    resp = client.post(
        "/api/import/excel",
        files={"file": ("data.csv", b"a,b,c\n1,2,3", "text/csv")},
    )
    assert resp.status_code == 400


# ============================================================
# EXPORT
# ============================================================

def test_export_empty(client):
    """Export with no data returns a valid xlsx with 4 sheets."""
    register_user(client)
    resp = client.get("/api/export/excel")
    assert resp.status_code == 200
    assert "spreadsheetml" in resp.headers["content-type"]

    wb = openpyxl.load_workbook(io.BytesIO(resp.content))
    assert "Schedule" in wb.sheetnames
    assert "Loans" in wb.sheetnames
    assert "Prices" in wb.sheetnames
    assert "Events" in wb.sheetnames
    wb.close()


def test_export_has_data(client):
    """Export after import contains the imported data."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        client.post(
            "/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
    resp = client.get("/api/export/excel")
    assert resp.status_code == 200

    wb = openpyxl.load_workbook(io.BytesIO(resp.content))
    # Count data rows (skip header)
    sched_rows = sum(1 for r in range(2, 100) if wb["Schedule"].cell(r, 1).value is not None)
    loan_rows = sum(1 for r in range(2, 100) if wb["Loans"].cell(r, 6).value is not None)
    price_rows = sum(1 for r in range(2, 30) if wb["Prices"].cell(r, 1).value is not None)
    assert sched_rows == 12
    assert loan_rows == 21
    assert price_rows == 8
    wb.close()


def test_export_roundtrip(client):
    """Import fixture → export → re-import exported file → same event count."""
    register_user(client)

    # Import fixture
    with open(FIXTURE, "rb") as f:
        client.post(
            "/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
    events_before = client.get("/api/events").json()

    # Export
    resp = client.get("/api/export/excel")
    exported = resp.content

    # Re-import the exported file
    resp2 = client.post(
        "/api/import/excel",
        files={"file": ("exported.xlsx", io.BytesIO(exported), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
    )
    assert resp2.status_code == 201

    events_after = client.get("/api/events").json()
    assert len(events_after) == len(events_before)
    assert events_after[-1]["cum_shares"] == events_before[-1]["cum_shares"]


def test_import_rejects_duplicate_grants_in_sheet(client):
    """Import with two rows having the same year+type in Schedule sheet returns 400."""
    register_user(client)

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Schedule"
    headers = ["Year", "Type", "Shares", "Price", "Vest Start", "Periods", "Exercise Date", "DP Shares"]
    ws.append(headers)
    row = [2020, "Purchase", 10000, 1.99, "2021-03-01", 5, "2020-12-31", 0]
    ws.append(row)
    ws.append(row)  # duplicate

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)

    resp = client.post(
        "/api/import/excel",
        files={"file": ("dup.xlsx", buf, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
    )
    assert resp.status_code == 400
    assert "Duplicate" in resp.json()["detail"]


# ============================================================
# IMPORT BACKUPS
# ============================================================

def test_import_creates_backup(client):
    """After import, a backup of the replaced data is created."""
    register_user(client)
    # First import to populate data
    with open(FIXTURE, "rb") as f:
        client.post("/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    # Second import should create a backup of the first import's data
    with open(FIXTURE, "rb") as f:
        client.post("/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    backups = client.get("/api/import/backups").json()
    assert len(backups) >= 1
    assert backups[0]["grant_count"] == 12
    assert backups[0]["price_count"] == 8
    assert backups[0]["loan_count"] == 21


def test_import_backup_trimmed_to_three(client):
    """Backups are capped at 3 per user."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        data = f.read()
    for _ in range(5):
        client.post("/api/import/excel",
            files={"file": ("fixture.xlsx", io.BytesIO(data), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    backups = client.get("/api/import/backups").json()
    assert len(backups) <= 3


def test_import_no_backup_when_empty(client):
    """No backup is created when there's nothing to back up."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        client.post("/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    backups = client.get("/api/import/backups").json()
    # First import has no previous data so no backup
    assert len(backups) == 0


def test_restore_backup(client):
    """Restoring a backup brings back the pre-import data."""
    register_user(client)
    # Import fixture (12 grants)
    with open(FIXTURE, "rb") as f:
        client.post("/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    grants_after_first = client.get("/api/grants").json()
    assert len(grants_after_first) == 12

    # Build a minimal xlsx with 1 grant
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Schedule"
    ws.append(["Year", "Type", "Shares", "Price", "Vest Start", "Periods", "Exercise Date", "DP Shares"])
    ws.append([2024, "Bonus", 5000, 0.00, "2024-01-01", 4, "2024-12-31", 0])
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    client.post("/api/import/excel",
        files={"file": ("one.xlsx", buf, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    # Now only 1 grant
    assert len(client.get("/api/grants").json()) == 1

    # Restore the backup
    backups = client.get("/api/import/backups").json()
    assert len(backups) >= 1
    resp = client.post(f"/api/import/backups/{backups[0]['id']}/restore")
    assert resp.status_code == 200
    assert resp.json()["restored_grants"] == 12
    # Should be back to 12 grants
    assert len(client.get("/api/grants").json()) == 12


def test_restore_backup_wrong_user(client, make_client):
    """Cannot restore another user's backup."""
    register_user(client, "user1@example.com")
    with open(FIXTURE, "rb") as f:
        data = f.read()
    # User1 imports twice to create a backup
    for _ in range(2):
        client.post("/api/import/excel",
            files={"file": ("fixture.xlsx", io.BytesIO(data), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    backups = client.get("/api/import/backups").json()
    assert len(backups) >= 1
    # User2 tries to restore user1's backup
    with make_client("user2@example.com") as client2:
        resp = client2.post(f"/api/import/backups/{backups[0]['id']}/restore")
        assert resp.status_code == 404


def _craft_backup(db_session, email, data):
    """Insert a backup row directly, for shapes the import flow itself
    cannot produce on demand (legacy rows, included-but-empty groups).
    The payload column is encrypted per user, so the insert runs under
    the same key context the request path uses."""
    import json as _json
    from scaffold.models import ImportBackup, User
    from tests.conftest import user_key
    user = db_session.query(User).filter(User.email == email).first()
    with user_key(user):
        row = ImportBackup(user_id=user.id, data_json=_json.dumps(data))
        db_session.add(row)
        db_session.commit()
        return row.id


def _backup_grant_payload():
    return {
        "year": 2019, "type": "Purchase", "shares": 30000, "price": 1.5,
        "vest_start": "2021-06-15", "periods": 6, "exercise_date": "2019-12-31",
        "dp_shares": 0, "election_83b": False,
        "vesting": [["2021-06-15", 5000], ["2022-06-15", 5000], ["2023-06-15", 5000],
                    ["2024-06-15", 5000], ["2025-06-15", 5000], ["2026-06-15", 5000]],
    }


def test_backup_list_exposes_effective_included_groups(client):
    """The backups list states which groups a restore will replace, so the
    page can say exactly what will be overwritten before the user confirms.
    A Schedule-only import backs up grants alone."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        client.post("/api/import/excel",
                    files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Schedule"
    ws.append(["Year", "Type", "Shares", "Price", "Vest Start", "Periods", "Exercise Date", "DP Shares"])
    ws.append([2024, "Bonus", 5000, 0.00, "2024-01-01", 4, "2024-12-31", 0])
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    client.post("/api/import/excel",
                files={"file": ("one.xlsx", buf, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})

    backups = client.get("/api/import/backups").json()
    assert len(backups) == 1
    assert backups[0]["grant_count"] == 12
    assert backups[0]["included"] == {
        "grants": True, "prices": False, "loans": False,
        "loan_payments": False, "sales": False,
    }


def test_backup_list_infers_included_for_legacy_rows(client, db_session):
    """Backups saved before the included map existed are reported with the
    same inference restore applies: a group counts only if the row holds it."""
    register_user(client)
    _craft_backup(db_session, "test@example.com", {
        "grants": [_backup_grant_payload()], "prices": [], "loans": [],
        "loan_payments": [], "sales": [],
    })
    backups = client.get("/api/import/backups").json()
    assert len(backups) == 1
    assert backups[0]["included"] == {
        "grants": True, "prices": False, "loans": False,
        "loan_payments": False, "sales": False,
    }


def test_restore_included_empty_prices_clears_them(client, db_session):
    """Zero is not 'nothing': a backup whose Prices group is included but
    empty deletes the current prices on restore, and leaves the groups it
    does not include exactly as they were."""
    register_user(client)
    client.post("/api/grants", json={
        "year": 2020, "type": "Purchase", "shares": 10000, "price": 1.0,
        "vest_start": "2021-03-01", "periods": 5,
        "exercise_date": "2020-12-31", "dp_shares": 0,
    })
    client.post("/api/prices", json={"effective_date": "2020-12-31", "price": 1.0})
    client.post("/api/prices", json={"effective_date": "2023-01-01", "price": 2.0})

    backup_id = _craft_backup(db_session, "test@example.com", {
        "schema_version": 2,
        "included": {"grants": False, "prices": True, "loans": False,
                     "loan_payments": False, "sales": False},
        "grants": [_backup_grant_payload()], "prices": [], "loans": [],
        "loan_payments": [], "sales": [],
    })
    resp = client.post(f"/api/import/backups/{backup_id}/restore")
    assert resp.status_code == 200
    assert resp.json()["restored_prices"] == 0
    assert client.get("/api/prices").json() == []
    grants = client.get("/api/grants").json()
    assert [(g["year"], g["type"], g["shares"]) for g in grants] == [(2020, "Purchase", 10000)]


def test_restore_excluded_prices_leave_them_untouched(client, db_session):
    """The other zero: a backup whose Prices group is not included leaves
    the current prices exactly as they were."""
    register_user(client)
    client.post("/api/prices", json={"effective_date": "2020-12-31", "price": 1.0})
    client.post("/api/prices", json={"effective_date": "2023-01-01", "price": 2.0})

    backup_id = _craft_backup(db_session, "test@example.com", {
        "schema_version": 2,
        "included": {"grants": False, "prices": False, "loans": False,
                     "loan_payments": False, "sales": False},
        "grants": [], "prices": [], "loans": [], "loan_payments": [], "sales": [],
    })
    resp = client.post(f"/api/import/backups/{backup_id}/restore")
    assert resp.status_code == 200
    prices = client.get("/api/prices").json()
    assert [(p["effective_date"], p["price"]) for p in prices] == [
        ("2020-12-31", 1.0), ("2023-01-01", 2.0),
    ]


def test_legacy_loans_only_backup_restore_closure(client, db_session):
    """The legacy shape the included map exists for: a pre-map backup that
    holds loans and nothing else. Restoring loans rebuilds the loan graph,
    which clears current payments, sales and checkpoints — so the list
    must report those groups as included (the dependency closure), and
    the restore read-back must match that promise exactly: loans and
    their checkpoints replaced, payments and sales cleared, grants and
    prices untouched."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        resp = client.post("/api/import/excel", files={"file": ("fixture.xlsx", f)})
    assert resp.status_code in (200, 201)

    loans = client.get("/api/loans").json()
    fixture_loan = next(ln for ln in loans if ln["loan_number"] == "001001")
    assert client.post("/api/loan-payments", json={
        "loan_id": fixture_loan["id"], "date": "2024-05-01",
        "amount": 100.0, "notes": "doomed payment",
    }).status_code == 201
    assert client.post("/api/sales", json={
        "date": "2024-06-01", "shares": 10, "price_per_share": 2.0,
        "notes": "doomed sale",
    }).status_code == 201
    assert client.post("/api/loan-interest-checkpoints", json={
        "loan_id": fixture_loan["id"], "statement_date": "2024-12-31",
        "accrued_through": "2024-12-15", "accrued_interest": 50.0,
        "source": "statement",
    }).status_code == 201

    backup_id = _craft_backup(db_session, "test@example.com", {
        "grants": [], "prices": [],
        "loans": [{
            "id": 777001, "refinances_loan_id": None,
            "grant_year": 2020, "grant_type": "RSU", "loan_type": "Purchase",
            "loan_year": 2020, "amount": 12345.0, "interest_rate": 0.01,
            "due_date": "2030-01-01", "loan_number": "009999",
            "refinances_loan_number": "", "disbursed_on": "2020-03-01",
            "interest_checkpoints": [{
                "statement_date": "2024-12-31", "accrued_through": "2024-12-15",
                "accrued_interest": 321.25, "source": "statement",
            }],
        }],
        "loan_payments": [], "sales": [],
    })

    listed = next(b for b in client.get("/api/import/backups").json() if b["id"] == backup_id)
    assert listed["included"] == {
        "grants": False, "prices": False, "loans": True,
        "loan_payments": True, "sales": True,
    }

    resp = client.post(f"/api/import/backups/{backup_id}/restore")
    assert resp.status_code == 200
    assert resp.json() == {
        "restored_grants": 0, "restored_prices": 0, "restored_loans": 1,
        "restored_loan_payments": 0, "restored_sales": 0,
    }

    loans_after = client.get("/api/loans").json()
    assert [(ln["loan_number"], ln["amount"]) for ln in loans_after] == [("009999", 12345.0)]
    assert client.get("/api/loan-payments").json() == []
    assert client.get("/api/sales").json() == []
    assert len(client.get("/api/grants").json()) == 12
    assert len(client.get("/api/prices").json()) == 8

    from scaffold.models import LoanInterestCheckpoint, User
    from tests.conftest import user_key
    user = db_session.query(User).filter(User.email == "test@example.com").first()
    with user_key(user):
        checkpoints = db_session.query(LoanInterestCheckpoint).all()
        assert [(c.accrued_interest, str(c.statement_date)) for c in checkpoints] == [
            (321.25, "2024-12-31"),
        ]


def test_loans_only_import_clears_dependent_groups(client, db_session):
    """The import-side dependency closure the confirmation copy states:
    a workbook carrying ONLY a Loans sheet still clears the current loan
    payments, sales and interest checkpoints, because they belong to the
    loans — while grants and prices, also absent from the file, are left
    untouched."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        resp = client.post("/api/import/excel", files={"file": ("fixture.xlsx", f)})
    assert resp.status_code in (200, 201)

    loans = client.get("/api/loans").json()
    fixture_loan = next(ln for ln in loans if ln["loan_number"] == "001001")
    assert client.post("/api/loan-payments", json={
        "loan_id": fixture_loan["id"], "date": "2024-05-01",
        "amount": 100.0, "notes": "doomed payment",
    }).status_code == 201
    assert client.post("/api/sales", json={
        "date": "2024-06-01", "shares": 10, "price_per_share": 2.0,
        "notes": "doomed sale",
    }).status_code == 201
    assert client.post("/api/loan-interest-checkpoints", json={
        "loan_id": fixture_loan["id"], "statement_date": "2024-12-31",
        "accrued_through": "2024-12-15", "accrued_interest": 50.0,
        "source": "statement",
    }).status_code == 201

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Loans"
    ws.append(["Loan number", "Grant Year", "Type", "Loan Type", "Loan year",
               "Amount", "Interest Rate", "Due", "Annual Interest"])
    ws.append(["009998", 2020, "Purchase", "Purchase",
               datetime.datetime(2020, 1, 1), 7777.0, 0.01,
               datetime.datetime(2030, 1, 1), None])
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    resp = client.post(
        "/api/import/excel",
        files={"file": ("loans-only.xlsx", buf,
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
    )
    assert resp.status_code in (200, 201), resp.text

    assert [ln["loan_number"] for ln in client.get("/api/loans").json()] == ["009998"]
    assert client.get("/api/loan-payments").json() == []
    assert client.get("/api/sales").json() == []
    assert len(client.get("/api/grants").json()) == 12
    assert len(client.get("/api/prices").json()) == 8

    from scaffold.models import LoanInterestCheckpoint, User
    from tests.conftest import user_key
    user = db_session.query(User).filter(User.email == "test@example.com").first()
    with user_key(user):
        assert db_session.query(LoanInterestCheckpoint).all() == []


def test_bad_price_dates_do_not_replace_account_or_create_backup(client):
    from tests.conftest import seed_grant

    register_user(client)
    seed_grant(client)
    assert client.post("/api/prices", json={"effective_date": "2020-01-01", "price": 10}).status_code == 201
    paths = ("/api/grants", "/api/prices", "/api/import/backups")
    before = [client.get(path).json() for path in paths]
    workbook = openpyxl.Workbook()
    schedule = workbook.active
    schedule.title = "Schedule"
    schedule.append(["Year", "Type", "Shares", "Price", "Vest Start", "Periods", "Exercise Date"])
    schedule.append([2021, "Purchase", 50, 2, "2022-01-01", 4, "2021-12-31"])
    prices = workbook.create_sheet("Prices")
    prices.append(["Date", "Price"])
    prices.append(["2024-02-30", 15])
    prices.append(["2025-01-01", 20])
    prices.append(["2025-01-01", 25])
    prices.append([123, 30])

    def upload():
        data = io.BytesIO()
        workbook.save(data)
        return client.post("/api/import/excel", files={"file": ("prices.xlsx", data.getvalue())})

    rejected = upload()
    assert rejected.status_code == 400
    assert "Row 2: date is not a valid date" in rejected.json()["detail"]
    assert "Row 5: date is not a valid date" in rejected.json()["detail"]
    assert "Duplicate price: 2025-01-01" in rejected.json()["detail"]
    assert [client.get(path).json() for path in paths] == before
    prices["A2"] = "2024-02-29"
    prices["A4"] = "2026-01-01"
    prices.delete_rows(5)
    assert upload().status_code == 201
    assert [g["year"] for g in client.get(paths[0]).json()] == [2021]
    assert {p["effective_date"] for p in client.get(paths[1]).json()} == {
        "2024-02-29", "2025-01-01", "2026-01-01"}
    assert len(client.get(paths[2]).json()) == 1


def test_export_contents_and_formulas(client):
    """The exported workbook carries the actual values on every sheet, and
    the Events sheet keeps live formulas that reference the source sheets —
    not row counts alone. The fixture populates Schedule, Loans, Prices and
    the generated Vesting sheet; a payment, a sale and an interest
    checkpoint are added through the API so LoanPayments, Sales and
    InterestCheckpoints carry values to assert as well."""
    register_user(client)
    with open(FIXTURE, "rb") as f:
        client.post(
            "/api/import/excel",
            files={"file": ("fixture.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
    loan_id = next(l["id"] for l in client.get("/api/loans").json()
                   if l["loan_number"] == "001001")
    r = client.post("/api/loan-payments", json={
        "loan_id": loan_id, "date": "2024-05-01", "amount": 1234.5,
        "notes": "spring payment"})
    assert r.status_code == 201, r.text
    r = client.post("/api/sales", json={
        "date": "2024-06-01", "shares": 250, "price_per_share": 2.0,
        "notes": "sold some"})
    assert r.status_code in (200, 201), r.text
    r = client.post("/api/loan-interest-checkpoints", json={
        "loan_id": loan_id, "statement_date": "2024-12-31",
        "accrued_through": "2024-12-15", "accrued_interest": 321.25,
        "source": "statement"})
    assert r.status_code == 201, r.text
    resp = client.get("/api/export/excel")
    assert resp.status_code == 200

    wb = openpyxl.load_workbook(io.BytesIO(resp.content))
    assert wb.sheetnames == [
        "Schedule", "Loans", "InterestCheckpoints", "Vesting",
        "LoanPayments", "Sales", "Prices", "Events",
    ]

    sched = wb["Schedule"]
    assert sched.cell(2, 1).value == 2019
    assert sched.cell(2, 2).value == "Purchase"
    assert sched.cell(2, 3).value == 30000
    assert sched.cell(2, 4).value == 1.5
    assert sched.cell(2, 6).value == 6

    loans = wb["Loans"]
    by_number = {loans.cell(r, 1).value: r for r in range(2, loans.max_row + 1)}
    first_loan = by_number["001001"]
    assert loans.cell(first_loan, 6).value == 45000
    assert loans.cell(first_loan, 7).value == 0.0095

    prices = wb["Prices"]
    assert prices.cell(2, 2).value == 1.5
    assert prices.cell(3, 2).value == 1.85

    # One Vesting row per vesting date: far more rows than the 12 grants.
    vesting = wb["Vesting"]
    assert vesting.max_row == 49
    # The first grant (2019 Purchase, 30000 shares over 6 periods from
    # 2021-06-15) vests 5000 shares a year.
    assert [vesting.cell(2, c).value for c in range(1, 5)] == [
        2019, "Purchase", datetime.datetime(2021, 6, 15), 5000]
    assert vesting.cell(3, 4).value == 5000
    assert vesting.cell(7, 4).value == 5000

    checkpoints = wb["InterestCheckpoints"]
    assert checkpoints.max_row == 2
    assert checkpoints.cell(2, 1).value == first_loan  # the loan's Loans-sheet row
    assert checkpoints.cell(2, 4).value == 321.25
    assert checkpoints.cell(2, 5).value == "statement"

    payments = wb["LoanPayments"]
    assert payments.max_row == 2
    assert payments.cell(2, 1).value == "001001"
    assert payments.cell(2, 3).value == 1234.5
    assert payments.cell(2, 4).value == "spring payment"

    sales = wb["Sales"]
    assert sales.max_row == 2
    assert sales.cell(2, 2).value == 250
    assert sales.cell(2, 3).value == 2.0
    assert sales.cell(2, 4).value == "sold some"

    formulas = [
        c.value for row in wb["Events"].iter_rows() for c in row
        if isinstance(c.value, str) and c.value.startswith("=")
    ]
    assert any("Schedule!" in f for f in formulas)
    assert any("Prices!" in f for f in formulas)
    wb.close()


def test_export_escapes_formula_leading_user_text(client):
    """A sale note starting with '=' is exported as text, never as a live
    formula a spreadsheet app would evaluate."""
    register_user(client)
    client.post("/api/grants", json={
        "year": 2020, "type": "Purchase", "shares": 10000, "price": 1.0,
        "vest_start": "2021-03-01", "periods": 5,
        "exercise_date": "2020-12-31", "dp_shares": 0,
    })
    client.post("/api/prices", json={"effective_date": "2020-12-31", "price": 1.0})
    client.post("/api/prices", json={"effective_date": "2023-01-01", "price": 2.0})
    r = client.post("/api/sales", json={
        "date": "2023-06-01", "shares": 100, "price_per_share": 2.0,
        "notes": "=SUM(1,2)",
    })
    assert r.status_code in (200, 201)

    resp = client.get("/api/export/excel")
    assert resp.status_code == 200
    wb = openpyxl.load_workbook(io.BytesIO(resp.content))
    sales = wb["Sales"]
    matches = [
        sales.cell(r, 4) for r in range(2, sales.max_row + 1)
        if sales.cell(r, 4).value and "SUM" in str(sales.cell(r, 4).value)
    ]
    assert len(matches) == 1
    assert matches[0].data_type == "s"
    assert matches[0].value == "'=SUM(1,2)"
    wb.close()
