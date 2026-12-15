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
    current = next(row for row in snapshot(account)["loans"] if row["loan_number"] == "A")
    change = account.put(f"/api/loans/{current['id']}", json={"loan_number": "", "version": current["version"]})
    assert change.status_code == 200, change.text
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
    sheet.delete_rows(10_002)
    buf = io.BytesIO()
    book.save(buf)
    accepted = account.post("/api/import/excel", files={"file": ("large.xlsx", buf.getvalue())})
    assert accepted.status_code == 201, accepted.text
    assert [p["amount"] for p in snapshot(account)["loan-payments"]] == [45]
