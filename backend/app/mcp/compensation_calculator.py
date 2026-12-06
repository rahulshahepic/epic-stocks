"""Account-scoped MCP access to the website's compensation calculator."""

import json
import subprocess
from datetime import date
from pathlib import Path

from app.routers import grants, loans, prices, sales
from scaffold.models import TaxSettings
from schemas import GrantOut, LoanOut, LoanPaymentOut, PriceOut, SaleOut
from scaffold.oauth.scopes import COMP_READ, EQUITY_READ

from .accounts import ACCOUNT_PROPERTY, resolve_account
from .tools import Tool, ToolContext, object_schema, register
from .ui_tools import MIME_TYPE, resource_contents

RESOURCE_URI = "ui://epic-stocks/compensation-v1.html"
SCOPES = (COMP_READ, EQUITY_READ)
RUNNER = Path(__file__).resolve().parents[1] / "compensation.mjs"


def resource_descriptor():
    return {
        "uri": RESOURCE_URI,
        "name": "epic-stocks-compensation",
        "title": "Epic Stocks compensation calculator",
        "mimeType": MIME_TYPE,
    }


def compensation_resource_contents():
    return {
        **resource_descriptor(),
        "text": Path(__file__).with_name("compensation.html").read_text(encoding="utf-8"),
        "_meta": {
            **resource_contents()["_meta"],
            "openai/widgetDescription": (
                "Annual stock, cash and pretax-equivalent compensation. "
                "Change the year, exit date, interest deduction and annual offer for an unsaved comparison."
            ),
        },
    }


_INPUT = object_schema({
    "account": ACCOUNT_PROPERTY,
    "year": {"type": "integer", "minimum": 1900, "maximum": 9999,
             "description": "Year to highlight. Defaults to the current year if available, otherwise the latest year."},
    "exit_date": {"type": ["string", "null"], "format": "date",
                  "description": "Hypothetical exit (YYYY-MM-DD). Omit for saved retirement date or pass null for no exit."},
    "deduct_interest": {"type": "boolean", "description": "Override the saved investment interest deduction setting."},
    "offer_annual_pretax": {"type": "number", "minimum": 0, "maximum": 1e9,
                            "description": "Optional annual pretax offer in dollars, including annualized bonus and equity."},
})
_OUTPUT = object_schema({
    "year": {"type": ["integer", "null"]},
    "years": {"type": "array", "items": {"type": "integer"}},
    "rows": {"type": "array", "items": {"type": "object"}},
    "assumptions": {"type": "object"},
    "offer_difference": {"type": ["number", "null"], "description": "Offer minus selected year's total pretax-equivalent compensation, in dollars."},
    "saved": {"type": "boolean", "const": False},
    "account_context": {"type": "object"},
}, ["year", "years", "rows", "assumptions", "offer_difference", "saved"])


def _snapshot(ctx: ToolContext, args: dict):
    if args.keys() - _INPUT["properties"].keys():
        raise ValueError("Unknown compensation calculator argument")
    year = args.get("year")
    if "year" in args and (type(year) is not int or not 1900 <= year <= 9999):
        raise ValueError("year must be an integer from 1900 through 9999")
    offer = args.get("offer_annual_pretax")
    if "offer_annual_pretax" in args and (type(offer) not in (int, float) or not 0 <= offer <= 1e9):
        raise ValueError("offer_annual_pretax must be between 0 and 1 billion dollars")
    if "deduct_interest" in args and type(args["deduct_interest"]) is not bool:
        raise ValueError("deduct_interest must be true or false")
    owner = resolve_account(ctx.user, args.get("account"), ctx.db)
    exit_date = args.get("exit_date", (owner.retirement_params or {}).get("retirementDate") or None)
    if exit_date is not None:
        try:
            if date.fromisoformat(exit_date).isoformat() != exit_date:
                raise ValueError
        except (TypeError, ValueError):
            raise ValueError("exit_date must be YYYY-MM-DD or null") from None

    settings = ctx.db.query(TaxSettings).filter_by(user_id=owner.id).first()
    rates = {key: getattr(settings, key) if settings else default
             for key, default in sales.WI_DEFAULTS.items()}
    ordinary = rates["federal_income_rate"] + rates["state_income_rate"]
    gains = rates["federal_lt_cg_rate"] + rates["state_lt_cg_rate"] + rates["niit_rate"]
    deduct = args.get("deduct_interest", bool(settings and settings.deduct_investment_interest))

    def encode(schema, rows):
        return [schema.model_validate(row).model_dump(mode="json") for row in rows]

    data = {
        "grants": encode(GrantOut, grants.list_grants(owner, ctx.db)),
        "loans": encode(LoanOut, loans.list_loans(owner, ctx.db)),
        "payments": encode(LoanPaymentOut, loans.list_loan_payments(None, owner, ctx.db)),
        "prices": encode(PriceOut, prices.list_prices(owner, ctx.db)),
        "sales": encode(SaleOut, sales.list_sales(owner, ctx.db)),
    }
    today = date.today()
    payload = [data, ordinary, gains, deduct, exit_date, owner.comp_entries or [], today.isoformat()]
    try:
        completed = subprocess.run(
            ["node", str(RUNNER)], input=json.dumps(payload, allow_nan=False),
            capture_output=True, text=True, check=True, timeout=10,
        )
        rows = json.loads(completed.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise ValueError("The compensation calculator is temporarily unavailable.") from None

    for row in rows:
        del row["yearBonuses"]
    years = [row["year"] for row in rows]
    if year is None and years:
        year = today.year if today.year in years else years[-1]
    selected = next((row for row in rows if row["year"] == year), None)
    pretax = selected["totalTaxEquiv"] if selected else None
    difference = offer - pretax if offer is not None and pretax is not None else None
    return {
        "year": year,
        "years": years,
        "rows": rows,
        "assumptions": {
            "exit_date": exit_date, "deduct_interest": deduct,
            "ordinary_rate": ordinary, "capital_gains_rate": gains,
            "offer_annual_pretax": offer,
        },
        "offer_difference": difference,
        "saved": False,
    }


for name, title, description, metadata in (
    ("calculate_compensation", "Calculate compensation",
     "Calculate annual Epic stock compensation, cash pay, pretax-equivalent total pay and the difference versus an optional offer. What-if assumptions are not saved.",
     None),
    ("show_compensation", "Show compensation calculator",
     "Open the interactive compensation calculator for annual pay, stock compensation and offer comparison. What-if assumptions are not saved.",
     {"ui": {"resourceUri": RESOURCE_URI, "visibility": ["model", "app"]},
      "openai/toolInvocation/invoking": "Calculating compensation…",
      "openai/toolInvocation/invoked": "Compensation ready"}),
    ("refresh_compensation", "Recalculate compensation",
     "Recalculate the open compensation calculator with unsaved what-if assumptions.",
     {"ui": {"visibility": ["app"]}}),
):
    register(Tool(
        name=name, title=title, description=description, input_schema=_INPUT,
        output_schema=_OUTPUT, scope=COMP_READ, additional_scopes=(EQUITY_READ,),
        handler=_snapshot, blocking_io=True, financial_output=True, metadata=metadata,
    ))
