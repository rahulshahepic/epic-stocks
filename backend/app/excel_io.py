"""
Excel I/O adapter for reading/writing Vesting.xlsx files.
Translates between spreadsheet rows and the plain dicts that core.py expects.
"""
from datetime import datetime

import openpyxl

from services.vesting import core_grant, legacy_split
from openpyxl.styles import Font, PatternFill


# ============================================================
# READER
# ============================================================

def _flag(v):
    """A yes/no cell, or None when the cell holds something else — older
    workbooks keep a formula in this column, which is no answer at all."""
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)) and v in (0, 1):
        return bool(v)
    if isinstance(v, str) and v.strip().lower() in ("true", "yes", "y", "x", "1", "false", "no", "n", "0"):
        return v.strip().lower() in ("true", "yes", "y", "x", "1")
    return None


def read_grants_from_excel(ws):
    grants = []
    for i in range(2, 100):
        yr = ws.cell(row=i, column=1).value
        if yr is None:
            break
        v83b = ws.cell(row=i, column=9).value
        grants.append({
            'year': int(yr),
            'type': ws.cell(row=i, column=2).value,
            'shares': int(ws.cell(row=i, column=3).value),
            'price': float(ws.cell(row=i, column=4).value),
            'vest_start': ws.cell(row=i, column=5).value,
            'periods': int(ws.cell(row=i, column=6).value),
            'exercise_date': ws.cell(row=i, column=7).value,
            'dp_shares': int(ws.cell(row=i, column=8).value or 0),
            'election_83b': _flag(v83b),
        })
    return grants


def read_vesting_from_excel(ws):
    """Optional Vesting sheet: Year, Type, Date, Shares — one row per vesting date."""
    rows = []
    for i in range(2, 2000):
        yr = ws.cell(row=i, column=1).value
        if yr is None:
            break
        rows.append({'year': int(yr), 'type': ws.cell(row=i, column=2).value,
                     'date': ws.cell(row=i, column=3).value,
                     'shares': int(ws.cell(row=i, column=4).value)})
    return rows


def read_prices_from_excel(ws):
    prices = []
    for i in range(2, 30):
        d = ws.cell(row=i, column=1).value
        p = ws.cell(row=i, column=2).value
        if d is None:
            break
        row = {'date': d, 'price': float(p)}
        for col, key in ((3, 'is_estimate'), (4, 'expected_announcement_date'), (5, 'announced_date')):
            value = ws.cell(row=i, column=col).value
            if value is not None:
                row[key] = value
        prices.append(row)
    return prices


def read_loans_from_excel(ws):
    loans = []
    for i in range(2, 100):
        amt = ws.cell(row=i, column=6).value
        if amt is None:
            break
        ref = ws.cell(row=i, column=9).value
        loans.append({
            'loan_number': ws.cell(row=i, column=1).value,
            'grant_yr': ws.cell(row=i, column=2).value,
            'grant_type': ws.cell(row=i, column=3).value,
            'loan_type': ws.cell(row=i, column=4).value.strip(),
            'loan_year': ws.cell(row=i, column=5).value,
            'amount': float(amt),
            'interest_rate': float(ws.cell(row=i, column=7).value),
            'due': ws.cell(row=i, column=8).value,
            'refinances_loan_number': str(ref).strip() if ref is not None else None,
            'disbursed_on': ws.cell(row=i, column=10).value if str(ws.cell(row=1, column=10).value or '').lower() == 'disbursed on' else None,
        })
    return loans


def _transaction_rows(ws, columns):
    for i, row in enumerate(ws.iter_rows(min_row=2, max_col=columns, values_only=True), 2):
        if all(value is None for value in row):
            continue
        if i > 10_001:
            raise ValueError(f"{ws.title}: at most 10,000 rows are supported")
        yield i, row


def read_loan_payments_from_excel(ws):
    payments = []
    has_link = ws.cell(1, 5).value == "Loans Row"
    for i, row in _transaction_rows(ws, 5):
        loan_num, paid_on, amount, notes, link = row
        if loan_num is None and (not has_link or link is None):
            raise ValueError(f"LoanPayments row {i}: Loan # is required")
        payments.append({
            'row': i,
            'loan_row': link if has_link else None,
            'loan_number': str(loan_num).strip() if loan_num is not None else '',
            'date': paid_on,
            'amount': float(amount),
            'notes': str(notes or ''),
        })
    return payments


def read_sales_from_excel(ws):
    sales = []
    has_link = ws.cell(1, 6).value == "Loans Row"
    for i, row in _transaction_rows(ws, 6):
        sold_on, shares, price, notes, loan_num, link = row
        sales.append({
            'row': i,
            'loan_row': link if has_link else None,
            'date': sold_on,
            'shares': int(shares),
            'price': float(price),
            'notes': str(notes or ''),
            'loan_number': str(loan_num).strip() if loan_num is not None else None,
        })
    return sales


def read_all_from_excel(filepath):
    wb = openpyxl.load_workbook(filepath)
    grants = [core_grant(g) for g in read_grants_from_excel(wb['Schedule'])]
    for g in grants:
        # A workbook row without dates predates stored schedules.
        g['vesting'] = [(datetime.combine(d, datetime.min.time()), n)
                        for d, n in legacy_split(g['shares'], g['vest_start'].date(), g['periods'])]
    prices = read_prices_from_excel(wb['Prices'])
    loans = read_loans_from_excel(wb['Loans'])
    initial_price = prices[0]['price'] if prices else 0
    wb.close()
    return grants, prices, loans, initial_price


# ============================================================
# WRITER
# ============================================================

# Characters a spreadsheet treats as the start of a formula.
FORMULA_LEADS = ("=", "+", "-", "@", "\t", "\r")

_SCHED_ROW_OFFSET = 2
_PRICE_ROW_OFFSET = 2
_LOAN_ROW_OFFSET = 2


def write_events_to_excel(filepath, events, prices):
    """
    Write events to the Events sheet with Excel formulas
    referencing source sheets (Schedule, Loans, Prices).
    """
    wb = openpyxl.load_workbook(filepath)
    ws = wb['Events']

    for row in range(2, ws.max_row + 1):
        for col in range(1, 30):
            ws.cell(row=row, column=col).value = None
            ws.cell(row=row, column=col).fill = PatternFill()

    white = PatternFill('solid', fgColor='FFFFFFFF')
    alt = PatternFill('solid', fgColor='FFE8E7FC')
    font = Font(name='Arial', size=10)
    col_nf = {
        1: 'mm/dd/yyyy', 5: '#,##0', 6: '\\$#,##0.00', 7: '\\$#,##0.00',
        8: '#,##0', 9: '#,##0', 10: '\\$#,##0.00', 11: '\\$#,##0.00',
        12: '\\$#,##0.00', 13: '\\$#,##0.00', 14: '\\$#,##0.00',
        15: '\\$#,##0.00', 16: '\\$#,##0.00', 17: '\\$#,##0.00',
    }

    for idx, evt in enumerate(events):
        row = idx + 2
        fill = white if idx % 2 == 0 else alt
        src = evt.get('source') or {}
        src_type = src.get('type')

        def w(col, val, formula=False):
            c = ws.cell(row=row, column=col)
            # Everything is text unless the caller asks for a formula: a grant
            # type starting with "=" is user input, not something to evaluate.
            if not formula and isinstance(val, str) and val[:1] in FORMULA_LEADS:
                val = "'" + val
            c.value = val
            c.fill = fill
            c.font = font
            c.number_format = col_nf.get(col, 'General')

        def wf(col, val):
            """Write a server-authored formula."""
            w(col, val, formula=True)

        w(1, evt['date'])
        w(2, evt['grant_year'])
        w(3, evt['grant_type'])
        w(4, evt['event_type'])

        sr = src['index'] + _SCHED_ROW_OFFSET if src_type == 'grant' else None
        lr = src['index'] + _LOAN_ROW_OFFSET if src_type == 'loan' else None
        cr = src['index'] + _PRICE_ROW_OFFSET if src_type == 'price' else None
        pcr = src['prev_index'] + _PRICE_ROW_OFFSET if src_type == 'price' else None

        if evt['event_type'] == 'Exercise' and sr:
            wf(5, f'=Schedule!C{sr}')
            wf(6, f'=Schedule!D{sr}')
            wf(7, f'=IF(Schedule!D{sr}=0,0,Schedule!D{sr})')
            w(8, None)
        elif evt['event_type'] == 'Down payment exchange' and sr:
            w(5, None); w(6, None); w(7, None)
            wf(8, f'=Schedule!H{sr}')
        elif evt['event_type'] == 'Vesting' and sr:
            w(5, None)
            wf(6, f'=Schedule!D{sr}')
            w(7, None)
            w(8, evt['vested_shares'])
        elif evt['event_type'] == 'Loan Repayment' and lr:
            w(5, None); w(6, None); w(7, None)
            wf(8, f'=-ROUNDUP(Loans!F{lr}/K{row},0)')
        else:
            w(5, evt['granted_shares'])
            w(6, evt['grant_price'])
            w(7, evt['exercise_price'])
            w(8, evt['vested_shares'])

        wf(9, f'=SUM(H$1:H{row})')

        if evt['event_type'] == 'Share Price' and cr and pcr:
            wf(10, f'=Prices!B{cr}-Prices!B{pcr}')
        else:
            w(10, evt['price_increase'])

        first_price_row = _PRICE_ROW_OFFSET
        if row == 2:
            wf(11, f'=Prices!B{first_price_row}')
        else:
            wf(11, f'=K{row - 1}+J{row}')

        wf(12, f'=IF(AND(H{row}>0,F{row}=0),H{row}*K{row},0)')
        wf(13, f'=SUM(L$2:L{row})')
        wf(14, f'=IF(AND(H{row}>0,F{row}>0),(K{row}-F{row})*H{row},0)')
        wf(15, f'=J{row}*I{row}')
        wf(16, f'=SUM(N{row}:O{row})')
        wf(17, f'=SUM(P$2:P{row})')

    wb.save(filepath)
    return len(events)
