"""Admin-only recovery card. Never accept an unsealed identity or emit one."""
from pathlib import Path

from scaffold.auth import get_admin_emails
from scaffold.errors import PublicValidationError
from scaffold.oauth.scopes import ADMIN_OPERATE
from services import recovery_admin
from .tools import Tool, object_schema, register

URI = "ui://epic-stocks/admin-recovery-v1.html"
SEALED_REQUEST_SCHEMA = object_schema({
    "version": {"type": "integer", "const": 1},
    "environment": {"type": "string", "enum": ["staging", "production"]},
    "run_id": {"type": "string", "pattern": "^[0-9]{8}T[0-9]{6}Z$"},
    "destination_id": {"type": "string", "pattern": "^[0-9a-f]{64}$"},
    "challenge_id": {"type": "string", "pattern": "^[0-9a-f]{32}$"},
    "source": {"type": "string", "const": "fixture"},
    "mode": {"type": "string", "enum": ["test", "recover", "railway"]},
    "sealed_identity": {"type": "string", "maxLength": 344},
}, ["version", "environment", "run_id", "destination_id", "challenge_id", "sealed_identity"])


def allowed(connector):
    return (ADMIN_OPERATE in connector.scopes and not connector.user.is_synthetic
            and connector.user.email.lower() in get_admin_emails())


def descriptor():
    return {"uri": URI, "name": "epic-stocks-admin-recovery", "title": "Backup recovery",
            "mimeType": "text/html;profile=mcp-app"}


def contents():
    return {**descriptor(), "text": Path(__file__).with_name("recovery.html").read_text(encoding="utf-8"),
            "_meta": {"ui": {"prefersBorder": True, "csp": {"connectDomains": [], "resourceDomains": []}},
                      "openai/widgetDescription": "Authorized backup test restore. The private identity is sealed locally; never ask for it in chat."}}


def read(ctx, args):
    if args.keys() - {"railway"} or ("railway" in args and type(args["railway"]) is not bool):
        raise PublicValidationError("Unexpected argument")
    result = recovery_admin.status()
    staging = result["environment"] == "staging"
    worker = result.get("worker" if staging else "railway_worker") or {}
    inventory = result.get("inventory") or {}
    ready = (result.get("controls_available") and inventory.get("runs")
             and (worker.get("challenge") and worker.get("railway_available") if staging
                  else worker.get("destination_id") == inventory.get("destination_id")
                  and (worker.get("challenge") or worker.get("job"))))
    if args.get("railway") is True and not staging and not ready:
        raise PublicValidationError("The private Railway restore is unavailable")
    if args.get("railway") is True or ("railway" not in args and ready):
        result["railway_card"] = True
    return result


def status(_ctx, args):
    if args:
        raise PublicValidationError("Unexpected argument")
    return recovery_admin.status()


def submit(ctx, args):
    if args.keys() - SEALED_REQUEST_SCHEMA["properties"].keys():
        raise PublicValidationError("Unexpected argument")
    try:
        return recovery_admin.request_test(args)
    except (ValueError, FileExistsError, OSError):
        # Don't echo arbitrary input/exception details into an MCP response.
        raise PublicValidationError("The sealed request was refused or expired. Refresh the card.") from None


SCOPE = ADMIN_OPERATE
OUTPUT = {"type": "object"}
register(Tool(name="admin_show_recovery", title="Show backup recovery",
              description="Open the masked backup recovery card. It opens the Railway mode when its worker is ready. Set railway=false for the standard card. Enter the private decryption identity only in the recovery interface, never in chat.",
              scope=SCOPE, input_schema=object_schema({"railway": {"type": "boolean"}}),
              output_schema=OUTPUT, handler=read, blocking_io=True,
              metadata={"ui": {"resourceUri": URI, "visibility": ["model", "app"]},
                        "openai/toolInvocation/invoking": "Opening backup recovery…",
                        "openai/toolInvocation/invoked": "Recovery status ready"}))
register(Tool(name="admin_recovery_status", title="Refresh recovery status",
              description="Read the bounded host recovery result and exact retained-run inventory.",
              scope=SCOPE, input_schema=object_schema({}), output_schema=OUTPUT, handler=status,
              blocking_io=True,
              metadata={"ui": {"visibility": ["app"]}}))
register(Tool(name="admin_submit_sealed_recovery_test", title="Submit sealed recovery test",
              description="Card-only operation. Accepts only a single-use sealed identity envelope from the recovery interface; never supply a plaintext key.",
              scope=SCOPE, read_only=False, idempotent=False, blocking_io=True,
              metadata={"ui": {"visibility": ["app"]}},
              input_schema=SEALED_REQUEST_SCHEMA,
              output_schema=OUTPUT, handler=submit))
