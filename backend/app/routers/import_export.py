"""Import/export endpoints for Excel files."""
import io
import json
import logging
import tempfile
from datetime import datetime, date, timezone
from openpyxl.comments import Comment
from fastapi import APIRouter, Depends, Form, HTTPException, Query, UploadFile, File
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session

from database import get_db
from scaffold.models import User, Grant, Loan, Price, Sale, LoanPayment, LoanInterestCheckpoint, ImportBackup, TaxSettings
from scaffold.auth import get_current_user
from scaffold.quota import check_row_count
from scaffold.safe_workbook import WorkbookRejected, load_workbook_safely
from app.excel_io import (FORMULA_LEADS, read_grants_from_excel, read_vesting_from_excel, read_prices_from_excel, read_loans_from_excel,
                      read_loan_payments_from_excel, read_sales_from_excel, write_events_to_excel)
from services.timeline_cache import get_timeline
from app.date_utils import to_date as _to_date
from schemas import LOAN_TYPES, LoanInterestCheckpointCreate

import openpyxl
from openpyxl.styles import Font, PatternFill
from app.loan_state import loan_is_drawn
from app import event_cache
from services.price_state import price_values
from services.vesting import check_schedule, core_grant, legacy_split, schedule_of, set_schedule, vested_by

_MAX_BACKUPS_PER_USER = 3
SALE_BACKUP_FIELDS = (
    "federal_income_rate", "federal_lt_cg_rate", "federal_st_cg_rate", "niit_rate",
    "state_income_rate", "state_lt_cg_rate", "state_st_cg_rate", "lt_holding_days",
    "actual_tax_paid", "lot_selection_method", "lot_overrides", "sale_plan_id", "is_generated",
    "niit_filing_status", "niit_pre_sale_magi", "niit_income_source",
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["import_export"])


def _to_year(val) -> int:
    """Convert a value that might be a date or int to a year integer."""
    if isinstance(val, (datetime, date)):
        return val.year
    return int(val)


# ============================================================
# VALIDATION HELPERS
# ============================================================

def _validate_grant(g: dict, row: int) -> list[str]:
    errors = []
    year = g.get("year")
    if not isinstance(year, (int, float)) or int(year) < 1900 or int(year) > 2100:
        errors.append(f"Row {row}: year must be between 1900 and 2100")
    gtype = g.get("type")
    if not gtype or not str(gtype).strip():
        errors.append(f"Row {row}: type cannot be empty")
    shares = g.get("shares")
    if not isinstance(shares, (int, float)) or int(shares) <= 0:
        errors.append(f"Row {row}: shares must be positive")
    price = g.get("price")
    if not isinstance(price, (int, float)) or float(price) < 0:
        errors.append(f"Row {row}: price cannot be negative")
    periods = g.get("periods")
    if not isinstance(periods, (int, float)) or int(periods) <= 0:
        errors.append(f"Row {row}: periods must be positive")
    dp_shares = g.get("dp_shares", 0)
    if not isinstance(dp_shares, (int, float)) or int(dp_shares) > 0:
        errors.append(f"Row {row}: dp_shares must be zero or negative")
    for field in ("vest_start", "exercise_date"):
        v = g.get(field)
        if v is None:
            errors.append(f"Row {row}: {field} is required")
        else:
            try:
                _to_date(v)
            except Exception:
                errors.append(f"Row {row}: {field} is not a valid date")
    return errors


def _validate_loan(ln: dict, row: int) -> list[str]:
    errors = []
    for yr_field in ("grant_yr", "loan_year"):
        v = ln.get(yr_field)
        try:
            yr = _to_year(v) if v is not None else None
            if yr is None or yr < 1900 or yr > 2100:
                errors.append(f"Row {row}: {yr_field} must be between 1900 and 2100")
        except (ValueError, TypeError):
            errors.append(f"Row {row}: {yr_field} is not a valid year")
    gtype = ln.get("grant_type")
    if not gtype or not str(gtype).strip():
        errors.append(f"Row {row}: grant_type cannot be empty")
    ltype = (ln.get("loan_type") or "").strip()
    if ltype not in LOAN_TYPES:
        errors.append(f"Row {row}: loan_type must be one of {sorted(LOAN_TYPES)}, got '{ltype}'")
    amt = ln.get("amount")
    if not isinstance(amt, (int, float)) or float(amt) <= 0:
        errors.append(f"Row {row}: amount must be positive")
    rate = ln.get("interest_rate")
    if not isinstance(rate, (int, float)):
        errors.append(f"Row {row}: interest_rate must be a number")
    elif float(rate) < 0:
        errors.append(f"Row {row}: interest_rate cannot be negative")
    elif float(rate) > 1:
        errors.append(f"Row {row}: interest_rate cannot exceed 1.0 (100%)")
    if ln.get("disbursed_on") is not None:
        try:
            _to_date(ln["disbursed_on"])
        except Exception:
            errors.append(f"Row {row}: disbursed_on is not a valid date")
    due = ln.get("due")
    if due is None:
        errors.append(f"Row {row}: due_date is required")
    else:
        try:
            _to_date(due)
        except Exception:
            errors.append(f"Row {row}: due_date is not a valid date")
    return errors


def _validate_loan_payment(lp: dict, row: int) -> list[str]:
    errors = []
    if lp.get("loan_row") is None and not str(lp.get("loan_number") or "").strip():
        errors.append(f"Row {row}: Loan # is required")
    d = lp.get("date")
    if d is None:
        errors.append(f"Row {row}: date is required")
    else:
        try:
            _to_date(d)
        except Exception:
            errors.append(f"Row {row}: date is not a valid date")
    amt = lp.get("amount")
    if not isinstance(amt, (int, float)) or float(amt) <= 0:
        errors.append(f"Row {row}: amount must be positive")
    return errors


def _validate_sale(s: dict, row: int) -> list[str]:
    errors = []
    d = s.get("date")
    if d is None:
        errors.append(f"Row {row}: date is required")
    else:
        try:
            _to_date(d)
        except Exception:
            errors.append(f"Row {row}: date is not a valid date")
    shares = s.get("shares")
    if not isinstance(shares, (int, float)) or int(shares) <= 0:
        errors.append(f"Row {row}: shares must be positive")
    price = s.get("price")
    if not isinstance(price, (int, float)) or float(price) <= 0:
        errors.append(f"Row {row}: price must be positive")
    return errors


def _validate_price(p: dict, row: int, seen_dates: set[date]) -> list[str]:
    errors = []
    try:
        d = _to_date(p.get("date"))
    except ValueError:
        d = None
    if not isinstance(d, date):
        message = "date is required" if p.get("date") is None else "date is not a valid date"
        errors.append(f"Row {row}: {message}")
    elif d in seen_dates:
        errors.append(f"Duplicate price: {d.isoformat()} appears more than once in the Prices sheet")
    else:
        seen_dates.add(d)
    price = p.get("price")
    if not isinstance(price, (int, float)) or float(price) <= 0:
        errors.append(f"Row {row}: price must be positive")
    if not isinstance(d, date):
        return errors
    try:
        price_values({"effective_date": d, **{k: p[k] for k in
            ("is_estimate", "expected_announcement_date", "announced_date") if k in p}})
    except (ValueError, TypeError):
        errors.append(f"Row {row}: invalid price announcement fields")
    return errors


# ============================================================
# IMPORT (now supports partial — only sheets that exist)
# ============================================================

_MAX_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MB
_XLSX_MAGIC = b"PK\x03\x04"  # ZIP/OOXML magic bytes


def _unique_loan_numbers(loans: list[Loan]) -> dict[str, int]:
    numbers = {}
    duplicates = set()
    for loan in loans:
        number = (loan.loan_number or "").strip()
        if number:
            if number in numbers:
                duplicates.add(number)
            numbers[number] = loan.id
    return {number: lid for number, lid in numbers.items() if number not in duplicates}


@router.post("/import/excel", status_code=201)
def import_excel(
    file: UploadFile = File(...),
    generate_payoff_sales: bool = Query(default=False),
    expected_account: str | None = Form(default=None),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    from scaffold.rate_limit import check_rate_db
    check_rate_db(user.id, "import_excel", max_calls=5, window_secs=300, db=db)

    # An import prepared for one account must never land in another:
    # when the client names the account ID it established before the
    # upload (a multipart form field, never the URL — request targets
    # land in access logs, account identities must not), refuse a
    # mismatch before any backup, deletion or write. The binding is
    # the immutable account ID: an email can change on login, and
    # case-variant addresses can be distinct accounts.
    if (expected_account is not None
            and expected_account != str(user.id)):
        raise HTTPException(
            status_code=409,
            detail="This import was prepared for a different account; nothing was imported.")

    if not file.filename or not file.filename.lower().endswith((".xlsx", ".xls")):
        raise HTTPException(status_code=400, detail="File must be an Excel (.xlsx) file")

    raw = file.file.read(_MAX_UPLOAD_BYTES + 1)
    if len(raw) > _MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="File too large (max 5 MB)")
    if not raw.startswith(_XLSX_MAGIC):
        raise HTTPException(status_code=400, detail="File is not a valid Excel (.xlsx) file")

    # read_only streams worksheet rows but still loads sharedStrings.xml whole,
    # so the archive is measured first — see scaffold/safe_workbook.py.
    try:
        wb = load_workbook_safely(raw, read_only=True, data_only=True)
    except WorkbookRejected as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception:
        raise HTTPException(status_code=400, detail="Failed to open Excel file") from None

    sheet_names = [s.lower() for s in wb.sheetnames]

    # Read whichever sheets exist
    grants_raw = []
    prices_raw = []
    loans_raw = []
    loan_payments_raw = []
    sales_raw = []
    has_schedule = "schedule" in sheet_names
    has_prices = "prices" in sheet_names
    has_loans = "loans" in sheet_names
    has_loan_payments = "loanpayments" in sheet_names
    has_sales = "sales" in sheet_names
    vesting_raw = []
    checkpoints_raw = set()
    if "interestcheckpoints" in sheet_names and not has_loans:
        wb.close()
        raise HTTPException(400, "InterestCheckpoints requires the Loans sheet from the same export")

    if not any([has_schedule, has_prices, has_loans, has_loan_payments, has_sales]):
        wb.close()
        raise HTTPException(
            status_code=400,
            detail="No recognized sheets found. Expected one or more of: Schedule, Prices, Loans, LoanPayments, Sales"
        )

    def _ws(name):
        idx = [s.lower() for s in wb.sheetnames].index(name)
        return wb[wb.sheetnames[idx]]

    try:
        if has_schedule:
            grants_raw = read_grants_from_excel(_ws("schedule"))
            if "vesting" in sheet_names:
                vesting_raw = read_vesting_from_excel(_ws("vesting"))
        if has_prices:
            prices_raw = read_prices_from_excel(_ws("prices"))
        if has_loans:
            loans_raw = read_loans_from_excel(_ws("loans"))
        if has_loan_payments:
            loan_payments_raw = read_loan_payments_from_excel(_ws("loanpayments"))
        if has_sales:
            sales_raw = read_sales_from_excel(_ws("sales"))
        if "interestcheckpoints" in sheet_names:
            for row in _ws("interestcheckpoints").iter_rows(min_row=2, values_only=True):
                if not any(v is not None for v in row):
                    continue
                loan_row, statement, cutoff, amount, source = (*row[:5], *([None] * max(0, 5 - len(row))))
                if not isinstance(loan_row, (int, float)) or int(loan_row) != loan_row or not 2 <= loan_row < len(loans_raw) + 2:
                    raise ValueError("InterestCheckpoints: invalid Loans row reference")
                body = LoanInterestCheckpointCreate(loan_id=1, statement_date=_to_date(statement),
                    accrued_through=_to_date(cutoff), accrued_interest=amount, source=source).model_dump(exclude={"loan_id"})
                loan = loans_raw[int(loan_row) - 2]
                start = _to_date(loan["disbursed_on"]) if loan.get("disbursed_on") else date(_to_year(loan["loan_year"]) + (loan["loan_type"] == "Interest"), 1, 1)
                if not start <= body["accrued_through"] <= body["statement_date"] <= date.today():
                    raise ValueError("InterestCheckpoints: invalid statement or interest cutoff date")
                key = (int(loan_row), body["accrued_through"])
                if key in checkpoints_raw:
                    raise ValueError("InterestCheckpoints: duplicate loan and cutoff")
                checkpoints_raw.add(key)
                check_row_count(LoanInterestCheckpoint, len(checkpoints_raw))
                loan.setdefault("interest_checkpoints", []).append(body)
    except Exception as e:
        wb.close()
        raise HTTPException(status_code=400, detail=f"Failed to parse Excel file: {e}") from e
    finally:
        wb.close()

    # Validate all rows, collect errors
    all_errors = []
    for i, g in enumerate(grants_raw):
        all_errors.extend(_validate_grant(g, i + 2))
    seen_price_dates: set[date] = set()
    for i, p in enumerate(prices_raw):
        all_errors.extend(_validate_price(p, i + 2, seen_price_dates))
    for i, ln in enumerate(loans_raw):
        all_errors.extend(_validate_loan(ln, i + 2))
    for lp in loan_payments_raw:
        all_errors.extend(_validate_loan_payment(lp, lp["row"]))
    for s in sales_raw:
        all_errors.extend(_validate_sale(s, s["row"]))

    if not has_loans and any(r["loan_row"] is not None for r in loan_payments_raw + sales_raw):
        all_errors.append("Loans row references require the original Loans sheet")

    # Check for duplicate (year, type) within the imported grants
    seen_grants: set[tuple] = set()
    for g in grants_raw:
        key = (_to_year(g["year"]), str(g.get("type", "")).strip())
        if key in seen_grants:
            all_errors.append(f"Duplicate grant: {key[1]} {key[0]} appears more than once in the Schedule sheet")
        seen_grants.add(key)

    # Every loan must hang off a grant. A loan that resolves to none is invisible
    # to the payoff schedule, the interest pool and the cost basis, yet still
    # counts toward the dashboard's totals — money owed against equity that does
    # not exist. Checked here, before anything is wiped, against the grants the
    # file carries, or the ones already on the account when it has no Schedule sheet.
    known_grants = (
        {(_to_year(g["year"]), str(g.get("type", "")).strip()) for g in grants_raw}
        if has_schedule
        else {(g.year, g.type) for g in db.query(Grant).filter(Grant.user_id == user.id).all()}
    )
    for i, ln in enumerate(loans_raw):
        key = (_to_year(ln["grant_yr"]), str(ln.get("grant_type", "")).strip())
        if key not in known_grants:
            all_errors.append(
                f"Loans row {i + 2}: no {key[0]} {key[1]} grant to attach this loan to"
            )

    if all_errors:
        raise HTTPException(status_code=400, detail="Validation errors:\n" + "\n".join(all_errors))

    # Serialize imports for this account: the wipe-then-insert below is only
    # coherent against one writer, and every other path that creates grants takes
    # the same lock. A no-op on SQLite, which is why it is not the whole guard.
    db.query(User).filter(User.id == user.id).with_for_update().first()

    check_row_count(Grant, len(grants_raw))
    check_row_count(Price, len(prices_raw))
    check_row_count(Loan, len(loans_raw))
    check_row_count(LoanPayment, len(loan_payments_raw))
    check_row_count(LoanInterestCheckpoint, len(checkpoints_raw))
    check_row_count(Sale, len(sales_raw))

    # Snapshot current data before wiping (keep last 3 backups per user)
    _save_import_backup(user.id, has_schedule, has_prices, has_loans, has_loan_payments, has_sales, db)

    # Wipe in FK-safe order: sales → loan_payments → loans → grants/prices
    if has_sales or has_loans:
        db.query(Sale).filter(Sale.user_id == user.id).delete()
    if has_loan_payments or has_loans:
        db.query(LoanPayment).filter(LoanPayment.user_id == user.id).delete()
    if has_loans:
        db.query(LoanInterestCheckpoint).filter(LoanInterestCheckpoint.user_id == user.id).delete()
        db.query(Loan).filter(Loan.user_id == user.id).delete()
    if has_schedule:
        db.query(Grant).filter(Grant.user_id == user.id).delete()
    if has_prices:
        db.query(Price).filter(Price.user_id == user.id).delete()

    for g in grants_raw:
        key = (_to_year(g["year"]), str(g.get("type", "")).strip())
        _add_grant(user.id, g, [(v["date"], v["shares"]) for v in vesting_raw
                                if (v["year"], str(v["type"] or "").strip()) == key], db)

    for p in prices_raw:
        db.add(Price(
            user_id=user.id,
            price=p["price"],
            **price_values({"effective_date": _to_date(p["date"]), **{k: p[k] for k in
                ("is_estimate", "expected_announcement_date", "announced_date") if k in p}}),
            announcement_notified_at=datetime.now(timezone.utc) if p.get("announced_date") and _to_date(p["announced_date"]) < date.today() else None,
        ))

    # Insert loans without refinances_loan_id first, then resolve in a second pass
    inserted_loans: list[tuple[dict, Loan]] = []
    for ln in loans_raw:
        loan_obj = Loan(
            user_id=user.id,
            grant_year=_to_year(ln["grant_yr"]),
            grant_type=ln["grant_type"],
            loan_type=ln["loan_type"].strip(),
            loan_year=_to_year(ln["loan_year"]),
            amount=ln["amount"],
            interest_rate=ln["interest_rate"],
            due_date=_to_date(ln["due"]),
            loan_number=str(ln.get("loan_number") or ""),
            disbursed_on=_to_date(ln["disbursed_on"]) if ln.get("disbursed_on") else None,
        )
        loan_obj.interest_checkpoints = [LoanInterestCheckpoint(
            user_id=user.id, **{**c, "statement_date": _to_date(c["statement_date"]),
                               "accrued_through": _to_date(c["accrued_through"])})
            for c in ln.get("interest_checkpoints", [])]
        db.add(loan_obj)
        inserted_loans.append((ln, loan_obj))

    db.flush()  # assign IDs so we can build the loan_number → id map

    # Second pass: resolve refinances_loan_id by loan_number
    loan_num_to_id: dict[str, int] = {}
    for _, loan_obj in inserted_loans:
        num = (loan_obj.loan_number or "").strip()
        if num and num not in loan_num_to_id:
            loan_num_to_id[num] = loan_obj.id
    # Also include any pre-existing loans not being replaced
    if not has_loans:
        existing = db.query(Loan).filter(Loan.user_id == user.id).all()
        for ln in existing:
            num = (ln.loan_number or "").strip()
            if num and num not in loan_num_to_id:
                loan_num_to_id[num] = ln.id

    for ln_raw, loan_obj in inserted_loans:
        ref_num = str(ln_raw.get("refinances_loan_number") or "").strip()
        # Never point a loan at itself: the payoff schedule then treats it as
        # superseded and drops it while the dashboard still counts its principal.
        if ref_num and loan_num_to_id.get(ref_num) not in (None, loan_obj.id):
            loan_obj.refinances_loan_id = loan_num_to_id[ref_num]

    from app.loan_state import validate_refinance_graph
    current_loans = db.query(Loan).filter(Loan.user_id == user.id).all()
    validate_refinance_graph(current_loans)
    db.flush()
    from app.loan_projection import loan_start_date
    from app.loan_state import refinanced_loan_ids
    imported_loans = {obj.id: obj for _, obj in inserted_loans}
    imported_grants = {(g.year, g.type): core_grant(g) for g in db.query(Grant).filter(Grant.user_id == user.id)}
    for _, obj in inserted_loans:
        start = loan_start_date(obj, imported_grants, imported_loans)
        cutoffs = [c.accrued_through for c in obj.interest_checkpoints]
        if cutoffs and (min(cutoffs) < start or obj.id in refinanced_loan_ids(imported_loans.values(), max(cutoffs))):
            raise HTTPException(400, "InterestCheckpoints: cutoff precedes disbursement or follows refinance")

    unique_numbers = _unique_loan_numbers(current_loans)

    def linked_loan(record, sheet):
        number, row = record["loan_number"], record["row"]
        link = record["loan_row"]
        if link is not None:
            if type(link) is not int or not 2 <= link <= len(inserted_loans) + 1:
                raise HTTPException(400, f"{sheet} row {row}: invalid Loans row. Include the original Loans sheet.")
            target = inserted_loans[link - 2][1]
            if (target.loan_number or "").strip() != (number or ""):
                raise HTTPException(400, f"{sheet} row {row}: Loan # differs from referenced Loans row")
            return target.id
        if sheet == "Sales" and not number:
            return None
        if number not in unique_numbers:
            raise HTTPException(400, f"{sheet} row {row}: Loan # must match exactly one loan")
        return unique_numbers[number]

    payments_created = len(loan_payments_raw)
    for lp in loan_payments_raw:
        db.add(LoanPayment(
            user_id=user.id,
            loan_id=linked_loan(lp, "LoanPayments"),
            date=_to_date(lp["date"]),
            amount=lp["amount"],
            notes=lp.get("notes") or "",
        ))

    sales_created = 0
    for s in sales_raw:
        lid = linked_loan(s, "Sales")
        db.add(Sale(
            user_id=user.id,
            date=_to_date(s["date"]),
            shares=s["shares"],
            price_per_share=s["price"],
            notes=s.get("notes") or "",
            loan_id=lid,
        ))
        sales_created += 1

    if payments_created or sales_created:
        db.flush()

    payoff_sales_created = 0
    if has_loans and not has_sales and generate_payoff_sales:
        from app.routers.loans import _compute_payoff_sale
        new_loans = db.query(Loan).filter(Loan.user_id == user.id).all()
        for ln in new_loans:
            if ln.due_date < date.today():
                continue  # past due: never settled automatically (see _upsert_generated_payoff_sale)
            try:
                suggestion = _compute_payoff_sale(ln, user, db)
                if suggestion["shares"] > 0 and suggestion["price_per_share"] > 0:
                    db.add(Sale(
                        user_id=user.id,
                        date=suggestion["date"],
                        shares=suggestion["shares"],
                        price_per_share=suggestion["price_per_share"],
                        loan_id=ln.id,
                        notes=suggestion["notes"],
                        is_generated=True,
                    ))
                    payoff_sales_created += 1
            except Exception:
                pass  # best-effort; missing price data etc. silently skipped
        if payoff_sales_created:
            db.flush()

    db.commit()
    sheets = [
        ("Schedule", has_schedule), ("Prices", has_prices), ("Loans", has_loans),
        ("LoanPayments", has_loan_payments), ("Sales", has_sales),
    ]
    event_cache.schedule_recompute(user.id)
    return {
        "grants": len(grants_raw),
        "prices": len(prices_raw),
        "loans": len(loans_raw),
        "loan_payments": payments_created,
        "sales": sales_created,
        "payoff_sales": payoff_sales_created,
        "sheets_imported": [s for s, present in sheets if present],
    }


# ============================================================
# BACKUP HELPERS & ENDPOINTS
# ============================================================

def _add_grant(user_id: int, g: dict, vesting: list, db: Session) -> None:
    """A workbook or backup row. Without its own vesting dates it predates
    stored schedules, so it gets the formula it was computed with then."""
    grant = Grant(user_id=user_id, year=_to_year(g["year"]), type=str(g["type"]).strip(),
                  shares=g["shares"], price=g["price"],
                  vest_start=_to_date(g["vest_start"]), periods=g["periods"],
                  exercise_date=_to_date(g["exercise_date"]), dp_shares=g.get("dp_shares", 0),
                  election_83b=bool(g.get("election_83b")))
    rows = ([(_to_date(d), int(n)) for d, n in vesting] if vesting
            else legacy_split(int(g["shares"]), _to_date(g["vest_start"]), int(g["periods"])))
    problem = check_schedule(rows, int(g["shares"]))
    if problem:
        raise HTTPException(status_code=400, detail=f"{grant.year} {grant.type}: {problem}")
    set_schedule(grant, rows)
    db.add(grant)


def _save_import_backup(user_id: int, has_schedule: bool, has_prices: bool, has_loans: bool,
                        has_loan_payments: bool, has_sales: bool, db: Session):
    """Snapshot the affected data types before an import overwrites them."""
    grants = []
    prices = []
    loans = []
    loan_payments = []
    sales = []
    if has_schedule:
        for g in db.query(Grant).filter(Grant.user_id == user_id).all():
            grants.append({
                "year": g.year, "type": g.type, "shares": g.shares, "price": g.price,
                "vest_start": str(g.vest_start), "periods": g.periods,
                "exercise_date": str(g.exercise_date), "dp_shares": g.dp_shares or 0,
                "election_83b": bool(g.election_83b),
                "vesting": [[str(d), n] for d, n in schedule_of(g)],
            })
    if has_prices:
        for p in db.query(Price).filter(Price.user_id == user_id).all():
            prices.append({"effective_date": str(p.effective_date), "price": p.price, "is_estimate": p.is_estimate,
                           "expected_announcement_date": str(p.expected_announcement_date) if p.expected_announcement_date else None,
                           "announced_date": str(p.announced_date) if p.announced_date else None,
                           "announcement_notified_at": p.announcement_notified_at.isoformat() if p.announcement_notified_at else None})
    if has_loans:
        all_loans = db.query(Loan).filter(Loan.user_id == user_id).all()
        loan_id_to_num = {ln.id: ln.loan_number or "" for ln in all_loans}
        for ln in all_loans:
            loans.append({
                "id": ln.id, "refinances_loan_id": ln.refinances_loan_id,
                "grant_year": ln.grant_year, "grant_type": ln.grant_type,
                "loan_type": ln.loan_type, "loan_year": ln.loan_year,
                "amount": ln.amount, "interest_rate": ln.interest_rate,
                "due_date": str(ln.due_date), "loan_number": ln.loan_number or "",
                "refinances_loan_number": loan_id_to_num.get(ln.refinances_loan_id, "") if ln.refinances_loan_id else "",
                "disbursed_on": str(ln.disbursed_on) if ln.disbursed_on else None,
                "interest_checkpoints": [{"statement_date": str(c.statement_date),
                    "accrued_through": str(c.accrued_through), "accrued_interest": c.accrued_interest,
                    "source": c.source} for c in ln.interest_checkpoints],
            })
    if has_loans or has_loan_payments:
        for lp in db.query(LoanPayment).filter(LoanPayment.user_id == user_id).all():
            all_loans_for_num = db.query(Loan).filter(Loan.id == lp.loan_id).first()
            loan_payments.append({
                "loan_id": lp.loan_id,
                "loan_number": all_loans_for_num.loan_number if all_loans_for_num else "",
                "date": str(lp.date), "amount": lp.amount, "notes": lp.notes or "",
            })
    if has_loans or has_sales:
        all_loans_map = {ln.id: ln.loan_number for ln in db.query(Loan).filter(Loan.user_id == user_id).all()}
        for s in db.query(Sale).filter(Sale.user_id == user_id).all():
            sales.append({
                "loan_id": s.loan_id,
                "date": str(s.date), "shares": s.shares, "price": s.price_per_share,
                **{field: getattr(s, field) for field in SALE_BACKUP_FIELDS},
                "notes": s.notes or "",
                "loan_number": all_loans_map.get(s.loan_id, "") if s.loan_id else "",
            })

    if not has_loans and (loan_payments or sales):
        # A partial snapshot has no Loans sheet to rebuild IDs from.
        numbers = _unique_loan_numbers(db.query(Loan).filter(Loan.user_id == user_id).all())
        for record in loan_payments + sales:
            if record["loan_id"] is not None and numbers.get((record["loan_number"] or "").strip()) != record["loan_id"]:
                raise HTTPException(400, "Assign unique loan numbers before replacing linked payments or sales separately.")

    if not grants and not prices and not loans and not loan_payments and not sales:
        return  # Nothing to back up

    db.add(ImportBackup(user_id=user_id, data_json=json.dumps(
        {"schema_version": 2, "included": {"grants": has_schedule, "prices": has_prices,
         "loans": has_loans, "loan_payments": has_loans or has_loan_payments, "sales": has_loans or has_sales},
         "grants": grants, "prices": prices, "loans": loans,
         "loan_payments": loan_payments, "sales": sales}
    )))
    db.flush()  # ensure new backup is visible in the trimming query
    # Trim to last _MAX_BACKUPS_PER_USER
    all_backups = (
        db.query(ImportBackup)
        .filter(ImportBackup.user_id == user_id)
        .order_by(ImportBackup.created_at.desc())
        .all()
    )
    for old in all_backups[_MAX_BACKUPS_PER_USER:]:
        db.delete(old)


BACKUP_GROUPS = ("grants", "prices", "loans", "loan_payments", "sales")


def _effective_included(data: dict) -> dict:
    """The groups a restore of this backup will replace. Schema-2 backups
    record the map at save time; older rows predate it, so inclusion is
    inferred from what they hold — the same rule restore itself applies,
    so the list never promises a different restore than the one that runs.

    The map describes restore's real dependency closure: replacing the
    loans rebuilds the loan graph, which deletes every current loan
    payment, sale and interest checkpoint whether or not the backup
    holds any, so a loans backup always includes those two groups (the
    writer's stored map already has this shape). Without the closure a
    legacy loans-only backup would promise that payments and sales
    survive a restore that actually clears them."""
    stored = data.get("included") or {}
    included = {key: bool(stored.get(key, bool(data.get(key)))) if "included" in data
                else bool(data.get(key)) for key in BACKUP_GROUPS}
    if included["loans"]:
        included["loan_payments"] = True
        included["sales"] = True
    return included


class BackupOut(BaseModel):
    id: int
    created_at: str
    grant_count: int
    price_count: int
    loan_count: int
    loan_payment_count: int = 0
    sale_count: int = 0
    included: dict = {}


@router.get("/import/backups", response_model=list[BackupOut])
def list_import_backups(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    backups = (
        db.query(ImportBackup)
        .filter(ImportBackup.user_id == user.id)
        .order_by(ImportBackup.created_at.desc())
        .all()
    )
    result = []
    for b in backups:
        data = json.loads(b.data_json)
        result.append(BackupOut(
            id=b.id,
            created_at=b.created_at.isoformat(),
            grant_count=len(data.get("grants", [])),
            price_count=len(data.get("prices", [])),
            loan_count=len(data.get("loans", [])),
            loan_payment_count=len(data.get("loan_payments", [])),
            sale_count=len(data.get("sales", [])),
            included=_effective_included(data),
        ))
    return result


@router.post("/import/backups/{backup_id}/restore", status_code=200)
def restore_import_backup(
    backup_id: int,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    # Serialize restores for this account under the same User row lock the
    # Excel import and the other grant-writing paths take: the
    # delete-then-insert below is only coherent against one writer, and a
    # restore racing an import (or a second restore) could otherwise
    # interleave into a mixed state. Taken before the backup is read, so a
    # queued restore acts on the row as the earlier writer left it. A
    # no-op on SQLite.
    db.query(User).filter(User.id == user.id).with_for_update().first()

    backup = db.query(ImportBackup).filter(
        ImportBackup.id == backup_id, ImportBackup.user_id == user.id
    ).first()
    if not backup:
        raise HTTPException(status_code=404, detail="Backup not found")

    data = json.loads(backup.data_json)
    grants = data.get("grants", [])
    prices = data.get("prices", [])
    loans = data.get("loans", [])
    loan_payments = data.get("loan_payments", [])
    sales = data.get("sales", [])
    if any((g.get("dp_shares") or 0) > 0 for g in grants):
        raise HTTPException(
            status_code=422,
            detail="Backup contains invalid positive dp_shares; values must be zero or negative",
        )

    included = _effective_included(data)
    if included.get("loans") or included.get("sales"):
        db.query(Sale).filter(Sale.user_id == user.id).delete()
    if included.get("loans") or included.get("loan_payments"):
        db.query(LoanPayment).filter(LoanPayment.user_id == user.id).delete()
    if included.get("loans"):
        db.query(Loan).filter(Loan.user_id == user.id).update({Loan.refinances_loan_id: None})
        db.query(LoanInterestCheckpoint).filter(LoanInterestCheckpoint.user_id == user.id).delete()
        db.query(Loan).filter(Loan.user_id == user.id).delete()
    if included.get("grants"):
        db.query(Grant).filter(Grant.user_id == user.id).delete()
    if included.get("prices"):
        db.query(Price).filter(Price.user_id == user.id).delete()

    # The included map governs inserts as well as deletes: a group the
    # backup does not include is left exactly as it is, even if a hand-made
    # or corrupted row carries payload rows for it. Backups the app writes
    # never pair rows with an excluded group, so this changes nothing for
    # them; it keeps the map the single source of truth for what a restore
    # will do, which is what the backups list reports.
    if included.get("grants"):
        for g in grants:
            _add_grant(user.id, g, g.get("vesting") or [], db)
    if included.get("prices"):
        for p in prices:
            db.add(Price(user_id=user.id, price=p["price"], **price_values(p),
                         announcement_notified_at=datetime.fromisoformat(p["announcement_notified_at"]) if p.get("announcement_notified_at") else None))

    inserted_loans: list[tuple[dict, Loan]] = []
    for ln in loans if included.get("loans") else []:
        loan_obj = Loan(
            user_id=user.id, grant_year=ln["grant_year"], grant_type=ln["grant_type"],
            loan_type=ln["loan_type"], loan_year=ln["loan_year"],
            amount=ln["amount"], interest_rate=ln["interest_rate"],
            due_date=_to_date(ln["due_date"]), loan_number=ln.get("loan_number", ""),
            disbursed_on=_to_date(ln["disbursed_on"]) if ln.get("disbursed_on") else None,
        )
        loan_obj.interest_checkpoints = [LoanInterestCheckpoint(
            user_id=user.id, **{**c, "statement_date": _to_date(c["statement_date"]),
                               "accrued_through": _to_date(c["accrued_through"])})
            for c in ln.get("interest_checkpoints", [])]
        db.add(loan_obj)
        inserted_loans.append((ln, loan_obj))

    db.flush()

    loan_id_map = {raw["id"]: obj.id for raw, obj in inserted_loans if "id" in raw}
    current_loans = db.query(Loan).filter(Loan.user_id == user.id).all()
    loan_num_to_id: dict[str, int] = {ln.loan_number: ln.id for ln in current_loans if ln.loan_number}
    for _, loan_obj in inserted_loans:
        num = (loan_obj.loan_number or "").strip()
        if num and num not in loan_num_to_id:
            loan_num_to_id[num] = loan_obj.id

    unique_numbers = _unique_loan_numbers(current_loans)

    # Pre-guard partial backups can identify an unnumbered loan only by ID.
    # A later Loans replacement can recycle that ID, even for another blank loan.
    unnumbered = {loan.id for loan in current_loans if not (loan.loan_number or "").strip()}
    if unnumbered and not included.get("loans"):
        later = db.query(ImportBackup).filter(
            ImportBackup.user_id == user.id, ImportBackup.id > backup.id
        ).all()
        for newer in later:
            saved = json.loads(newer.data_json)
            if saved.get("included", {}).get("loans") or saved.get("loans"):
                unnumbered.clear()
                break

    def restored_loan(record, *, required):
        # Prefer remapped IDs from the same snapshot, then unique numbers.
        # Replacing the account's loans can recycle a partial backup's IDs.
        original = record.get("loan_id")
        number = str(record.get("loan_number") or "").strip()
        if original in loan_id_map:
            return loan_id_map[original]
        if number in unique_numbers:
            return unique_numbers[number]
        if not number and original is not None and not included.get("loans"):
            if original in unnumbered:
                return original
            raise HTTPException(422, "The original unnumbered loan cannot be verified. Use a full backup containing the loan and its transactions.")
        if required or original is not None or number:
            raise HTTPException(422, "Cannot restore linked records. Restore matching loans with unique loan numbers first.")
        return None

    for ln_raw, loan_obj in inserted_loans:
        ref_num = str(ln_raw.get("refinances_loan_number") or "").strip()
        # Never point a loan at itself: the payoff schedule then treats it as
        # superseded and drops it while the dashboard still counts its principal.
        target = loan_id_map.get(ln_raw.get("refinances_loan_id")) or loan_num_to_id.get(ref_num)
        if target is not None and target != loan_obj.id:
            loan_obj.refinances_loan_id = target

    if included.get("loans"):
        from app.loan_state import validate_refinance_graph
        validate_refinance_graph(current_loans)
        db.flush()

    for lp in loan_payments if included.get("loan_payments") else []:
        db.add(LoanPayment(
            user_id=user.id, loan_id=restored_loan(lp, required=True),
            date=_to_date(lp["date"]), amount=lp["amount"], notes=lp.get("notes") or "",
        ))

    for s in sales if included.get("sales") else []:
        lid = restored_loan(s, required=False)
        db.add(Sale(
            user_id=user.id, date=_to_date(s["date"]),
            shares=s["shares"], price_per_share=s["price"],
            notes=s.get("notes") or "", loan_id=lid,
            **{field: s[field] for field in SALE_BACKUP_FIELDS if field in s},
        ))

    db.commit()
    event_cache.schedule_recompute(user.id)
    return {
        "restored_grants": len(grants) if included.get("grants") else 0,
        "restored_prices": len(prices) if included.get("prices") else 0,
        "restored_loans": len(loans) if included.get("loans") else 0,
        "restored_loan_payments": len(loan_payments) if included.get("loan_payments") else 0,
        "restored_sales": len(sales) if included.get("sales") else 0,
    }


# ============================================================
# TEMPLATE DOWNLOAD
# ============================================================

@router.get("/import/template")
def download_template():
    """Download an empty Excel template with correct headers and example rows."""
    wb = openpyxl.Workbook()

    # Schedule sheet
    ws = wb.active
    ws.title = "Schedule"
    _write_headers(ws, ["Year", "Type", "Shares", "Price", "Vest Start", "Periods",
                        "Exercise Date", "DP Shares", "83(b)"])
    _body_cell(ws, 2, 1, 2020)
    _body_cell(ws, 2, 2, "Purchase")
    _body_cell(ws, 2, 3, 10000)
    _body_cell(ws, 2, 4, 5.00, "\\$#,##0.00")
    _body_cell(ws, 2, 5, date(2020, 3, 15), "mm/dd/yyyy")
    _body_cell(ws, 2, 6, 5)
    _body_cell(ws, 2, 7, date(2030, 3, 15), "mm/dd/yyyy")
    _body_cell(ws, 2, 8, 0)
    _body_cell(ws, 2, 9, False)
    _body_cell(ws, 3, 1, 2020)
    _body_cell(ws, 3, 2, "Catch-Up")
    _body_cell(ws, 3, 3, 1000)
    _body_cell(ws, 3, 4, 0.00, "\\$#,##0.00")
    _body_cell(ws, 3, 5, date(2021, 9, 30), "mm/dd/yyyy")
    _body_cell(ws, 3, 6, 5)
    _body_cell(ws, 3, 7, date(2020, 12, 31), "mm/dd/yyyy")
    _body_cell(ws, 3, 8, 0)
    _body_cell(ws, 3, 9, False)
    for col, note in [(1, "e.g. 2020"), (2, "Purchase, Bonus, or Catch-Up"), (3, "# of shares"),
                      (4, "$ per share (0 for Catch-Up/Bonus)"), (5, "mm/dd/yyyy"), (6, "# vesting periods"),
                      (9, "TRUE if an 83(b) election was filed for this grant, else FALSE")]:
        ws.cell(row=1, column=col).comment = Comment(note, "Template")
    ws.cell(row=3, column=2).comment = Comment(
        "Catch-Up = $0 cost basis; shares vest as ordinary income", "Template"
    )

    # Loans sheet
    ws_loans = wb.create_sheet("Loans")
    _write_headers(ws_loans, ["Loan #", "Grant Year", "Grant Type", "Loan Type", "Loan Year",
                               "Amount", "Rate", "Due Date", "Refinances Loan #", "Disbursed On"])
    _body_cell(ws_loans, 2, 1, "L001")
    _body_cell(ws_loans, 2, 2, 2020)
    _body_cell(ws_loans, 2, 3, "Purchase")
    _body_cell(ws_loans, 2, 4, "Interest")
    _body_cell(ws_loans, 2, 5, 2020)
    _body_cell(ws_loans, 2, 6, 5000.00, "\\$#,##0.00")
    _body_cell(ws_loans, 2, 7, 0.05, "0.00%")
    _body_cell(ws_loans, 2, 8, date(2025, 3, 15), "mm/dd/yyyy")
    for col, note in [(3, "Purchase or Bonus"), (4, "Interest, Tax, or Purchase"),
                      (7, "decimal, e.g. 0.05 = 5%"),
                      (9, "Loan # of the loan this one refinances (leave blank if none)")]:
        ws_loans.cell(row=1, column=col).comment = Comment(note, "Template")

    # LoanPayments sheet
    ws_lp = wb.create_sheet("LoanPayments")
    _write_headers(ws_lp, ["Loan #", "Date", "Amount", "Notes"])
    _body_cell(ws_lp, 2, 1, "L001")
    _body_cell(ws_lp, 2, 2, date(2024, 6, 1), "mm/dd/yyyy")
    _body_cell(ws_lp, 2, 3, 1000.00, "\\$#,##0.00")
    _body_cell(ws_lp, 2, 4, "")
    ws_lp.cell(row=1, column=1).comment = Comment("Loan # from the Loans sheet", "Template")
    ws_lp.cell(row=1, column=3).comment = Comment("Cash amount paid early against this loan", "Template")

    # Prices sheet
    ws_prices = wb.create_sheet("Prices")
    _write_headers(ws_prices, ["Date", "Price"])
    _body_cell(ws_prices, 2, 1, date(2020, 1, 1), "mm/dd/yyyy")
    _body_cell(ws_prices, 2, 2, 5.00, "\\$#,##0.00")
    ws_prices.cell(row=1, column=1).comment = Comment("One row per annual price update", "Template")

    # Sales sheet
    ws_sales_t = wb.create_sheet("Sales")
    _write_headers(ws_sales_t, ["Date", "Shares", "Price", "Notes", "Loan #"])
    _body_cell(ws_sales_t, 2, 1, date(2025, 3, 15), "mm/dd/yyyy")
    _body_cell(ws_sales_t, 2, 2, 500, "#,##0")
    _body_cell(ws_sales_t, 2, 3, 5.00, "\\$#,##0.00")
    _body_cell(ws_sales_t, 2, 4, "")
    _body_cell(ws_sales_t, 2, 5, None)
    ws_sales_t.cell(row=1, column=5).comment = Comment(
        "Loan # from the Loans sheet — fill in if this sale was to cover a loan payoff", "Template"
    )

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)

    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename=Vesting_Template.xlsx"},
    )


# ============================================================
# SAMPLE DOWNLOAD
# ============================================================

@router.get("/import/sample")
def download_sample():
    """Download a sample Excel file pre-filled with realistic fake data and explanatory comments."""
    from openpyxl.comments import Comment

    wb = openpyxl.Workbook()

    # ---- Schedule sheet ----
    ws = wb.active
    ws.title = "Schedule"
    _write_headers(ws, ["Year", "Type", "Shares", "Price", "Vest Start", "Periods", "Exercise Date", "DP Shares", "83(b)"])

    # Header comments
    header_comments = [
        (1, "The year of this grant — matches your Epic annual statement (e.g. 2020)."),
        (2, "Grant type: Purchase, Bonus, Catch-Up, Free, etc."),
        (3, "Total shares in this grant."),
        (4, "Purchase price per share ($0 for RSU/Bonus grants, strike price for options)."),
        (5, "Date vesting begins (the day Epic starts the vesting clock)."),
        (6, "Number of vesting periods (e.g. 8 = quarterly over 4 years, 4 = quarterly over 2 years)."),
        (7, "Date by which options must be exercised. For RSU/Bonus grants use Dec 31 of the grant year."),
        (8, "Down-payment shares used to buy this grant (from purchase confirmation). "
            "Negative means Epic returned shares to you. 0 if none."),
        (9, "TRUE if you filed an 83(b) election within 30 days of this grant. FALSE (or blank) otherwise."),
    ]
    for col, note in header_comments:
        ws.cell(row=1, column=col).comment = Comment(note, "Sample")

    sched_rows = [
        (2020, "Purchase", 50000, 1.85, date(2022, 6, 15), 5, date(2020, 12, 31), 0,     False),
        (2020, "Bonus",    5000,  0.00, date(2022, 6, 15), 4, date(2020, 12, 31), 0,     False),
        (2020, "Catch-Up", 3000, 0.00, date(2021, 9, 30), 5, date(2020, 12, 31), 0,     False),
        (2021, "Purchase", 80000, 2.20, date(2023, 9, 30), 5, date(2021, 12, 31), 0,     False),
        (2021, "Catch-Up", 3000, 0.00, date(2022, 9, 20), 5, date(2021, 12, 31), 0,     False),
        (2022, "Purchase", 100000, 2.75, date(2024, 9, 30), 4, date(2022, 12, 31), 0,    False),
        (2022, "Bonus",    20000, 0.00, date(2027, 9, 30), 1, date(2022, 12, 31), 0,     False),
        (2023, "Purchase", 120000, 3.10, date(2025, 9, 30), 4, date(2023, 12, 31), 0,    False),
        (2024, "Purchase", 150000, 3.60, date(2026, 9, 30), 4, date(2024, 12, 31), -15000, False),
    ]
    fmts = [None, None, "#,##0", "\\$#,##0.00", "mm/dd/yyyy", None, "mm/dd/yyyy", "#,##0", None]
    for r, row_data in enumerate(sched_rows, 2):
        for c, (val, fmt) in enumerate(zip(row_data, fmts, strict=True), 1):
            _body_cell(ws, r, c, val, fmt)

    # Annotate first data row
    first_row_notes = [
        (1, "2020 = grant issued in 2020"),
        (2, "Purchase = standard yearly purchase grant"),
        (3, "50,000 total shares in this grant"),
        (4, "$1.85 = price per share at purchase (from statement)"),
        (5, "Vesting starts June 15, 2022"),
        (6, "5 periods = 5 quarterly vests"),
        (7, "Exercise deadline Dec 31, 2020 (RSU-style — use grant year end)"),
        (8, "0 = no down-payment shares used"),
    ]
    for col, note in first_row_notes:
        ws.cell(row=2, column=col).comment = Comment(note, "Sample")

    # Catch-Up row notes (rows 4 and 6 = 2020 and 2021 catch-up)
    for catch_up_row in [4, 6]:
        ws.cell(row=catch_up_row, column=2).comment = Comment(
            "Catch-Up = $0 cost basis; all vested shares are taxed as ordinary income (no capital gains component)", "Sample"
        )
        ws.cell(row=catch_up_row, column=4).comment = Comment(
            "$0 cost basis — the full share value at vest time is ordinary income", "Sample"
        )

    # DP Shares note on the row that uses it
    ws.cell(row=len(sched_rows) + 1, column=8).comment = Comment(
        "-15,000 = Epic returned 15,000 shares as a down-payment credit (enter as negative)", "Sample"
    )

    # ---- Loans sheet ----
    ws_loans = wb.create_sheet("Loans")
    _write_headers(ws_loans, ["Loan #", "Grant Year", "Grant Type", "Loan Type", "Loan Year",
                               "Amount", "Rate", "Due Date", "Refinances Loan #", "Disbursed On"])

    loan_header_comments = [
        (1, "Loan number from your Epic statement (e.g. 002001). Used to match payoff sales."),
        (2, "Year of the grant this loan is associated with."),
        (3, "Grant type — must match the Schedule sheet (e.g. Purchase, Bonus)."),
        (4, "Loan type: Purchase (original purchase loan), Interest (accrued interest loan), "
            "Tax (tax withholding loan)."),
        (5, "Year this loan was issued."),
        (6, "Principal amount of the loan in dollars."),
        (7, "Annual interest rate as a decimal (e.g. 0.0095 = 0.95%)."),
        (8, "Loan due date — when you must repay it."),
        (9, "Loan # of the older loan this one replaced via refinance. Leave blank if this is not a refinance. "
            "When set, the older loan's payoff event shows as 'Refinanced' with $0 cash due."),
    ]
    for col, note in loan_header_comments:
        ws_loans.cell(row=1, column=col).comment = Comment(note, "Sample")

    loan_rows = [
        ("002001", 2020, "Purchase", "Purchase",  2020, 92500.00,  0.0095, date(2029, 7, 15), None),
        ("002002", 2020, "Purchase", "Interest",  2022,   850.00,  0.0200, date(2029, 7, 15), None),
        ("002003", 2020, "Purchase", "Interest",  2023,  1100.00,  0.0350, date(2029, 7, 15), None),
        ("003001", 2021, "Purchase", "Purchase",  2021, 176000.00, 0.0095, date(2030, 7, 15), None),
        ("003002", 2021, "Purchase", "Interest",  2023,  1620.00,  0.0350, date(2030, 7, 15), None),
        ("004001", 2022, "Purchase", "Purchase",  2022, 275000.00, 0.0200, date(2031, 6, 30), None),
        ("005001", 2023, "Purchase", "Purchase",  2023, 372000.00, 0.0350, date(2032, 6, 30), None),
        ("006001", 2024, "Purchase", "Purchase",  2024, 540000.00, 0.0400, date(2033, 6, 30), None),
    ]
    loan_fmts = [None, None, None, None, None, "\\$#,##0.00", "0.00%", "mm/dd/yyyy", None]
    for r, row_data in enumerate(loan_rows, 2):
        for c, (val, fmt) in enumerate(zip(row_data, loan_fmts, strict=True), 1):
            _body_cell(ws_loans, r, c, val, fmt)

    loan_first_notes = [
        (1, "002001 = loan number from your Epic statement"),
        (2, "2020 = this loan is for the 2020 grant"),
        (3, "Purchase = matches the Type in the Schedule sheet"),
        (4, "Purchase = the original loan taken to buy the shares"),
        (5, "2020 = year this loan was issued"),
        (6, "$92,500 = principal loan amount"),
        (7, "0.0095 = 0.95% annual interest rate"),
        (8, "Due July 15, 2029"),
        (9, "Leave blank — this loan is not a refinance of another loan"),
    ]
    for col, note in loan_first_notes:
        ws_loans.cell(row=2, column=col).comment = Comment(note, "Sample")

    ws_loans.cell(row=3, column=4).comment = Comment(
        "Interest = a separate loan Epic issued for accumulated interest on the Purchase loan", "Sample"
    )

    # ---- Prices sheet ----
    ws_prices = wb.create_sheet("Prices")
    _write_headers(ws_prices, ["Date", "Price"])
    ws_prices.cell(row=1, column=1).comment = Comment(
        "One row per year. Epic announces the share price each March. "
        "The first row's price is used as the baseline for all cap-gains calculations.", "Sample"
    )
    ws_prices.cell(row=1, column=2).comment = Comment("Share price in dollars on that date.", "Sample")

    price_rows = [
        (date(2020, 1, 1), 1.85),
        (date(2021, 1, 1), 2.20),
        (date(2022, 1, 1), 2.75),
        (date(2023, 1, 1), 3.10),
        (date(2024, 1, 1), 3.60),
        (date(2025, 1, 1), 4.25),
        (date(2026, 1, 1), 5.10),
    ]
    for r, (d, p) in enumerate(price_rows, 2):
        _body_cell(ws_prices, r, 1, d, "mm/dd/yyyy")
        _body_cell(ws_prices, r, 2, p, "\\$#,##0.00")
        _body_cell(ws_prices, r, 3, False)
        _body_cell(ws_prices, r, 5, date(d.year, 3, 1), "mm/dd/yyyy")

    ws_prices.cell(row=2, column=1).comment = Comment(
        "January 1, 2020 = applicable date; March 1 in Announced Date records the announcement", "Sample"
    )
    ws_prices.cell(row=2, column=2).comment = Comment("$1.85 per share in 2020", "Sample")

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename=Vesting_Sample.xlsx"},
    )


# ============================================================
# EXPORT
# ============================================================

_SCHED_HEADERS = ["Year", "Type", "Shares", "Price", "Vest Start", "Periods",
                   "Exercise Date", "DP Shares", "83(b)"]
_LOAN_HEADERS = ["Loan #", "Grant Year", "Grant Type", "Loan Type", "Loan Year",
                  "Amount", "Rate", "Due Date", "Refinances Loan #", "Disbursed On"]
_PRICE_HEADERS = ["Date", "Price", "Is Estimate", "Expected Announcement Date", "Announced Date"]
_LOAN_PAYMENT_HEADERS = ["Loan #", "Date", "Amount", "Notes"]
_SALE_HEADERS = ["Date", "Shares", "Price", "Notes", "Loan #"]
_EVENT_HEADERS = ["Date", "Grant Year", "Grant Type", "Event Type",
                  "Granted Shares", "Grant Price", "Exercise Price",
                  "Vested Shares", "Cum Shares", "Price Increase",
                  "Share Price", "Income", "Cum Income",
                  "Cap Gains", "Price Cap Gains", "Total Cap Gains", "Cum Cap Gains"]

_HEADER_FILL = PatternFill("solid", fgColor="FF4472C4")
_HEADER_FONT = Font(name="Arial", size=10, bold=True, color="FFFFFFFF")
_BODY_FONT = Font(name="Arial", size=10)
_ALT_FILL = PatternFill("solid", fgColor="FFE8E7FC")
_WHITE_FILL = PatternFill("solid", fgColor="FFFFFFFF")


def _write_headers(ws, headers):
    for i, h in enumerate(headers, 1):
        c = ws.cell(row=1, column=i, value=h)
        c.fill = _HEADER_FILL
        c.font = _HEADER_FONT


def _safe_str(v):
    """Prefix formula-initiating characters so spreadsheet apps treat the cell as text."""
    if isinstance(v, str) and v[:1] in FORMULA_LEADS:
        return "'" + v
    return v


def _body_cell(ws, row, col, val, fmt=None):
    c = ws.cell(row=row, column=col, value=_safe_str(val))
    c.font = _BODY_FONT
    c.fill = _ALT_FILL if row % 2 == 0 else _WHITE_FILL
    if fmt:
        c.number_format = fmt


@router.get("/export/excel")
def export_excel(
    as_of: str | None = Query(default=None, description="YYYY-MM-DD; omit for everything"),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """The full dataset, optionally as it stood on a date.

    Reconciling against a document dated months ago needs the data of that date,
    not of today. Nothing here is versioned, so "as of" is read off the domain
    dates each record already carries: a grant exists from its exercise date, a
    price from its effective date, a sale or payment from the day it happened.
    Loans carry no origination date, only the year they were drawn, so they are
    filtered by year — the same rule the holdings report uses.
    """
    from scaffold.rate_limit import check_rate
    check_rate(user.id, "export_excel", max_calls=10, window_secs=300)

    as_of_date = None
    if as_of:
        try:
            as_of_date = _to_date(as_of)
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid date format, use YYYY-MM-DD") from None

    grants_db = db.query(Grant).filter(Grant.user_id == user.id).order_by(Grant.year).all()
    loans_db = db.query(Loan).filter(Loan.user_id == user.id).order_by(Loan.due_date).all()
    prices_db = db.query(Price).filter(Price.user_id == user.id).order_by(Price.effective_date).all()
    payments_db = db.query(LoanPayment).filter(LoanPayment.user_id == user.id).order_by(LoanPayment.date).all()
    sales_db = db.query(Sale).filter(Sale.user_id == user.id).order_by(Sale.date).all()

    stamp = f"_{as_of_date.isoformat()}" if as_of_date else ""
    if as_of_date is not None:
        grants_db = [g for g in grants_db if g.exercise_date <= as_of_date]
        kept = {(g.year, g.type) for g in grants_db}
        loans_db = [ln for ln in loans_db if loan_is_drawn(ln, as_of_date)
                    and (ln.grant_year, ln.grant_type) in kept]
        # A refinance link pointing outside the window resolves to no number
        # through the lookup below, which is built from the loans that survive.
        live = {ln.id for ln in loans_db}
        prices_db = [p for p in prices_db if p.effective_date <= as_of_date]
        payments_db = [lp for lp in payments_db if lp.date <= as_of_date and lp.loan_id in live]
        sales_db = [sl for sl in sales_db if sl.date <= as_of_date]

    # Build loan_id → loan_number lookup for export
    loan_id_to_num = {ln.id: ln.loan_number or "" for ln in loans_db}

    wb = openpyxl.Workbook()

    # -- Schedule sheet --
    ws_sched = wb.active
    ws_sched.title = "Schedule"
    _write_headers(ws_sched, _SCHED_HEADERS)
    for i, g in enumerate(grants_db, 2):
        _body_cell(ws_sched, i, 1, g.year)
        _body_cell(ws_sched, i, 2, g.type)
        _body_cell(ws_sched, i, 3, g.shares, "#,##0")
        _body_cell(ws_sched, i, 4, g.price, "\\$#,##0.00")
        _body_cell(ws_sched, i, 5, g.vest_start, "mm/dd/yyyy")
        _body_cell(ws_sched, i, 6, g.periods)
        _body_cell(ws_sched, i, 7, g.exercise_date, "mm/dd/yyyy")
        _body_cell(ws_sched, i, 8, g.dp_shares, "#,##0")
        _body_cell(ws_sched, i, 9, bool(g.election_83b))

    # -- Loans sheet --
    ws_loans = wb.create_sheet("Loans")
    _write_headers(ws_loans, _LOAN_HEADERS)
    for i, ln in enumerate(loans_db, 2):
        _body_cell(ws_loans, i, 1, ln.loan_number)
        _body_cell(ws_loans, i, 2, ln.grant_year)
        _body_cell(ws_loans, i, 3, ln.grant_type)
        _body_cell(ws_loans, i, 4, ln.loan_type)
        _body_cell(ws_loans, i, 5, ln.loan_year)
        _body_cell(ws_loans, i, 6, ln.amount, "\\$#,##0.00")
        _body_cell(ws_loans, i, 7, ln.interest_rate, "0.00%")
        _body_cell(ws_loans, i, 8, ln.due_date, "mm/dd/yyyy")
        ref_num = loan_id_to_num.get(ln.refinances_loan_id, "") if ln.refinances_loan_id else ""
        _body_cell(ws_loans, i, 9, ref_num or None)
        _body_cell(ws_loans, i, 10, ln.disbursed_on, "mm/dd/yyyy")

    ws_checkpoints = wb.create_sheet("InterestCheckpoints")
    _write_headers(ws_checkpoints, ["Loans Row", "Statement Date", "Accrued Through", "Accrued Interest", "Source"])
    cp_row = 2
    for loan_row, loan in enumerate(loans_db, 2):
        for checkpoint in loan.interest_checkpoints:
            if as_of_date and checkpoint.accrued_through > as_of_date:
                continue
            for col, value in enumerate((loan_row, checkpoint.statement_date, checkpoint.accrued_through,
                                         checkpoint.accrued_interest, checkpoint.source), 1):
                _body_cell(ws_checkpoints, cp_row, col, value, "mm/dd/yyyy" if col in (2, 3) else None)
            cp_row += 1

    # -- Vesting sheet: the schedule itself, one row per date --
    ws_vest = wb.create_sheet("Vesting")
    _write_headers(ws_vest, ["Year", "Type", "Date", "Shares"])
    row_v = 2
    for g in grants_db:
        for d, n in schedule_of(g):
            _body_cell(ws_vest, row_v, 1, g.year)
            _body_cell(ws_vest, row_v, 2, g.type)
            _body_cell(ws_vest, row_v, 3, d, "mm/dd/yyyy")
            _body_cell(ws_vest, row_v, 4, n, "#,##0")
            row_v += 1

    # Only use positional links when a number cannot identify the loan.
    unique_ids = set(_unique_loan_numbers(loans_db).values())
    loan_rows = {ln.id: i for i, ln in enumerate(loans_db, 2) if ln.id not in unique_ids}

    # -- LoanPayments sheet --
    ws_payments = wb.create_sheet("LoanPayments")
    _write_headers(ws_payments, [*_LOAN_PAYMENT_HEADERS, "Loans Row"])
    for i, lp in enumerate(payments_db, 2):
        _body_cell(ws_payments, i, 1, loan_id_to_num.get(lp.loan_id, ""))
        _body_cell(ws_payments, i, 2, lp.date, "mm/dd/yyyy")
        _body_cell(ws_payments, i, 3, lp.amount, "\\$#,##0.00")
        _body_cell(ws_payments, i, 4, lp.notes or "")
        if lp.loan_id in loan_rows:
            _body_cell(ws_payments, i, 5, loan_rows[lp.loan_id])

    # -- Sales sheet --
    ws_sales = wb.create_sheet("Sales")
    _write_headers(ws_sales, [*_SALE_HEADERS, "Loans Row"])
    for i, s in enumerate(sales_db, 2):
        _body_cell(ws_sales, i, 1, s.date, "mm/dd/yyyy")
        _body_cell(ws_sales, i, 2, s.shares, "#,##0")
        _body_cell(ws_sales, i, 3, s.price_per_share, "\\$#,##0.00")
        _body_cell(ws_sales, i, 4, s.notes or "")
        loan_num = loan_id_to_num.get(s.loan_id, "") if s.loan_id else ""
        _body_cell(ws_sales, i, 5, loan_num or None)
        if s.loan_id in loan_rows:
            _body_cell(ws_sales, i, 6, loan_rows[s.loan_id])

    # -- Prices sheet --
    ws_prices = wb.create_sheet("Prices")
    _write_headers(ws_prices, _PRICE_HEADERS)
    for i, p in enumerate(prices_db, 2):
        _body_cell(ws_prices, i, 1, p.effective_date, "mm/dd/yyyy")
        _body_cell(ws_prices, i, 2, p.price, "\\$#,##0.00")
        _body_cell(ws_prices, i, 3, p.is_estimate)
        _body_cell(ws_prices, i, 4, p.expected_announcement_date, "mm/dd/yyyy")
        _body_cell(ws_prices, i, 5, p.announced_date, "mm/dd/yyyy")

    # -- Events sheet (use existing writer for formulas) --
    ws_events = wb.create_sheet("Events")
    _write_headers(ws_events, _EVENT_HEADERS)

    # Generate events for formula-based writing
    grants_dicts = [core_grant(g) for g in grants_db]

    prices_dicts = [{"date": datetime.combine(p.effective_date, datetime.min.time()), "price": p.price} for p in prices_db]

    loans_dicts = [{
        "grant_yr": ln.grant_year, "grant_type": ln.grant_type,
        "loan_type": ln.loan_type, "loan_year": ln.loan_year,
        "amount": ln.amount, "interest_rate": ln.interest_rate,
        "due": datetime.combine(ln.due_date, datetime.min.time()),
        "loan_number": ln.loan_number,
    } for ln in loans_db]

    if grants_dicts or prices_dicts:
        initial_price = prices_dicts[0]["price"] if prices_dicts else 0
        timeline = get_timeline(user.id, grants_dicts, prices_dicts, loans_dicts, initial_price)

        # Save to temp file so write_events_to_excel can open it
        with tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False) as tmp:
            tmp_path = tmp.name
            wb.save(tmp_path)

        write_events_to_excel(tmp_path, timeline, prices_dicts)

        # Re-read the file with events written
        import os
        with open(tmp_path, "rb") as f:
            content = f.read()
        os.unlink(tmp_path)
    else:
        buf = io.BytesIO()
        wb.save(buf)
        content = buf.getvalue()

    return StreamingResponse(
        io.BytesIO(content),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename=Vesting{stamp}.xlsx"},
    )


# ---------------------------------------------------------------------------
# Holdings report — nicely formatted Excel for financial/estate planners
# ---------------------------------------------------------------------------

_TITLE_FONT = Font(name="Arial", size=14, bold=True)
_SUBTITLE_FONT = Font(name="Arial", size=10, italic=True, color="FF666666")
_SECTION_FONT = Font(name="Arial", size=11, bold=True)
_SECTION_FILL = PatternFill("solid", fgColor="FFE2E0F0")
_REPORT_HEADER_FILL = PatternFill("solid", fgColor="FF4472C4")
_REPORT_HEADER_FONT = Font(name="Arial", size=10, bold=True, color="FFFFFFFF")


def _report_header(ws, row, headers):
    for i, h in enumerate(headers, 1):
        c = ws.cell(row=row, column=i, value=h)
        c.fill = _REPORT_HEADER_FILL
        c.font = _REPORT_HEADER_FONT


def _report_cell(ws, row, col, val, fmt=None):
    c = ws.cell(row=row, column=col, value=_safe_str(val))
    c.font = _BODY_FONT
    c.fill = _ALT_FILL if row % 2 == 0 else _WHITE_FILL
    if fmt:
        c.number_format = fmt
    return c


@router.get("/export/holdings-report")
def export_holdings_report(
    as_of: str = Query(..., description="Date in YYYY-MM-DD format"),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Generate a formatted holdings report Excel for a given date."""
    from scaffold.rate_limit import check_rate
    check_rate(user.id, "export_holdings_report", max_calls=10, window_secs=300)

    from openpyxl.utils import get_column_letter
    from openpyxl.styles import Border, Side

    try:
        as_of_date = _to_date(as_of)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid date format, use YYYY-MM-DD") from None


    grants_db = db.query(Grant).filter(Grant.user_id == user.id).order_by(Grant.year).all()
    loans_db = db.query(Loan).filter(Loan.user_id == user.id).order_by(Loan.due_date).all()
    prices_db = db.query(Price).filter(Price.user_id == user.id).order_by(Price.effective_date).all()
    sales_db = db.query(Sale).filter(Sale.user_id == user.id).order_by(Sale.date).all()
    payments_db = db.query(LoanPayment).filter(LoanPayment.user_id == user.id).all()
    ts_row = db.query(TaxSettings).filter(TaxSettings.user_id == user.id).first()

    income_rate = (ts_row.federal_income_rate + ts_row.state_income_rate) if ts_row else 0

    # Build timeline for income/cap gains
    grants_dicts = [core_grant(g) for g in grants_db]
    prices_dicts = [{"date": datetime.combine(p.effective_date, datetime.min.time()), "price": p.price} for p in prices_db]
    loans_dicts = [{
        "grant_yr": ln.grant_year, "grant_type": ln.grant_type,
        "loan_type": ln.loan_type, "loan_year": ln.loan_year,
        "amount": ln.amount, "interest_rate": ln.interest_rate,
        "due": datetime.combine(ln.due_date, datetime.min.time()),
        "loan_number": ln.loan_number,
    } for ln in loans_db]

    initial_price = prices_dicts[0]["price"] if prices_dicts else 0
    timeline = get_timeline(user.id, grants_dicts, prices_dicts, loans_dicts, initial_price) if grants_dicts else []
    from app.routers.sales import _remaining_holdings
    remaining_by_grant = {
        (row["grant_year"], row["grant_type"]): row["vested_shares"]
        for row in _remaining_holdings(user, db, as_of_date)
    }

    # Current share price as of date
    current_price = 0.0
    for ev in timeline:
        ev_date = ev["date"]
        if isinstance(ev_date, datetime):
            ev_date = ev_date.date()
        if ev_date <= as_of_date:
            current_price = ev.get("share_price", current_price)

    # Determine if the effective price is an estimate
    price_is_estimate = False
    for p in prices_db:
        if p.effective_date <= as_of_date:
            price_is_estimate = bool(p.is_estimate)
        else:
            break

    # Settled / refinanced loan IDs
    from app.loan_state import refinanced_loan_ids
    settled_ids = set()
    for s in sales_db:
        if s.loan_id and s.date <= as_of_date:
            settled_ids.add(s.loan_id)
    # This whole block is an as-of picture, so supersession is too: a refinance
    # dated after the report date has not relieved the old debt yet.
    refinanced_ids = refinanced_loan_ids(loans_db, as_of_date)

    early_paid = {}
    for lp in payments_db:
        if lp.date <= as_of_date:
            early_paid[lp.loan_id] = early_paid.get(lp.loan_id, 0) + lp.amount

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Holdings Report"

    # --- Title block ---
    ws.cell(row=1, column=1, value="Equity Holdings Report").font = _TITLE_FONT
    ws.cell(row=2, column=1, value=f"As of {as_of_date.strftime('%B %d, %Y')}").font = _SUBTITLE_FONT
    ws.cell(row=3, column=1,
            value=f"Generated {datetime.now().strftime('%B %d, %Y at %I:%M %p')}. "
                  "This report is for informational purposes. Consult your tax advisor before making financial decisions."
            ).font = Font(name="Arial", size=9, italic=True, color="FF999999")
    price_label = f"Share Price: {current_price:.2f}" + (" (estimated)" if price_is_estimate else "")
    ws.cell(row=4, column=1, value=price_label).font = Font(name="Arial", size=10, bold=True)

    # --- SECTION 1: Holdings by Grant ---
    row = 6
    ws.cell(row=row, column=1, value="HOLDINGS BY GRANT").font = _SECTION_FONT
    for col in range(1, 11):
        ws.cell(row=row, column=col).fill = _SECTION_FILL
    row += 1

    vested_value_label = "Vested Value (est.)" if price_is_estimate else "Vested Value"
    holdings_headers = [
        "Grant", "Exercise Date", "Cost Basis/Share", "Vested Shares",
        "Shares Held", "Unvested Shares", "Unvested Value (Cost Basis)",
        vested_value_label, "Est. Taxes Paid", "Outstanding Loans",
    ]
    _report_header(ws, row, holdings_headers)
    row += 1

    totals = {
        "vested": 0, "held": 0, "unvested": 0, "unvested_value": 0.0,
        "value": 0.0, "tax": 0.0, "loan": 0.0,
    }

    for g in grants_db:
        # Compute vested from schedule
        vested = vested_by(g, as_of_date)
        unvested = g.shares - vested
        unvested_value = unvested * (g.price or 0.0)
        held_vested = remaining_by_grant.get((g.year, g.type), 0)
        vested_value = held_vested * current_price

        # Outstanding loans for this grant
        grant_loans = [ln for ln in loans_db
                       if ln.grant_year == g.year and ln.grant_type == g.type
                       and loan_is_drawn(ln, as_of_date)
                       and ln.id not in settled_ids and ln.id not in refinanced_ids]
        total_loan = sum(max(0, ln.amount - early_paid.get(ln.id, 0)) for ln in grant_loans)

        # Taxes: tax loans + income tax on vesting
        tax_loans = sum(ln.amount for ln in loans_db
                        if ln.loan_type == "Tax" and ln.grant_year == g.year
                        and ln.grant_type == g.type and loan_is_drawn(ln, as_of_date))
        vesting_income_tax = 0.0
        for ev in timeline:
            ev_date = ev["date"]
            if isinstance(ev_date, datetime):
                ev_date = ev_date.date()
            if ev_date > as_of_date:
                break
            if (ev.get("grant_year") == g.year and ev.get("grant_type") == g.type
                    and ev.get("income", 0) > 0 and ev.get("event_type") == "Vesting"
                    and not ev.get("election_83b")):
                vesting_income_tax += ev["income"] * income_rate
        total_tax = tax_loans + vesting_income_tax

        _report_cell(ws, row, 1, f"{g.year} {g.type}")
        _report_cell(ws, row, 2, g.exercise_date, "mm/dd/yyyy")
        _report_cell(ws, row, 3, g.price, "\\$#,##0.00")
        _report_cell(ws, row, 4, vested, "#,##0")
        _report_cell(ws, row, 5, held_vested, "#,##0")
        _report_cell(ws, row, 6, unvested, "#,##0")
        _report_cell(ws, row, 7, round(unvested_value, 2), "\\$#,##0")
        _report_cell(ws, row, 8, round(vested_value, 2), "\\$#,##0")
        _report_cell(ws, row, 9, round(total_tax, 2), "\\$#,##0")
        _report_cell(ws, row, 10, round(total_loan, 2), "\\$#,##0")

        totals["vested"] += vested
        totals["held"] += held_vested
        totals["unvested"] += unvested
        totals["unvested_value"] += unvested_value
        totals["value"] += vested_value
        totals["tax"] += total_tax
        totals["loan"] += total_loan
        row += 1

    # Totals row
    for col in range(1, 11):
        ws.cell(row=row, column=col).border = Border(top=Side(style="thin", color="FF4472C4"))
    ws.cell(row=row, column=1, value="TOTAL").font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=4, value=totals["vested"]).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=4).number_format = "#,##0"
    ws.cell(row=row, column=5, value=totals["held"]).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=5).number_format = "#,##0"
    ws.cell(row=row, column=6, value=totals["unvested"]).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=6).number_format = "#,##0"
    ws.cell(row=row, column=7, value=round(totals["unvested_value"], 2)).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=7).number_format = "\\$#,##0"
    ws.cell(row=row, column=8, value=round(totals["value"], 2)).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=8).number_format = "\\$#,##0"
    ws.cell(row=row, column=9, value=round(totals["tax"], 2)).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=9).number_format = "\\$#,##0"
    ws.cell(row=row, column=10, value=round(totals["loan"], 2)).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=10).number_format = "\\$#,##0"
    row += 2

    # --- SECTION 2: Active Loans ---
    ws.cell(row=row, column=1, value="ACTIVE LOANS").font = _SECTION_FONT
    for col in range(1, 7):
        ws.cell(row=row, column=col).fill = _SECTION_FILL
    row += 1

    loan_headers = ["Grant", "Loan Type", "Start Year", "Due Date", "Balance", "Interest Rate"]
    _report_header(ws, row, loan_headers)
    row += 1

    total_balance = 0.0
    active_loans = [ln for ln in loans_db
                    if loan_is_drawn(ln, as_of_date)
                    and ln.id not in settled_ids
                    and ln.id not in refinanced_ids]
    for ln in active_loans:
        balance = max(0, ln.amount - early_paid.get(ln.id, 0))
        if balance <= 0:
            continue
        _report_cell(ws, row, 1, f"{ln.grant_year} {ln.grant_type}")
        _report_cell(ws, row, 2, ln.loan_type)
        _report_cell(ws, row, 3, ln.loan_year)
        _report_cell(ws, row, 4, ln.due_date, "mm/dd/yyyy")
        _report_cell(ws, row, 5, round(balance, 2), "\\$#,##0.00")
        _report_cell(ws, row, 6, ln.interest_rate, "0.00%")
        total_balance += balance
        row += 1

    # Loans total
    for col in range(1, 7):
        ws.cell(row=row, column=col).border = Border(top=Side(style="thin", color="FF4472C4"))
    ws.cell(row=row, column=1, value="TOTAL").font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=5, value=round(total_balance, 2)).font = Font(name="Arial", size=10, bold=True)
    ws.cell(row=row, column=5).number_format = "\\$#,##0.00"
    row += 2

    # --- SECTION 3: Summary ---
    ws.cell(row=row, column=1, value="SUMMARY").font = _SECTION_FONT
    for col in range(1, 4):
        ws.cell(row=row, column=col).fill = _SECTION_FILL
    row += 1

    # Compute summary from timeline
    cum_income = 0.0
    cum_cap_gains = 0.0
    for ev in timeline:
        ev_date = ev["date"]
        if isinstance(ev_date, datetime):
            ev_date = ev_date.date()
        if ev_date > as_of_date:
            break
        cum_income = ev.get("cum_income", cum_income)
        cum_cap_gains = ev.get("cum_cap_gains", cum_cap_gains)

    summary_items = [
        ("Share Price (estimated)" if price_is_estimate else "Share Price", current_price, "\\$#,##0.00"),
        ("Total Vested Shares", totals["vested"], "#,##0"),
        ("Total Shares Held", totals["held"], "#,##0"),
        ("Total Unvested Shares", totals["unvested"], "#,##0"),
        ("Total Unvested Value (Cost Basis)", round(totals["unvested_value"], 2), "\\$#,##0"),
        ("Total Vested Value" + (" (estimated)" if price_is_estimate else ""), round(totals["value"], 2), "\\$#,##0"),
        ("Cumulative W-2 Income", round(cum_income, 2), "\\$#,##0"),
        ("Cumulative Capital Gains", round(cum_cap_gains, 2), "\\$#,##0"),
        ("Total Estimated Taxes Paid", round(totals["tax"], 2), "\\$#,##0"),
        ("Total Outstanding Loans", round(total_balance, 2), "\\$#,##0"),
    ]
    for label, val, fmt in summary_items:
        ws.cell(row=row, column=1, value=label).font = _BODY_FONT
        c = ws.cell(row=row, column=2, value=val)
        c.font = Font(name="Arial", size=10, bold=True)
        c.number_format = fmt
        row += 1

    # --- Column widths ---
    col_widths = [22, 16, 16, 16, 16, 16, 22, 16, 18, 18]
    for i, w in enumerate(col_widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = w

    # Freeze title rows
    ws.freeze_panes = "A6"

    buf = io.BytesIO()
    wb.save(buf)
    content = buf.getvalue()

    from urllib.parse import quote
    filename = f"Holdings_Report_{as_of_date.isoformat()}.xlsx"
    encoded = quote(filename, safe="")
    return StreamingResponse(
        io.BytesIO(content),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"; filename*=UTF-8\'\'{encoded}'},
    )
