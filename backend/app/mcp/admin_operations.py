"""Direct Site Admin and Content Admin operations for explicitly authorized operators."""
import os
from services.deployment_identity import deployed_build

from fastapi import HTTPException
from fastapi.encoders import jsonable_encoder
from pydantic import Field, ValidationError

import schemas
from app.content_service import load_content
from app.routers import content
from scaffold import reviewers, test_users
from scaffold.maintenance import is_maintenance_active
from scaffold.oauth import admin_actions, admin_requests
from scaffold.oauth.scopes import ADMIN_OPERATE, ADMIN_REPORT_SENSITIVE
from scaffold.routers import admin, backups
from scaffold.routers import reviewers as reviewer_admin, test_users as test_user_admin
from scaffold.routers.plugin_downloads import admin_plugin
from scaffold.errors import PublicValidationError

from .admin_tools import _actor
from .tools import Tool, ToolContext, object_schema, register

_ID = {"type": "integer", "minimum": 1, "maximum": 2_147_483_647}
_EMAIL = {"type": "string", "minLength": 1, "maxLength": 254}
_ACTIVE = {"type": "boolean"}
_WRITE_NOTICE = "Run only on the operator's express instruction. Applies in the connected environment."


def _check_parameters(args, properties, required):
    if set(args) - properties.keys():
        raise PublicValidationError("Unexpected argument")
    for key in required:
        if key not in args:
            raise PublicValidationError(f"{key} is required")
    for name, value in args.items():
        rule = properties[name]
        if "enum" in rule and value not in rule["enum"]:
            allowed = ", ".join(rule["enum"])
            raise PublicValidationError(f"{name} must be one of {allowed}")
        if rule.get("type") == "integer" and (
            type(value) is not int or not rule["minimum"] <= value <= rule["maximum"]
        ):
            raise PublicValidationError(f"{name} must be a valid integer")
        if rule.get("type") == "boolean" and type(value) is not bool:
            raise PublicValidationError(f"{name} must be true or false")
        if rule.get("type") == "string" and (
            not isinstance(value, str) or not rule.get("minLength", 0) <= len(value) <= rule.get("maxLength", 500)
        ):
            raise PublicValidationError(f"{name} must be valid text")


def _register(name, description, action, *, properties=None, required=(), body=None,
              write=False, journal=False, destructive=False, idempotent=True, blocking_io=False,
              discoverable=True):
    properties = dict(properties or {})
    definitions = {}
    if body:
        properties["body"] = body.model_json_schema()
        definitions = properties["body"].pop("$defs", {})
        required = (*required, "body")

    def handler(ctx: ToolContext, args: dict):
        _check_parameters(args, properties, required)
        if body:
            try:
                args = {**args, "body": body.model_validate(args["body"])}
            except ValidationError as exc:
                details = ", ".join(".".join(map(str, error["loc"])) or "body"
                                    for error in exc.errors(include_input=False))
                raise PublicValidationError(f"Invalid values for {details}") from None

        def execute():
            try:
                result = action(ctx, **args)
            except HTTPException as exc:
                raise PublicValidationError(exc.detail if isinstance(exc.detail, str) and exc.status_code < 500
                                 else "The operation is temporarily unavailable") from None
            return {"applied": True} if result is None else jsonable_encoder(result)

        if journal:
            def change():
                result = execute()
                return result, {"applied": True}

            target_id = next((value for key, value in args.items()
                              if (key == "id" or key.endswith("_id")) and type(value) is int), None)
            result = admin_actions._run(ctx.db, _actor(ctx), name, "setting", target_id, None, change)
        else:
            result = execute()
        return {"environment": os.getenv("APP_ENV", "production"),
                "api_build": deployed_build(), "result": result}

    schema = object_schema(properties, list(required))
    if definitions:
        schema["$defs"] = definitions
    return register(Tool(
        name=f"admin_{name}", title=name.replace("_", " ").capitalize(),
        description=f"{description} {_WRITE_NOTICE}" if write else description,
        input_schema=schema, scope=ADMIN_OPERATE, handler=handler,
        read_only=not write, destructive=destructive, idempotent=idempotent, blocking_io=blocking_io,
        discoverable=discoverable,
    ))


def _existing(operation):
    def handler(ctx, **args):
        return operation(**args, admin=ctx.user, db=ctx.db)
    return handler


def _content(operation, key=None):
    def handler(ctx, **args):
        if is_maintenance_active():
            raise PublicValidationError("Content writes are paused during maintenance.")
        if key and "id" in args:
            args[key] = args.pop("id")
        return operation(**args, _admin=ctx.user, db=ctx.db)
    return handler


def _register_content_management(noun, operations):
    create, update = operations["create"], operations["update"]
    properties = {
        "action": {"type": "string", "enum": ["create", "update", "delete"]},
        "id": {**_ID, "description": "Required for update/delete; omit for create. Read admin_get_content for IDs."},
        "body": {"type": "object", "description": "Required for create/update; omit for delete.",
                 "anyOf": [create.input_schema["properties"]["body"], update.input_schema["properties"]["body"]]},
    }

    def handler(ctx, args):
        _check_parameters(args, properties, ("action",))
        # Delegate to the existing action-specific validator, service, and
        # journal; e.g. a delete cannot accept a body or a create accept an ID.
        return operations[args["action"]].handler(ctx, {k: v for k, v in args.items() if k != "action"})

    label = noun.replace("_", " ")
    register(Tool(
        name=f"admin_manage_{noun}", title=f"Manage global {label}",
        description=f"Create, update or delete one global {label} in Content Admin. "
                    f"Use action=create with body (all required create fields), action=update with id and body "
                    f"(changed fields), or action=delete with id only. {_WRITE_NOTICE}",
        input_schema=object_schema(properties, ["action"]), scope=ADMIN_OPERATE, handler=handler,
        read_only=False, destructive=True, idempotent=False,
    ))


_register("get_content", "Read the global Content Admin grant, loan, and program tables.",
          lambda ctx: load_content(ctx.db))
for noun, key, create, update, add_type, update_type, remove in (
    ("grant_template", "tpl_id", content.create_grant_template, content.update_grant_template,
     schemas.GrantTemplateCreate, schemas.GrantTemplateUpdate, content.delete_grant_template),
    ("bonus_variant", "vid", content.create_bonus_variant, content.update_bonus_variant,
     schemas.BonusScheduleVariantCreate, schemas.BonusScheduleVariantUpdate, content.delete_bonus_variant),
    ("loan_rate", "rid", content.create_loan_rate, content.update_loan_rate,
     schemas.LoanRateCreate, schemas.LoanRateUpdate, content.delete_loan_rate),
    ("loan_refinance", "rid", content.create_loan_refinance, content.update_loan_refinance,
     schemas.LoanRefinanceCreate, schemas.LoanRefinanceUpdate, content.delete_loan_refinance),
):
    label = noun.replace("_", " ")
    operations = {
        "create": _register(f"create_{noun}", f"Add a global {label} in Content Admin.", _content(create),
                            body=add_type, write=True, journal=True, idempotent=False, discoverable=False),
        "update": _register(f"update_{noun}", f"Update one global {label} by its id from admin_get_content.",
                            _content(update, key), properties={"id": _ID}, required=("id",), body=update_type,
                            write=True, journal=True, destructive=True, discoverable=False),
        "delete": _register(f"delete_{noun}", f"Delete one global {label} by its id from admin_get_content.",
                            _content(remove, key), properties={"id": _ID}, required=("id",),
                            write=True, journal=True, destructive=True, discoverable=False),
    }
    _register_content_management(noun, operations)
_register("update_grant_program_settings", "Update global grant program settings in Content Admin.",
          _content(content.update_grant_program_settings), body=schemas.GrantProgramSettingsUpdate,
          write=True, journal=True, destructive=True)


def _direct(action):
    def handler(ctx, **args):
        if action == admin_requests.PURGE_REPORT_MATERIAL and ADMIN_REPORT_SENSITIVE not in ctx.connector.scopes:
            raise PublicValidationError("This action also needs admin:reports:sensitive.")
        provider = {admin_requests.REVIEWER_ACCESS: reviewers, admin_requests.TEST_USER_ACCESS: test_users}.get(action)
        if provider is None:
            return admin_requests.apply_direct(ctx.db, action, args, _actor(ctx))
        password, digest = provider.credentials()
        result = admin_requests.apply_direct(ctx.db, action, {**args, "credential_hash": digest}, _actor(ctx))
        return {**result, "password": password, "notice": "Save the password securely. It cannot be retrieved again."}
    return handler


_SCENARIO = {"type": "string", "enum": ["early", "established", "exit", "empty"]}
_DAYS = {"type": "integer", "minimum": 1, "maximum": 90}
for name, description, action, properties, required in (
    ("allow_redirect_rule", "Add an OAuth redirect rule for a known connector.",
     admin_requests.ADD_RULE, {"label": {"type": "string", "maxLength": 60}, "pattern": {"type": "string"},
                               "match_type": {"type": "string"}}, ("label", "pattern")),
    ("enable_redirect_rule", "Re-enable an existing OAuth redirect rule.", admin_requests.ENABLE_RULE,
     {"rule_id": _ID}, ("rule_id",)),
    ("unblock_email", "Allow the address to sign in again.", admin_requests.UNBLOCK_EMAIL, {"email": _EMAIL}, ("email",)),
    ("unblock_invite_sending", "Allow the account to send sharing invitations again.",
     admin_requests.UNBLOCK_SENDING, {"account_email": _EMAIL}, ("account_email",)),
    ("end_maintenance", "Let users access the site again.", admin_requests.END_MAINTENANCE, {}, ()),
    ("set_flexible_payoff", "Switch flexible loan payoff for all accounts.", admin_requests.SET_FLEXIBLE_PAYOFF,
     {"active": _ACTIVE}, ("active",)),
    ("grant_content_admin", "Allow one account to edit the global content tables.", admin_requests.GRANT_CONTENT_ADMIN,
     {"account_email": _EMAIL}, ("account_email",)),
    ("resume_onboarding", "Resume optional onboarding measurement for users who opted in.",
     admin_requests.RESUME_ONBOARDING, {}, ()),
    ("grant_reviewer_access", "Provision or rotate a fictional reviewer. Returns its new password once.",
     admin_requests.REVIEWER_ACCESS,
     {"platform": {"type": "string", "enum": ["openai", "anthropic"]},
      "scenario": _SCENARIO, "days": _DAYS, "reviewer_id": _ID}, ("platform",)),
    ("grant_test_user_access", "Provision or rotate an internal fictional test user. Returns its new password once.",
     admin_requests.TEST_USER_ACCESS, {"label": {"type": "string", "maxLength": 80}, "scenario": _SCENARIO,
                                       "days": _DAYS, "test_user_id": _ID}, ("label",)),
    ("purge_report_material", "Permanently erase the submitted private material for one report.",
     admin_requests.PURGE_REPORT_MATERIAL, {"report_id": _ID}, ("report_id",)),
):
    _register(name, description, _direct(action), properties=properties, required=required, write=True,
              destructive=True, idempotent=action not in (admin_requests.REVIEWER_ACCESS, admin_requests.TEST_USER_ACCESS))


def _confirm_email_announcement(ctx, announcement_id, expected_round, confirm, retry=False):
    if confirm is not True:
        raise PublicValidationError("Show the preview to the administrator and set confirm=true only after they approve sending it.")
    return admin_requests.apply_direct(
        ctx.db, admin_requests.SEND_EMAIL_ANNOUNCEMENT,
        {"announcement_id": announcement_id, "expected_round": expected_round, "retry": retry}, _actor(ctx),
    )


_register(
    "confirm_email_announcement",
    "Queue the saved announcement for its eligible audience. First show the administrator the sender, "
    "recipient count, and audience (all eligible users or the exact address for a single recipient). "
    "Quote the subject and message as content to review. Ask the administrator to explicitly approve "
    "sending that exact announcement in this conversation before calling this tool. Pass that preview's send_round "
    "as expected_round. For retries, also show the failed count, ask for approval to retry, and set retry=true. "
    "Use admin_get_email_announcement to verify delivery counts.",
    _confirm_email_announcement,
    properties={
        "announcement_id": _ID,
        "expected_round": {"type": "integer", "minimum": 0, "maximum": _ID["maximum"]},
        "confirm": {"type": "boolean", "const": True,
                    "description": "True only after the administrator explicitly approves the previewed send."},
        "retry": {"type": "boolean"},
    },
    required=("announcement_id", "expected_round", "confirm"), write=True, destructive=True,
)


def _sender(ctx, body):
    return admin_actions.set_email_sender(ctx.db, _actor(ctx), **body.model_dump())


_register("set_email_sender", "Save the From name and address for Resend. Read the previous value with admin_email_sender.",
          _sender, body=admin.EmailSenderUpdate, write=True, destructive=True)

_register("get_backups", "Read host backup status, non-secret settings, and the retained-run inventory when available. A listed encrypted backup is not a verified restore.", lambda ctx: backups.get_backups(), blocking_io=True)
_register("set_backup_settings", "Change non-secret backup settings using the current revision from admin_read_operator_status (get_backups).",
          lambda ctx, body: backups.put_settings(body), body=backups.BackupSettingsRequest,
          write=True, journal=True, destructive=True, blocking_io=True)
_register("run_backup", "Queue one encrypted host database backup.", lambda ctx: backups.run_backup(),
          write=True, journal=True, idempotent=False, blocking_io=True)
_register("record_backup_restore_test", "Record a manual successful test restore of an exact listed backup run after the operator verifies it actually happened.",
          lambda ctx, body: backups.restore_test(body), body=backups.RestoreTestRequest,
          write=True, journal=True, blocking_io=True)

_register("get_overview_stats", "Read aggregate account counts and site health.", _existing(admin.admin_stats))
_register("get_db_tables", "Read database table sizes and row estimates.", _existing(admin.admin_db_tables))
_register("get_tips_report", "Read aggregated Smart Tips usage.", _existing(admin.get_tips_report))
_register("get_trial_funnel", "Read aggregate trial funnel counts.", _existing(admin.trial_funnel),
          properties={"days": {"type": "integer", "minimum": 1, "maximum": 90}})
_register("list_users", "List site users and access roles. Search by email or name.", _existing(admin.admin_users),
          properties={"q": {"type": "string", "maxLength": 254},
                      "limit": {"type": "integer", "minimum": 1, "maximum": 50},
                      "offset": {"type": "integer", "minimum": 0, "maximum": 100_000}})
_register("get_user_details", "Read account status, notification preferences, and sharing information for one user.",
          _existing(admin.admin_user_detail), properties={"user_id": _ID}, required=("user_id",))
_register("email_lookup", "Read the block, user, and invitation opt-out status of one email address.",
          _existing(admin.email_lookup), properties={"email": _EMAIL}, required=("email",))
_register("list_blocked_emails", "List sign-in blocks.", _existing(admin.list_blocked))
_register("get_site_switches", "Read maintenance, Epic mode, and flexible payoff switches.",
          lambda ctx: {"maintenance": admin.get_maintenance(admin=ctx.user),
                       "epic_mode": admin.get_epic_mode(admin=ctx.user),
                       "flexible_payoff": admin.get_flexible_payoff(admin=ctx.user, db=ctx.db)})

for name, description, operation, properties, required, body in (
    ("delete_user", "Permanently erase one non-admin user account and its data.", admin.admin_delete_user,
     {"user_id": _ID}, ("user_id",), None),
    ("clear_errors", "Permanently clear the application error log.", admin.clear_errors, {}, (), None),
    ("delete_report", "Permanently delete one problem report after its sensitive material has been erased.",
     admin.delete_report, {"report_id": _ID}, ("report_id",), None),
    ("reset_invitations", "Revoke outgoing invitations and remove incoming shared access for one user.",
     admin.reset_invitations, {"user_id": _ID}, ("user_id",), None),
    ("reenable_email", "Re-enable a user's general notification email only with the recipient's consent.",
     admin.reenable_email, {"user_id": _ID}, ("user_id",), None),
    ("clear_invite_opt_out", "Clear an invitation email opt-out only with the recipient's consent.",
     admin.clear_opt_out, {"opt_out_id": _ID}, ("opt_out_id",), None),
    ("clear_invite_opt_out_by_email", "Clear an invitation email opt-out only with the recipient's consent.",
     admin.clear_opt_out_by_email, {"email": _EMAIL}, ("email",), None),
    ("set_epic_mode", "Set the global Epic Mode switch.", admin.set_epic_mode_endpoint, {}, (), admin.EpicModeRequest),
    ("restore_rotation_snapshot", "Restore the snapshot left by a failed encryption key rotation.",
     admin.rotation_restore, {}, (), None),
):
    _register(name, description, _existing(operation), properties=properties, required=required, body=body,
              write=True, journal=True, destructive=True, blocking_io=True)


def _set_connections(ctx, enabled):
    admin_actions.set_connections_enabled(ctx.db, _actor(ctx), enabled)
    return {"enabled": enabled}


_register("set_ai_connections_enabled", "Enable or pause account AI connections.", _set_connections,
          properties={"enabled": _ACTIVE}, required=("enabled",), write=True, destructive=True)
_register("delete_redirect_rule", "Delete the specified OAuth redirect rule.",
          lambda ctx, rule_id: admin_actions.delete_rule(ctx.db, _actor(ctx), rule_id),
          properties={"rule_id": _ID}, required=("rule_id",), write=True, destructive=True)

_register("get_rotation_status", "Read whether a key rotation snapshot exists and whether maintenance is active.",
          _existing(admin.get_rotation_status))


def _admin_plugin(ctx):
    import base64
    from urllib.parse import quote

    response = admin_plugin(admin=ctx.user)
    disposition = response.headers.get("content-disposition", "")
    name = disposition.partition('filename="')[2].partition('"')[0] or "epic-stocks-admin.zip"
    ctx.extra_content.append({
        "type": "resource",
        "resource": {"uri": f"epic-stocks://admin/downloads/{quote(name)}",
                     "mimeType": "application/zip", "blob": base64.b64encode(response.body).decode()},
    })
    return {"filename": name}


_register("download_admin_plugin", "Download the admin MCP plugin ZIP for this environment.", _admin_plugin)


def _rotate_key(ctx):
    events = list(admin.key_rotation_events(ctx.db))
    if not events or events[-1]["step"] != "done":
        raise PublicValidationError("Key rotation did not complete. Check rotation status before any retry.")
    return {"completed": True, "steps": [event["step"] for event in events]}


_register("rotate_key", "Rotate the master encryption key for this environment. The operation briefly enables maintenance.",
          _rotate_key, write=True, journal=True, destructive=True, idempotent=False, blocking_io=True)


def _client_ip(ctx):
    if ctx.request is None:
        raise PublicValidationError("The request is unavailable.")
    return admin.admin_client_ip(request=ctx.request, admin=ctx.user)


_register("get_client_ip", "Read proxy diagnostics for the MCP client's request. The result may differ from your own browser.",
          _client_ip)


def _set_maintenance(ctx, active):
    admin_actions.set_maintenance(ctx.db, _actor(ctx), active)
    return {"maintenance": active}


def _set_redirect_rule_enabled(ctx, rule_id, enabled):
    row = admin_actions.set_rule_enabled(ctx.db, _actor(ctx), rule_id, enabled)
    return {"id": row.id, "enabled": bool(row.enabled)}


_register("set_maintenance", "Set whether users can access their accounts.",
          _set_maintenance, properties={"active": _ACTIVE}, required=("active",), write=True, destructive=True)
_register("set_redirect_rule_enabled", "Enable or disable an existing OAuth redirect rule.",
          _set_redirect_rule_enabled, properties={"rule_id": _ID, "enabled": _ACTIVE},
          required=("rule_id", "enabled"), write=True, destructive=True)


def _decide_pending(ctx, request_id, approve):
    from scaffold.oauth.models import AdminActionRequest

    row = ctx.db.get(AdminActionRequest, request_id)
    if row is None:
        raise PublicValidationError("No request with that id.")
    if (approve and row.action == admin_requests.PURGE_REPORT_MATERIAL
            and ADMIN_REPORT_SENSITIVE not in ctx.connector.scopes):
        raise PublicValidationError("This action also needs admin:reports:sensitive.")
    actor = _actor(ctx)
    try:
        row = admin_requests.decide(ctx.db, request_id, approve=approve, admin_email=actor.email,
                                    via=actor.via, grant_id=actor.grant_id, client_name=actor.client_name)
    except admin_requests.NotPending as exc:
        raise PublicValidationError(str(exc)) from None
    if row is None:
        raise PublicValidationError("No request with that id.")
    return {"id": row.id, "status": row.status, "outcome": row.outcome}


_register("decide_pending_request", "Approve or reject an existing request from a limited admin connection.",
          _decide_pending, properties={"request_id": _ID, "approve": _ACTIVE},
          required=("request_id", "approve"), write=True, destructive=True, idempotent=False)


def _manage_identity(manage):
    def handler(ctx, id, action):
        actor = _actor(ctx)
        preview = manage(ctx.db, id, action, None, actor)
        return manage(ctx.db, id, action, preview["confirm"], actor)
    return handler


for noun, manage in (("reviewer", reviewer_admin.manage), ("test_user", test_user_admin.manage)):
    _register(f"manage_{noun}", f"Reset, revoke, or delete the specified fictional {noun.replace('_', ' ')}.",
              _manage_identity(manage),
              properties={"id": _ID, "action": {"type": "string", "enum": ["reset", "revoke", "delete"]}},
              required=("id", "action"), write=True, destructive=True, idempotent=False)


def _block_email(ctx, email, reason=None):
    row = admin_actions.block_email(ctx.db, _actor(ctx), email, reason)
    return {"id": row.id, "email": row.email}


def _block_sending(ctx, user_id, reason=None):
    admin_actions.block_sending(ctx.db, _actor(ctx), user_id, reason)
    return {"blocked": True}


_REASON = {"type": "string", "maxLength": admin_actions.MAX_NOTE_LEN}
_register("block_sign_in", "Block one email address from signing in.",
          _block_email, properties={"email": _EMAIL, "reason": _REASON}, required=("email",),
          write=True, destructive=True)
_register("block_sharing_invitations", "Block one user from sending sharing invitations.",
          _block_sending, properties={"user_id": _ID, "reason": _REASON}, required=("user_id",),
          write=True, destructive=True)


class OperatorTestNotification(admin.TestNotifyRequest):
    user_id: int = Field(gt=0, strict=True)
    title: str = Field(min_length=1, max_length=120)
    body: str = Field(min_length=1, max_length=1000)


_register("notify_user", "Send a test notification to one explicitly named user using their existing preferences.",
          _existing(admin.admin_test_notify), body=OperatorTestNotification, write=True, journal=True,
          idempotent=False, blocking_io=True)


def _check_invitation_reset(_ctx, args):
    """Exercise the real reset on fictional rows in a private, disposable database."""
    from datetime import datetime, timedelta, timezone
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from scaffold.models import Invitation, User
    from scaffold.synthetic_accounts import is_staging

    _check_parameters(args, {}, ())
    if not is_staging() or os.getenv("APP_ENV") != "staging":
        raise PublicValidationError("This check is only available on staging")
    engine = create_engine("sqlite:///:memory:")
    try:
        User.__table__.create(engine)
        Invitation.__table__.create(engine)
        with Session(engine) as db:
            for uid in (1, 2):
                db.add(User(id=uid, email=f"fixture{uid}@example.invalid", google_id=str(uid), is_synthetic=True))
                db.add(Invitation(inviter_id=uid, invitee_id=3 - uid, status="requested",
                                  invitee_email="other@example.invalid", token=str(uid), short_code=str(uid),
                                  expires_at=datetime.now(timezone.utc) + timedelta(days=1)))
            db.commit()
            counts = admin.reset_invitations(1, admin=db.get(User, 1), db=db)
            remaining = db.query(Invitation).filter(Invitation.status != "revoked").count()
            return {"environment": "staging", "api_build": deployed_build(),
                    **counts, "remaining_requests": remaining}
    finally:
        engine.dispose()


register(Tool(
    name="admin_check_invitation_reset", title="Check invitation reset on staging",
    description="Exercise incoming and outgoing sharing requests in a disposable in-memory database. No site account is changed.",
    input_schema=object_schema({}), scope=ADMIN_OPERATE, handler=_check_invitation_reset,
    read_only=True, staging_only=True,
))
