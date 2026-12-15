"""A partial workbook or restore must never silently drop or redirect a payment."""
import io

import openpyxl
import pytest

from tests.conftest import register_user, seed_grant


def upload(client, **sheets):
    book = openpyxl.Workbook()
    book.remove(book.active)
    for name, rows in sheets.items():
        sheet = book.create_sheet(name)
        sheet.append(["Header"])
        for row in rows:
            sheet.append(row)
    stream = io.BytesIO()
    book.save(stream)
    return client.post("/api/import/excel", files={"file": ("records.xlsx", stream.getvalue())})


def loan(number):
    return [number, 2020, "Purchase", "Purchase", 2020, 1000, 0.03, "2030-12-31"]


def entries(number):
    return dict(LoanPayments=[[number, "2022-01-01", 25]],
                Sales=[["2023-01-01", 10, 5, "", number], ["2023-02-01", 2, 5]])


def snapshot(client):
    return {path: client.get("/api/" + path).json()
            for path in ("loans", "loan-payments", "sales", "import/backups")}


@pytest.fixture
def account(client):
    register_user(client)
    seed_grant(client)
    result = upload(client, Loans=[loan("A"), loan("B")], **entries("A"))
    assert result.status_code == 201, result.text
    return client


@pytest.mark.parametrize("bad", [
    dict(LoanPayments=[["B", "2022-01-01", 15], ["missing", "2022-02-01", 30]]),
    dict(LoanPayments=[[None, "2022-01-01", 25], ["A", "2022-02-01", 30]]),
    dict(Sales=[["2022-01-01", 2, 5, "", "missing"]]),
    dict(Loans=[loan("B")], **entries("A")),
    dict(Loans=[loan("A"), loan(" A ")], **entries("A")),
])
def test_invalid_link_rolls_back_entire_workbook_and_retry(account, bad):
    before = snapshot(account)
    response = upload(account, **bad)
    assert response.status_code == 400, response.text
    assert "Loan #" in response.json()["detail"]
    assert snapshot(account) == before
    result = upload(account, **entries("B"))
    assert result.status_code == 201, result.text
    after = snapshot(account)
    target = next(row["id"] for row in after["loans"] if row["loan_number"] == "B")
    assert [p["loan_id"] for p in after["loan-payments"]] == [target]
    assert {s["loan_id"] for s in after["sales"]} == {target, None}
    assert len(after["import/backups"]) == 1


@pytest.mark.parametrize("sheet", ["LoanPayments", "Sales"])
def test_partial_restore_requires_original_loan_and_can_retry(account, sheet):
    assert upload(account, **{sheet: entries("B")[sheet]}).status_code == 201
    backup = snapshot(account)["import/backups"][0]
    restore = f"/api/import/backups/{backup['id']}/restore"
    # A replacement can reuse A's database ID for B on SQLite.
    assert upload(account, Loans=[loan("B")], **entries("B")).status_code == 201
    before = snapshot(account)
    response = account.post(restore)
    assert response.status_code == 422, response.text
    assert snapshot(account) == before
    assert upload(account, Loans=[loan("B"), loan("A")], **entries("B")).status_code == 201
    result = account.post(restore)
    assert result.status_code == 200, result.text
    after = snapshot(account)
    target = next(row["id"] for row in after["loans"] if row["loan_number"] == "A")
    if sheet == "LoanPayments":
        assert [p["loan_id"] for p in after["loan-payments"]] == [target]
    else:
        assert {s["loan_id"] for s in after["sales"]} == {target, None}


def test_partial_import_cannot_create_unrestorable_backup(account):
    clear_number(account)
    before = snapshot(account)
    result = upload(account, **entries("B"))
    assert result.status_code == 400
    assert "unique loan numbers" in result.json()["detail"]
    assert snapshot(account) == before


def test_full_restore_preserves_original_links(account):
    assert upload(account, Loans=[loan("A"), loan(" A ")]).status_code == 201
    # Restore the full snapshot with its own loan IDs, even if the live numbers conflict.
    backup = snapshot(account)["import/backups"][0]
    assert account.post(f"/api/import/backups/{backup['id']}/restore").status_code == 200
    state = snapshot(account)
    target = next(row["id"] for row in state["loans"] if row["loan_number"] == "A")
    assert [p["loan_id"] for p in state["loan-payments"]] == [target]
    assert {s["loan_id"] for s in state["sales"]} == {target, None}


def test_blank_rows_do_not_hide_later_transactions(account):
    result = upload(account, LoanPayments=[[], ["A", "2022-02-01", 40]],
                    Sales=[[], ["2022-05-01", 3, 5, "", "B"]])
    assert result.status_code == 201, result.text
    state = snapshot(account)
    assert [p["amount"] for p in state["loan-payments"]] == [40]
    assert [s["shares"] for s in state["sales"]] == [3]


def test_sparse_transaction_sheet_is_bounded_and_keeps_row_numbers(account):
    before = snapshot(account)
    invalid = upload(account, Sales=[[], [None, 3, 5, "", "B"]])
    assert invalid.status_code == 400
    assert "Row 3" in invalid.json()["detail"]
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "LoanPayments"
    sheet.append(["Loan #", "Date", "Amount"])
    sheet.cell(10_001, 1, "B")
    sheet.cell(10_001, 2, "2022-01-01")
    sheet.cell(10_001, 3, 45)
    sheet.cell(10_002, 1, "B")
    buf = io.BytesIO()
    book.save(buf)
    rejected = account.post("/api/import/excel", files={"file": ("large.xlsx", buf.getvalue())})
    assert rejected.status_code == 400
    assert "10,000" in rejected.json()["detail"]
    assert snapshot(account) == before
    sheet.cell(10_002, 1).value = None
    buf = io.BytesIO()
    book.save(buf)
    accepted = account.post("/api/import/excel", files={"file": ("large.xlsx", buf.getvalue())})
    assert accepted.status_code == 201, accepted.text
    assert [p["amount"] for p in snapshot(account)["loan-payments"]] == [45]


def clear_number(account):
    current = next(row for row in snapshot(account)["loans"] if row["loan_number"] == "A")
    response = account.put(f"/api/loans/{current['id']}", json={"loan_number": "", "version": current["version"]})
    assert response.status_code == 200
    return current["id"]


def test_unnumbered_export_retains_payoff_and_payment(account):
    clear_number(account)
    response = account.get("/api/export/excel")
    assert response.status_code == 200
    imported = account.post("/api/import/excel", files={"file": ("export.xlsx", response.content)})
    assert imported.status_code == 201, imported.text
    state = snapshot(account)
    loan_id = next(l["id"] for l in state["loans"] if not l["loan_number"])
    assert [p["loan_id"] for p in state["loan-payments"]] == [loan_id]
    assert {s["shares"]: s["loan_id"] for s in state["sales"]} == {10: loan_id, 2: None}

    book = openpyxl.load_workbook(io.BytesIO(response.content))
    sales = book["Sales"]
    linked = next(row for row in sales.iter_rows(min_row=2) if row[5].value)
    actual = linked[5].value
    for wrong in (999, 5 - actual):
        linked[5].value = wrong
        buf = io.BytesIO()
        book.save(buf)
        bad = account.post("/api/import/excel", files={"file": ("wrong.xlsx", buf.getvalue())})
        assert bad.status_code == 400
        assert "Loans row" in bad.json()["detail"]
        assert snapshot(account) == state
    linked[5].value = actual
    del book["Loans"]
    del book["InterestCheckpoints"]
    del book["LoanPayments"]
    buf = io.BytesIO()
    book.save(buf)
    rejected = account.post("/api/import/excel", files={"file": ("partial.xlsx", buf.getvalue())})
    assert rejected.status_code == 400
    assert "Loans row" in rejected.json()["detail"]
    assert snapshot(account) == state


def test_legacy_partial_unnumbered_restore(account, db_session):
    import json
    from scaffold.models import User, ImportBackup
    from tests.conftest import user_key

    original = clear_number(account)
    user = db_session.query(User).one()
    with user_key(user):
        data = {"schema_version": 2, "included": {"loan_payments": True, "sales": True},
                "loan_payments": [{"loan_id": original, "loan_number": "", "date": "2022-01-01", "amount": 42}],
                "sales": [{"loan_id": original, "loan_number": "", "date": "2023-01-01", "shares": 6, "price": 10}]}
        backup = ImportBackup(user_id=user.id, data_json=json.dumps(data))
        db_session.add(backup)
        db_session.commit()
        restore = f"/api/import/backups/{backup.id}/restore"
    result = account.post(restore)
    assert result.status_code == 200, result.text
    state = snapshot(account)
    assert [(p["loan_id"], p["amount"]) for p in state["loan-payments"]] == [(original, 42)]
    assert [(s["loan_id"], s["shares"]) for s in state["sales"]] == [(original, 6)]
    assert upload(account, Loans=[loan(None)]).status_code == 201
    before = snapshot(account)
    assert account.post(restore).status_code == 422
    assert snapshot(account) == before


def test_duplicate_number_export_links_to_correct_row(account):
    state = snapshot(account)
    other = next(row for row in state["loans"] if row["loan_number"] == "B")
    change = account.put(f"/api/loans/{other['id']}", json={"loan_number": "A", "amount": 2000,
                                                          "version": other["version"]})
    assert change.status_code == 200, change.text
    exported = account.get("/api/export/excel")
    result = account.post("/api/import/excel", files={"file": ("export.xlsx", exported.content)})
    assert result.status_code == 201, result.text
    after = snapshot(account)
    target = next(row["id"] for row in after["loans"] if row["amount"] == 1000)
    assert [p["loan_id"] for p in after["loan-payments"]] == [target]
    assert {s["shares"]: s["loan_id"] for s in after["sales"]} == {10: target, 2: None}
