#!/usr/bin/env python3
"""Print the retirement simulator's monthly return tuples from Shiller's ie_data.xls."""

import argparse
from datetime import date
from math import isfinite

import xlrd


def observations(path: str, *, include_yield=False):
    sheet = xlrd.open_workbook(path).sheet_by_name("Data")
    previous_month = date(1927, 11, 1)
    previous = None
    first_incomplete = None

    for row in range(sheet.nrows):
        raw_date, price, dividends, _, cpi, _, yield_pct = sheet.row_values(row, end_colx=7)
        if not isinstance(raw_date, (int, float)) or raw_date < 1927.12:
            continue

        period = round(raw_date * 100)
        year, month = divmod(period, 100)
        current_month = date(year, month, 1)
        next_month = date(
            previous_month.year + (previous_month.month == 12),
            previous_month.month % 12 + 1,
            1,
        )
        if current_month != next_month:
            raise ValueError(f"Missing or duplicate month in workbook: expected {next_month}")
        previous_month = current_month

        values = (price, dividends, cpi, yield_pct)
        if not all(isinstance(value, (int, float)) and isfinite(value) for value in values):
            first_incomplete = first_incomplete or current_month
            continue
        if first_incomplete is not None:
            raise ValueError(f"Complete observation after incomplete month {first_incomplete}")
        if price <= 0 or cpi <= 0:
            raise ValueError(f"Invalid price or CPI in {current_month}")

        if previous is not None:
            previous_price, previous_cpi, previous_yield = previous
            stock_return = (price + dividends / 12) / previous_price - 1
            bond_return = previous_yield / 1200 + 8 * (previous_yield - yield_pct) / 100
            inflation = cpi / previous_cpi - 1
            values = (period, stock_return, bond_return, inflation)
            yield (*values, yield_pct) if include_yield else values
        previous = price, cpi, yield_pct


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", help="Path to the published Shiller ie_data.xls workbook")
    args = parser.parse_args()
    rows = list(observations(args.workbook, include_yield=True))
    if not rows or rows[0][0] != 192801:
        raise ValueError("Workbook lacks the January 1928 starting observation")

    print(f"  // LAST_HISTORICAL_YIELD = {rows[-1][-1]} (update the anchor after replacing the table)")
    for period, *values, _ in rows:
        if period % 100 == 1:
            print(f"  // {period // 100}")
        decimals = ", ".join(str(round(value, 6) or 0.0) for value in values)
        print(f"  [{period}, {decimals}],")


if __name__ == "__main__":
    main()
