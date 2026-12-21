"""Compact, scope-preserving Admin MCP catalog.

The original names stay callable for older clients and action-specific audit
records. Group selectors are a fixed allowlist, never arbitrary tool dispatch.
Only handlers with the same authorization and environment boundary can share
one advertised entry. No account tools or staging-only tools are grouped.
"""
from dataclasses import replace

from scaffold.oauth.scopes import ADMIN_OPERATE, ADMIN_READ, ADMIN_WRITE
from scaffold.errors import PublicValidationError

from .tools import REGISTRY, Tool, object_schema, register


# Each group comprises operations with the same permission and read/write class.
# Keep especially sensitive operations (approval, sending announcements, deleting
# accounts, encryption, and staging browser pairing) separately discoverable.
GROUPS = {
    # Diagnostics (admin:read)
    "admin_read_infrastructure": ("Read bounded system metrics, host and scheduler history, deployment runs or WAF summaries.",
        "system_metrics host_diagnostics scheduler_history deploy_runs edge_summary"),
    "admin_read_errors": ("Read redacted recent errors, one error's stack locations, or recent problem reports.",
        "recent_errors error_stack user_reports"),
    "admin_read_ai_connections": ("Read AI connection settings, aggregate usage, live connection metadata or an individual change request; never tokens.",
        "ai_connections ai_usage list_connections get_request"),
    "admin_read_adoption": ("Read aggregate product adoption or onboarding funnel metrics.",
        "product_usage onboarding_funnel"),
    "admin_read_email_announcements": ("Read the outgoing email sender, saved announcements and delivery results, or list drafts and sends.",
        "get_email_announcement list_email_announcements email_sender"),
    "admin_list_fictional_accounts": ("List directory reviewers or internal fictional test identities.",
        "list_reviewers list_test_users"),
    # Limited writes (admin:write)
    "admin_triage": ("Resolve or reopen errors and support reports, or dismiss refused redirects.",
        "resolve_errors set_report_status dismiss_refused_redirect"),
    "admin_connector_housekeeping": ("Prune expired connector records or recompute one account's cached timeline.",
        "prune_connector_tables recompute_account"),
    "admin_restrict_ai_connections": ("Narrow AI access. Follow each action's preview/confirmation instructions.",
        "disable_redirect_rule pause_ai_connections revoke_connection revoke_account_connections"),
    "admin_restrict_account_access": ("Narrow sign-in, invitation or Content Admin access. Preview before confirming.",
        "block_email block_invite_sending revoke_content_admin"),
    "admin_request_redirect_change": ("Request new or re-enabled OAuth redirect rules; administrator approval required.",
        "request_redirect_rule request_enable_redirect_rule"),
    "admin_request_account_access": ("Request wider sign-in, invitation or Content Admin access; administrator approval required.",
        "request_unblock_email request_unblock_invite_sending request_content_admin"),
    "admin_request_site_change": ("Request site-wide maintenance, payoff, sender or onboarding changes; administrator approval required.",
        "request_end_maintenance request_flexible_payoff request_email_sender request_resume_onboarding"),
    "admin_manage_pending_request": ("Manage a pending approval request: resend its code, reject or cancel. To approve with a user-provided code, use admin_approve_request.",
        "send_approval_code reject_request cancel_request"),
    "admin_manage_onboarding": ("Pause optional onboarding collection or clean up its records; preview, then confirm.",
        "pause_onboarding cleanup_onboarding"),
    "admin_request_fictional_account": ("Request fictional directory reviewer or internal test-user access. Human approval required; keep the returned password private.",
        "request_reviewer_access request_test_user_access"),
    "admin_restrict_fictional_account": ("Reset, revoke or delete a fictional reviewer or internal test user. Preview, obtain explicit confirmation, then repeat with the returned confirm value.",
        "reset_reviewer revoke_reviewer delete_reviewer reset_test_user revoke_test_user delete_test_user"),
    "admin_prepare_email_announcement": ("Draft an immutable announcement or send a test copy only to the signed-in admin. Use the separate approval or confirm-send tool for actual delivery.",
        "draft_email_announcement test_email_announcement"),
    # Direct operations (admin:operate)
    "admin_manage_content": ("Manage global grant templates, bonus variants, loan rates, refinance chains and program settings. Read admin_get_content for IDs.",
        "manage_grant_template manage_bonus_variant manage_loan_rate manage_loan_refinance update_grant_program_settings"),
    "admin_manage_redirect_rules": ("Directly add, enable, disable or delete OAuth redirect rules.",
        "allow_redirect_rule enable_redirect_rule set_redirect_rule_enabled delete_redirect_rule"),
    "admin_operate_account_access": ("Directly block/unblock sign-in or sharing invitations, or grant Content Admin access.",
        "block_sign_in unblock_email block_sharing_invitations unblock_invite_sending grant_content_admin"),
    "admin_manage_site_switches": ("Directly change maintenance, Epic Mode or flexible payoff settings.",
        "end_maintenance set_maintenance set_epic_mode set_flexible_payoff"),
    "admin_grant_fictional_access": ("Directly provision or rotate a fictional reviewer or internal test user. Keep the new password private.",
        "grant_reviewer_access grant_test_user_access"),
    "admin_operate_fictional_account": ("Directly reset, revoke or delete one fictional reviewer or internal test user.",
        "manage_reviewer manage_test_user"),
    "admin_manage_backups": ("Configure backups, queue an encrypted backup or record an actual successful restore test.",
        "set_backup_settings run_backup record_backup_restore_test"),
    "admin_read_operator_status": ("Read backup status and settings, site switches, key rotation status or MCP client proxy diagnostics.",
        "get_backups get_site_switches get_rotation_status get_client_ip"),
    "admin_read_site_statistics": ("Read aggregate overview, database tables, Smart Tips or trial funnel counts.",
        "get_overview_stats get_db_tables get_tips_report get_trial_funnel"),
    "admin_read_accounts": ("Read user listing, one user detail, email lookup or sign-in block list.",
        "list_users get_user_details email_lookup list_blocked_emails"),
    "admin_purge_triage_records": ("Permanently clear the application error log or delete one support report after its sensitive material has been erased.",
        "clear_errors delete_report"),
    "admin_manage_invitation_preferences": ("Reset invitations or restore email/invitation preferences only with the recipient's consent where required.",
        "reset_invitations reenable_email clear_invite_opt_out clear_invite_opt_out_by_email"),
}


def _register_group(name, summary, selectors):
    operations = {selector: REGISTRY[f"admin_{selector}"] for selector in selectors.split()}
    members = tuple(operations.values())
    first = members[0]
    if first.scope not in (ADMIN_READ, ADMIN_WRITE, ADMIN_OPERATE):
        raise RuntimeError(f"Incompatible MCP group permission: {name}")
    # Fail closed at registration if an operation ever gains a different scope,
    # environment restriction, resource/financial result, or becomes read-only.
    for tool in members:
        if (not tool.discoverable or tool.operations is not None or tool.staging_only
                or tool.scope != first.scope or tool.additional_scopes != first.additional_scopes
                or tool.read_only != first.read_only or tool.metadata is not None
                or tool.output_schema is not None or tool.financial_output):
            raise RuntimeError(f"Incompatible MCP group operation: {tool.name}")
    variants = []
    signatures = []
    for selector, tool in operations.items():
        schema = tool.input_schema
        if "$defs" in schema or "$ref" in str(schema):
            raise RuntimeError(f"MCP group operation needs self-contained schema: {tool.name}")
        variants.append({**schema, "title": selector, "description": tool.description})
        required = set(schema.get("required", []))
        fields = ", ".join(key if key in required else f"{key}?" for key in schema["properties"])
        signatures.append(f"{selector}({fields})")
    description = (f"{summary} Choose exactly one operation and supply its parameters (?: optional). "
                   + "; ".join(signatures) + ".")
    if first.scope == ADMIN_OPERATE and not first.read_only:
        description += " Run only on the operator's express instruction in the connected environment."

    def invalid(_ctx, args):
        # The transport resolves the allowlisted operation before auditing and
        # invoking it. This handler is only reachable on invalid group input.
        if set(args) - {"operation", "parameters"}:
            raise PublicValidationError("Unexpected argument; use operation and parameters only.")
        raise PublicValidationError("Select a listed operation and provide only its required and optional parameters.")

    register(Tool(
        name=name, title=name.removeprefix("admin_").replace("_", " ").capitalize(),
        description=description, input_schema=object_schema({
            "operation": {"type": "string", "enum": list(operations)},
            "parameters": {"type": "object", "description": "Arguments for the selected operation. Use {} when none are needed.",
                           "anyOf": variants},
        }, ["operation", "parameters"]), scope=first.scope,
        additional_scopes=first.additional_scopes, handler=invalid, read_only=first.read_only,
        destructive=any(tool.destructive for tool in members), idempotent=all(tool.idempotent for tool in members),
        blocking_io=any(tool.blocking_io for tool in members), operations=operations,
    ))
    for tool in members:
        REGISTRY[tool.name] = replace(tool, discoverable=False)


for group_name, (summary, selectors) in GROUPS.items():
    _register_group(group_name, summary, selectors)
