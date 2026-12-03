"""Disposable staging data for testing MCP app visibility and click approval."""
import hashlib
import hmac
import json
import secrets
import time
from pathlib import Path

from sqlalchemy import text, update

from scaffold.auth import get_admin_emails
from scaffold.models import SystemSettings
from scaffold.oauth.scopes import ADMIN_WRITE
from scaffold.oauth.settings import mcp_enabled
from scaffold.synthetic_accounts import is_staging

from .tools import Tool, ToolContext, granted_tool_scope, object_schema, register

RESOURCE_URI = "ui://epic-stocks/admin-approval-probe-v1.html"
_PRIVATE_META = "epic-stocks/admin-approval-probe"
_RUN_ID = {"type": "string", "minLength": 24, "maxLength": 24}
_UI = {"ui": {"resourceUri": RESOURCE_URI, "visibility": ["model", "app"]}}
_CODE_LIFETIME = 600


def resource_available(connector) -> bool:
    return (is_staging() and mcp_enabled() and granted_tool_scope(ADMIN_WRITE, connector.scopes)
            and not connector.user.is_synthetic and connector.user.email.lower() in get_admin_emails())


def resource_descriptor() -> dict:
    return {"uri": RESOURCE_URI, "name": "admin-approval-probe", "title": "Staging approval test",
            "mimeType": "text/html;profile=mcp-app"}


def resource_contents() -> dict:
    return {
        **resource_descriptor(),
        "text": Path(__file__).with_name("admin_approval_probe.html").read_text(encoding="utf-8"),
        "_meta": {"ui": {"domain": "https://staging.epic-stocks.com",
                         "csp": {"connectDomains": [], "resourceDomains": []}}},
    }


def _key(ctx: ToolContext) -> str:
    return f"staging_admin_approval_probe:{ctx.user.id}"


def _digest(proof: str) -> str:
    return hashlib.sha256(proof.encode("ascii")).hexdigest()


def _start(ctx: ToolContext, args: dict) -> dict:
    if args:
        raise ValueError("This tool has no arguments")
    run_id = secrets.token_hex(12)
    public_marker = secrets.token_hex(12)
    proof = secrets.token_hex(32)
    state = {"run_id": run_id, "grant_id": ctx.connector.grant.id,
             "proof_hash": _digest(proof), "expires_at": time.time() + _CODE_LIFETIME, "approved": False}
    ctx.db.execute(text("""
        INSERT INTO system_settings (key, value) VALUES (:key, :value)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value
    """), {"key": _key(ctx), "value": json.dumps(state)})
    ctx.db.commit()
    ctx.result_meta[_PRIVATE_META] = {"run_id": run_id, "approval_proof": proof,
                                     "private_marker": secrets.token_hex(12)}
    return {"environment": "staging", "run_id": run_id, "public_marker": public_marker,
            "status": "pending", "expires_in_seconds": _CODE_LIFETIME}


def _load(ctx: ToolContext, run_id) -> tuple[SystemSettings, dict]:
    if not isinstance(run_id, str) or len(run_id) != 24:
        raise ValueError("Use the run ID from the staging probe")
    row = ctx.db.get(SystemSettings, _key(ctx))
    state = json.loads(row.value) if row is not None else {}
    if state.get("run_id") != run_id or state.get("grant_id") != ctx.connector.grant.id:
        raise ValueError("No matching probe for this connection")
    return row, state


def _status(ctx: ToolContext, args: dict) -> dict:
    if set(args) != {"run_id"}:
        raise ValueError("Specify only the run ID")
    _, state = _load(ctx, args["run_id"])
    status = "approved" if state["approved"] else "expired" if state["expires_at"] <= time.time() else "pending"
    return {"environment": "staging", "run_id": state["run_id"], "status": status}


def _approve(ctx: ToolContext, args: dict) -> dict:
    proof = args.get("approval_proof")
    if (set(args) != {"run_id", "approval_proof"} or not isinstance(proof, str)
            or len(proof) != 64 or any(ch not in "0123456789abcdef" for ch in proof)):
        raise ValueError("The approval card proof is required")
    row, state = _load(ctx, args["run_id"])
    if state["approved"] or state["expires_at"] <= time.time():
        raise ValueError("This probe has already been approved or has expired")
    if not hmac.compare_digest(state["proof_hash"], _digest(proof)):
        raise ValueError("The approval card proof is invalid")
    approved = {**state, "approved": True}
    del approved["proof_hash"]
    changed = ctx.db.execute(update(SystemSettings).where(
        SystemSettings.key == row.key, SystemSettings.value == row.value,
    ).values(value=json.dumps(approved)))
    if changed.rowcount != 1:
        raise ValueError("This probe has changed. Check the probe status.")
    ctx.db.commit()
    return {"environment": "staging", "run_id": state["run_id"], "status": "approved"}


register(Tool(
    name="admin_start_approval_probe", title="Open a staging approval test",
    description="Open a disposable test card and return its public marker. The card displays a separate synthetic "
                "marker for the administrator. Ask the administrator to click Approve test in the card. "
                "This test has no effect on email or admin settings.",
    input_schema=object_schema({}), output_schema={
        "type": "object",
        "properties": {"environment": {"type": "string"}, "run_id": _RUN_ID, "public_marker": {"type": "string"},
                       "status": {"type": "string"}, "expires_in_seconds": {"type": "integer"}},
        "required": ["environment", "run_id", "public_marker", "status", "expires_in_seconds"],
    }, scope=ADMIN_WRITE, handler=_start, metadata=_UI,
    read_only=False, idempotent=False, staging_only=True,
))
register(Tool(
    name="admin_approval_probe_status", title="Check a staging approval test",
    description="Report pending, approved or expired for the current test by run ID. This returns no private marker.",
    input_schema=object_schema({"run_id": _RUN_ID}, ["run_id"]), scope=ADMIN_WRITE,
    handler=_status, staging_only=True,
))
register(Tool(
    name="admin_approve_approval_probe", title="Approve a disposable staging test",
    description="Use only from the staging approval card after the administrator clicks Approve test.",
    input_schema=object_schema({"run_id": _RUN_ID, "approval_proof": {"type": "string"}}, ["run_id", "approval_proof"]),
    scope=ADMIN_WRITE, handler=_approve, metadata={"ui": {"visibility": ["app"]}},
    read_only=False, idempotent=False, staging_only=True,
))
