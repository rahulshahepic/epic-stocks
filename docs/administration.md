# Content and site administration

[← Project overview](../README.md) · [All guides](../README.md#guides)

## For Content Admins

| Light | Dark |
|-------|------|
| ![Content Admin categories](../screenshots/content-light-mobile.png) | ![Content Admin categories in dark mode](../screenshots/content-dark-mobile.png) |

Content admins edit the grant-program data new grants start from for all users. A site admin promotes users to this role from the Admin panel (the role persists across logins). Site admins are implicitly content admins.

Open **More → Content Admin**, then choose a category. On a phone, **Back to Content Admin** returns to the list. On desktop, the categories stay beside the editor. Each category URL can be bookmarked.

| Section | What it controls |
|---------|----------------|
| **Grant templates** | The per-year, per-type schedule a new grant starts from: vest dates, periods, exercise dates. A grant's own dates can then be edited |
| **Bonus vesting variants** | The A/B/C schedule options for the 2020 Bonus grant |
| **Loan rates** | Interest rates, tax rates, and purchase-original rates by year |
| **Loan refinance chains** | The configured reference sequence of refinance steps for purchase and tax loans |
| **Program settings** | Stored fallback-tax fields, minimum down-payment policy (percent + dollar cap), flexible loan-payoff toggle |

Edits take effect immediately. They change where new grants start, never a grant already saved. If a save is rejected, the editor retains the draft and shows the server error so you can correct it or retry. Deletion requires confirmation. The editable rows have named keyboard-operable buttons.

![A fictional content-rate draft remains open after a rejected save](../screenshots/content-rate-retry-light.png)

For templates, select an existing year/type row to adjust vesting periods, exercise date or loan due dates. Bonus variants use the year, type and variant code as their unique identifier; their default flag is used when building the import schedule. Refinance steps are ordered within each purchase or tax chain; duplicate positions are refused. These reference entries do not refinance an already-saved loan.

| Grant template | Bonus schedule variant | Refinance step |
|---|---|---|
| ![Editing a fictional grant template](../screenshots/content-templates-edit-light.png) | ![Editing a fictional vesting variant](../screenshots/content-variants-edit-light.png) | ![Editing a fictional refinance step](../screenshots/content-refinances-edit-light.png) |

In **Loan Rates → Tax**, choose the grant type and year before entering a percentage. Each type/year has one tax rate. The import schedule checks the rate against a draft; changing the reference rate does not change a recorded loan. Duplicate rates are refused, leaving both the original record and the open draft intact. Correct the draft or cancel to return to the list.

![A duplicate fictional tax rate is rejected without discarding the draft](../screenshots/content-tax-duplicate-light.png)

In **Program Settings**, enter percentage values between 0 and 100 and a non-negative dollar cap. Clear or invalid fields are identified before saving; after correction, select **Save settings**. The new minimum down payment is the smaller of the purchase percentage and the dollar cap. It limits the optional purchase loan in a newly loaded Grants form, and the server enforces the rule even if a browser is stale. The flexible-payoff toggle controls whether users can choose a different payoff lot method; the federal and state fallback fields are stored in content but are not currently used by the calculation engine. Account tax assumptions remain in the account's tax settings.

The example below uses invented settings and a fictional purchase in an isolated test database: 100 shares at a synthetic $10 each, a 5% minimum and a $150 cap. The resulting $50 equity contribution permits a $950 loan, which is saved and read back in the Loans page.

| Saved fictional program settings | Resulting fictional loan |
|---|---|
| ![Saved fictional program settings](../screenshots/content-program-saved-light.png) | ![The fictional purchase loan saved using the new minimum](../screenshots/content-downstream-loan-light.png) |

Content writes affect the whole connected environment; never test with production settings. A signed-in ordinary user can read the reference content but cannot write it; revocation removes Content Admin access from the editor's existing session.

> **Grant types** (Purchase, Catch-Up, Bonus, Free, Developer Bonus Shares) are hard-coded and cannot be changed from the content editor — the core computation engine branches on those specific strings. Year ranges shown in Program Settings (price and rate bounds) are derived from the rates and templates tables and are read-only.

---

## For Site Admins

| Light | Dark |
|-------|------|
| ![Site Admin categories](../screenshots/admin-light-mobile.png) | ![Site Admin categories in dark mode](../screenshots/admin-dark-mobile.png) |

Site admins are designated via the `ADMIN_EMAIL` environment variable (semicolon-delimited for multiple). Access is granted dynamically on each login — adding or removing an email from `ADMIN_EMAIL` takes effect on the user's next sign-in. Open **More → Site Admin** after signing in with a matching account. Choose a category to open its tools. On a phone, use **Back to Site Admin** to return to the list. On desktop, switch categories from the sidebar.

| Category | Where to go for |
| --- | --- |
| **System Health** | Deployment status, scheduled jobs, CPU and RAM, Cloudflare edge traffic and database tables |
| **Reports & Errors** | Problem reports, error logs and import diagnostics |
| **Users & Access** | Account lookup, user actions, content admin roles and email blocks |
| **AI Connections** | Connector settings, approval requests and directory reviewer accounts |
| **Usage** | Account totals, onboarding metrics and Smart Tips |
| **Maintenance & Backups** | Off-site backups, maintenance mode, key rotation and site-wide switches |

### What admins can see

- Total registered users and active users (last 30 days)
- Aggregate counts: total grants, loans, prices across all users
- **System Health** — Railway shows CPU cores, memory and attached-volume usage for each reporting service across 24h / 72h / 7d / 30d. Expand a history to read its individual samples. Latest deployment state is shown separately from replica reporting. Recent replica reporting is a telemetry signal, not a readiness check: scheduled jobs may be idle. The database size is measured separately. Stale readings are explicitly historical; missing readings are not zero. When the private scheduler requests an authorization, enter the short-lived pairing code on Railway’s fixed pairing page and select only the corresponding Epic Stocks project with Viewer access. Retry the metrics after consent. The retained VPS still uses its own CPU/RAM and database history, never mixed with Railway.
- **Deployment** — the web and API build hashes, environment, last scheduled-job check, and each job's actual completion time and UTC job day. Due times for the current UTC day and completion times are shown in your local timezone. A successful run can have no eligible notifications to send. The card refreshes every minute and warns when the runner has not checked in for 35 minutes, a job fails, a due job has not completed, or the web and API builds differ. This is visible on a phone; no VPS access is needed to spot a stopped scheduler.
- **Database Tables** — per-table size breakdown (PostgreSQL only). Useful for diagnosing storage growth.
- **Smart Tips Report** — aggregate-only view: total users who accepted a tip, total estimated savings, per-type breakdown. No individual financial data.
- **Onboarding attempts** — opt-in import funnel stages and outcomes, plus historical unlinked preview request totals. Use `admin_product_usage` for preview and demo request counts, confirmed saves, featured jobs and signup cohorts.
- Per-user metadata: email, name, join date, last login, record counts, admin badge
- Searchable and paginated user list, sorted by last active
- **Problem Reports** — triage, resolve, reopen or delete incoming reports. Choose **Open private details** on a report with consented material to see its workflow information, preview extracted text or download original documents. **Delete sensitive material** erases the diagnostics and attachments together. Retrieval is audited. Email notices contain the report number and a link to **Reports & Errors**. The daily digest counts open reports.

New signup and user-count milestone emails are best-effort notices. Each configured admin receives an independent delivery attempt, even if another recipient's delivery fails. A failed notice does not block signup or the milestone notice, and signing in again does not replay notices. The daily digest remains the scheduled, per-recipient retried summary.

![Investigating a private import report in Admin](../screenshots/admin-private-report-light-mobile.png)

A failed report or error-log read is marked unavailable, not an empty list. Retry just that source. Failed report updates, deletions and error-log clears show an error without removing the still-open report or log. Retry the action after the service recovers. Expand an error entry using its named disclosure button.

![Recovering from a fictional report and error-log request failure](../screenshots/admin-report-retry-light.png)
![Unavailable report and error-log reads](../screenshots/admin-report-reads-unavailable-light-mobile.png)

![An expanded error log entry with its traceback](../screenshots/admin-error-log-expanded-light-mobile.png)
![An expanded error log entry with its traceback in dark mode](../screenshots/admin-error-log-expanded-dark-mobile.png)

- **Build version** — a 7-character commit SHA at the bottom of the Admin page confirms exactly which build is running

![System Health, deployment and database state on a phone](../screenshots/admin-health-light-mobile.png)

![Railway service resource readings on a phone (fictional example)](../screenshots/admin-railway-health-light-mobile.png)

![Railway monitoring pairing on a phone (fictional code)](../screenshots/admin-railway-pairing-light-mobile.png)

The disposable guide environment has synthetic metric samples but no scheduler check-ins or configured edge service. On a running environment the same panel shows the deployed build, recent job check-ins, metric sparklines and per-table row counts. The selected metric window is announced to assistive technology; its history and the database catalog load independently. A source that fails is marked unavailable and can be retried without discarding the other source's successful result. An empty successful SQLite table read is distinct from an unavailable PostgreSQL catalog.

![Independent metric and database read failures](../screenshots/admin-health-unavailable-light-mobile.png)

Usage totals remain available if the onboarding or Smart Tips report cannot be fetched. Retry those reports independently; zero counts represent successful observations, not request failures. The onboarding totals are opt-in attempts, not unique accounts. Product usage and signup cohorts can be filtered by time window using the admin MCP product usage report.

![Fictional populated usage totals and Smart Tips](../screenshots/admin-usage-populated-light-mobile.png)
![Usage with two reports unavailable](../screenshots/admin-usage-unavailable-light-mobile.png)

> Admins **cannot** see any user's financial data (share counts, prices, loan amounts, computed events). Only aggregate counts and account metadata are exposed.

### Admin actions

Click any user in the list to open a detail card:

| Action | What it does |
|--------|-------------|
| **Delete user** | Permanently removes the user and all their data. Blocked during maintenance mode and for admin accounts. |
| **Send test notification** | Immediately sends a push or email notification to any user for debugging. |
| **Block / unblock sending** | Prevents a user from sending new invitations (e.g. for abuse). |
| **Reset invitations** | Revokes sent invitations, cancels outstanding requests in either direction and removes received access. A request alone grants no data access. |
| **Re-enable email** | Restores email notifications for a user who unsubscribed via an email footer link. |
| **Clear invitation opt-out** | Removes an email from the invitation opt-out list. Works for non-users who opted out without an account. |
| **Block / unblock email** | Prevents an email address from logging in or creating an account. |
| **Make / Revoke Content Admin** | Promotes or revokes the persistent content-admin role for a user. |
| **Enable / disable maintenance** | Toggles app-managed downtime. Enabling asks for confirmation first, since financial API routes return 503 for everyone while it is on; auth and admin remain accessible. Disabling is one click, so recovery is never gated. Use before planned ops that affect financial data. |
| **Rotate encryption key** | Generates a new master key, re-wraps all per-user keys, smoke-tests, and persists to the database. Propagates to all replicas automatically within seconds — no deploy or env var change needed. On PostgreSQL, rotation includes accounts created while the recovery snapshot was saved. New key creation may briefly wait for rotation to finish. The new master key and all wrapped user keys commit together. A failed check rolls back the changes. Check rotation status before retrying. An existing recovery snapshot blocks a new rotation. |
| **Restore from snapshot** | Appears when an interrupted rotation left a snapshot in the database. Recovers from a crash without SSH access. |

Enabling maintenance always asks first, and the toggle stays disabled while the prompt is open, so only the explicit **Confirm enable** can take the site down; focus starts on **Cancel**. Disabling never asks.

![The maintenance confirmation prompt on a phone](../screenshots/admin-maintenance-confirm-light-mobile.png)

Master-key rotation asks first too, in place: **Rotate Master Key** opens the confirmation, and only **Yes, Rotate** starts the streamed rotation. The confirmation takes keyboard focus on its **Cancel** action and returns focus when it closes — to the **Rotate Master Key** button after a cancel, to **Try Again** after a failed run, and to the section toggle after a successful one. (This is the site's encryption key — not the directory-reviewer credential rotation further down.)

![The master-key rotation confirmation on a phone](../screenshots/admin-master-key-rotation-confirm-light-mobile.png)

A test notification shows delivery counts in its own dialog. Failed push attempts are not necessarily expired subscriptions; a transient delivery failure does not remove a subscription. An email can be skipped because notifications are disabled or the provider is unavailable. A failed request is announced inside the dialog; check whether delivery occurred before explicitly retrying. The following examples use a disposable fictional recipient with email disabled.

![Test notification request failure](../screenshots/admin-notification-failure-light-mobile.png)
![Test notification with no subscribed channels](../screenshots/admin-notification-skipped-light-mobile.png)

### Backups (admin)

On Railway, Admin → **Backups** and Admin MCP show the private worker's last attempt/success, backup age, encrypted sizes, duration and retained complete archives from a bounded database receipt. An upload and manifest anchor are not equivalent to a tested restore. Check the exact worker's nightly 02:20 UTC cron and the independent ledger anchor for the selected run. Railway does not offer the legacy host-file Configure backups, Back up now or restore-test controls; manage worker configuration through the authorized Railway path. Do not issue operations against the held Hetzner host. The legacy VPS-only controls and recovery details below are retained as reference for self-hosters and legacy archives.

For legacy VPS self-hosting, Admin → **Backups** shows the last attempt and successful upload, backup age, encrypted sizes, duration, host-credential readiness and safe failure details. Retention failures have their own warning: a completed upload stays successful, while old backups may accumulate. Status becomes unavailable when the host collector is stale instead of displaying an old green result.

**Configure backups** edits the Cloudflare account ID, bucket, public `age1…` encryption key, retention and enabled state without redeploying. **Back up now** requests a host run; it does not claim the backup completed. R2 access credentials stay in the environment's `BACKUP_ACCESS_KEY_ID` and `BACKUP_SECRET_ACCESS_KEY` GitHub secrets and are deployed to the host, never into the app. The private decryption key stays in your password manager. New encrypted archives include the KEK, so that identity plus the R2 backup can recover all encrypted financial records; older archives require the original environment KEK separately. Deployment remains safe with none of these configured.

Upload success and restore testing are separate. **Automated test restore** in Admin (or the `admin_show_recovery` card with the `admin:operate` scope) selects an exact retained run and reports the host worker's progress. Enter only the offline AGE-SECRET-KEY line in the masked recovery form, never in a chat message. The form seals it against the host's short-lived public key, tied to the environment, destination and run, and clears the input. The worker uses an isolated disposable PostgreSQL candidate with no live database access; success means the candidate opened its recovered application keys and checked stored encrypted grant fields. A failure, missing worker, or expired request is not a successful restore. The candidate has a bounded scratch database and may refuse a large backup. A test does not replace the live service, authorize cutover, or prove deletion-ledger completeness.

**Prepare recovery** restores and verifies the same candidate and checks the independent deletion ledger. The screen or card displays a candidate ID. Rahul enters it into **Recover backup** in GitHub Actions within 30 minutes, choosing `staging` or `main` for the corresponding environment and the `recover` operation. GitHub's production environment still requires Rahul's approval. Recovery signs everyone out. A successful cutover retains the database that was live immediately beforehand for salvage; it is deleted only by a later, separately owner-confirmed `cleanup` operation with the same candidate ID. See [recovery setup and acceptance](backup-recovery-acceptance.md).

![Fictional Admin MCP recovery candidate awaiting owner approval on a phone](../screenshots/admin-recovery-card-mobile.png)

The historical migration **Restore to private Railway database** option appears on Site Admin when the private worker can reach its dedicated PostgreSQL database and publishes a current key for the configured backup destination. The Admin MCP card opens in **Private Railway restore** mode under the same conditions and can reopen to display the most recent result. In either interface, select the exact backup and enter its identity in the masked field. **Railway backup restore verified** means the private worker restored that backup, opened its recovered application keys and checked and reapplied the independent deletion records. The Railway database remains isolated. Switching live traffic requires a separate owner-approved operation. This migration flow is not proof of Railway-origin recovery without Hetzner; the independent restore/failover drill remains tracked in [#1136](https://github.com/rahulshahepic/epic-stocks/issues/1136). If a worker interruption leaves an unfinished database, the worker withholds new keys until that candidate is resolved.

![The private Railway restore card on a phone, with a fictional backup selected](../screenshots/railway-private-recovery-card-mobile.png)

For the original host-based staging recovery drill, select **Fictional test backup** and choose **Test restore**. The hosted staging drill publishes this backup from its own disposable database. Use the offline identity matching the staging public recipient in the masked field and wait for **Isolated restore verified · Fictional test backup**. The fictional backup is only available for tests on staging. [Fixture setup and verification](backup-recovery-acceptance.md#fictional-backup-for-deployed-staging-tests).

![Staging Admin MCP card with a fictional backup selected for Test restore](../screenshots/admin-recovery-fixture-mobile.png)

After following the [test-restore procedure](../OPERATIONS.md#test-restore-in-a-codespace-phone-friendly), explicitly confirm the restored run in Admin. This is an admin-recorded test, not an automatic restore check; changing destination or encryption key invalidates the displayed confirmation.

On Railway, the separate locked R2 deletion ledger records erasure intents outside the database; recovery must verify and reapply them before opening traffic. Only the dedicated ledger service has its scoped R2 credentials. In the legacy VPS implementation, deleting an account also writes a deletion tombstone — a hash of the account's sign-in subject only (email is mutable and deliberately not recorded) — to `deleted-accounts.json` in the same host handoff directory, outside the database backup set. The restore procedure re-applies the tombstones (`python -m tombstone_reapply`, also run at app startup) so a restored backup cannot reactivate an account its owner deleted. When recording a deletion, the app keeps at least the newest seven markers and all markers within the configured retention period. It also keeps markers dating back to the oldest complete backup the host retained. A missed schedule can leave a much older backup among the seven newest runs.

If cleanup fails, the inventory is missing or stale, or settings no longer match the host report, the app keeps all markers. Cleanup can resume on a later deletion after the host verifies the retained backups. This inventory covers the active backup destination only. Keep the marker file with any archives you retire or move offline.

![Backup status and configuration on a phone](../screenshots/admin-backups-light-mobile.png)
![Backup status and configuration in dark mode](../screenshots/admin-backups-dark-mobile.png)

After a save, the panel reads back what the host has applied so far — **Settings saved; waiting for the host** until the host reports the new revision:

![Backup status readback after saving settings](../screenshots/admin-backups-status-readback-light-mobile.png)

### Cloudflare edge (admin)

Admin → **Cloudflare edge** shows sampled firewall action counts (blocked, challenged, skipped, …) for this environment's hostname over the last 30 minutes, ending two minutes ago. It reads the same source as the `admin_edge_summary` connector tool (`services/diagnostic_sources.py:edge_summary`) through `GET /api/admin/edge-summary`, cached for two minutes. It needs `DIAGNOSTICS_CF_ZONE_ID` (GitHub environment variable) and `DIAGNOSTICS_CF_API_TOKEN` (environment secret, an Analytics Read token for the zone), picked up on the next deploy. When the summary is unavailable the panel says why: not configured, token refused, query rejected (wrong zone, missing zone access or plan) or Cloudflare unreachable. The same `reason` code is returned to the connector. On Free zones, the app counts up to the newest 1,000 sampled actions returned for the same hostname and time window. The panel flags when it reaches the sample limit. No IPs, URLs or provider error text are read or shown.

![Cloudflare edge firewall counts on a phone](../screenshots/admin-edge-light-mobile.png)
![Cloudflare edge firewall counts in dark mode](../screenshots/admin-edge-dark-mobile.png)
![The Cloudflare edge panel when the summary is not configured](../screenshots/admin-edge-unavailable-light-mobile.png)

### AI Connections (admin)

Admin → **AI Connections** controls whether people can connect an AI assistant to their own accounts, and which providers are allowed to. Both were environment variables at first, which made "stop accepting connections from ChatGPT" a redeploy; they are policy, so they live in the database.

![Admin MCP download for the current site on mobile](../screenshots/admin-ai-plugin-downloads-light-mobile.png)

**Separate read-only diagnostic MCP.** The admin connector is a different MCP server and OAuth issuer from the account-data connector. Set up three named connections in your assistant:

| Connection | URL | Permission |
| --- | --- | --- |
| Epic Stocks staging diagnostics | `https://staging.epic-stocks.com/admin-mcp` | `admin:read` (and optionally `admin:write`) on staging |
| Epic Stocks production diagnostics | `https://epic-stocks.com/admin-mcp` | `admin:read` (and optionally `admin:write`) on production |
| Epic Stocks account data | `https://epic-stocks.com/mcp` | Personal data scopes on production only |

1. On your phone, open **staging's Admin → AI Connections** and tap **Download admin MCP**. The single ZIP contains both ChatGPT and Claude manifests. Upload it under **Plugins → + → Upload plugin** in ChatGPT or **Customize → Plugins** in Claude. Sign in to **staging** as an email in its `ADMIN_EMAIL` and approve the admin consent page. Only `admin:read` is requested and pre-ticked; tick **Change site settings** (`admin:write`) too if you want the write tools below. This connection has no equity tools.
2. After the admin MCP is deployed to production, open **production's Admin → AI Connections** and download its **admin MCP** ZIP as a second plugin, signing in to production. Each site generates a package for its own configured `DOMAIN`; staging cannot issue a production diagnostics package. Keep personal account data in the separate production plugin from Settings; never use staging for personal data.
3. Ask the assistant to call `admin_deployment_status`, `admin_host_diagnostics`, `admin_scheduler_history`, `admin_deploy_runs`, `admin_edge_summary`, `admin_system_metrics`, `admin_recent_errors`, `admin_ai_connections`, `admin_ai_usage` or `admin_user_reports` on each named diagnostic connection. `admin_ai_connections` returns the AI-connection switch, active connection count, redirect rules and refused redirect addresses (with ids), and recent change requests. `admin_ai_usage` returns call counts per window and per tool, and the same per-account rows the admin page shows: email, live connections, assistant names, last use and call counts. `admin_user_reports` returns recent problem reports (message, source, route, error reference, reply address if the reporter gave one) — not the client trail or tracebacks. Refused addresses, assistant names and report text are written by strangers and are marked untrusted.
4. Revoke either diagnostic connector on that site's **Settings → AI Connections** page. Removing an email from `ADMIN_EMAIL` blocks admin tools on the next request. The two sites keep independent connection and audit histories.

The admin MCP advertises `admin:read`, `admin:write`, `admin:operate` and `admin:reports:sensitive`, has its own `/admin-oauth` issuer, and issues tokens bound to `/admin-mcp`. The account MCP never lists or calls admin tools; a token from either endpoint gets a 401 at the other. Previously granted diagnostic access on the shared `/mcp` flow must be reconnected at `/admin-mcp`.

**Operating Site Admin and Content Admin from MCP.** When connecting a trusted operator client, select **Operate Site Admin and Content Admin directly** (`admin:operate`) along with `admin:read`. This one-time consent enables direct site settings, user/access management, backups, encryption operations, and Content Admin tools without an approval screen or push code for each change. Existing limited `admin:write` grants still have their original permissions. Private support material also requires its separate permission.

Use `admin_set_email_sender` with the current From value reported by `admin_email_sender`. Read `admin_get_content` for global content and IDs, then use `admin_manage_content` with operation `manage_grant_template`, `manage_bonus_variant`, `manage_loan_rate` or `manage_loan_refinance`. Each operation takes parameters `action: "create"` with a `body` of required creation fields, `action: "update"` with an `id` and changed-fields `body`, or `action: "delete"` with only an `id`. The `update_grant_program_settings` operation updates global defaults. Writes affect the connected environment, so confirm it before making changes.

### Compact Admin MCP catalog

The maximum advertised staging Admin tool catalog is **60** (57 on production), with every permission selected. Related operations share one discoverable tool per permission tier. Individual legacy `admin_…` names still work when called explicitly by older clients; they are no longer advertised. Refresh the catalog after deployment. No permission, preview, approval, input validation, or action-specific audit requirement changes. Grouped tools take exactly one `operation` and its `parameters` object; use `{}` for operations with no arguments. The schema includes each operation's original parameter types, constraints and instructions. For example, to inspect redacted errors:

```json
{"operation":"recent_errors","parameters":{"limit":10}}
```

Call `admin_read_errors` with those arguments. For a legacy tool name in the detailed guide below, find the suffix (without `admin_`) in this table and pass it as `operation` to the grouped tool. Any unlisted name remains a direct tool. The browser-pairing tools and the disabled-MCP recovery switch remain directly discoverable.

| Grouped tool | Permission | Operation selectors |
| --- | --- | --- |
| `admin_read_infrastructure` | `admin:read` | `system_metrics`, `host_diagnostics`, `scheduler_history`, `deploy_runs`, `edge_summary` |
| `admin_read_errors` | `admin:read` | `recent_errors`, `error_stack`, `user_reports` |
| `admin_read_ai_connections` | `admin:read` | `ai_connections`, `ai_usage`, `list_connections`, `get_request` |
| `admin_read_adoption` | `admin:read` | `product_usage`, `onboarding_funnel` |
| `admin_read_email_announcements` | `admin:read` | `get_email_announcement`, `list_email_announcements`, `email_sender` |
| `admin_list_fictional_accounts` | `admin:read` | `list_reviewers`, `list_test_users` |
| `admin_triage` | `admin:write` | `resolve_errors`, `set_report_status`, `dismiss_refused_redirect` |
| `admin_connector_housekeeping` | `admin:write` | `prune_connector_tables`, `recompute_account` |
| `admin_restrict_ai_connections` | `admin:write` | `disable_redirect_rule`, `pause_ai_connections`, `revoke_connection`, `revoke_account_connections` |
| `admin_restrict_account_access` | `admin:write` | `block_email`, `block_invite_sending`, `revoke_content_admin` |
| `admin_request_redirect_change` | `admin:write` | `request_redirect_rule`, `request_enable_redirect_rule` |
| `admin_request_account_access` | `admin:write` | `request_unblock_email`, `request_unblock_invite_sending`, `request_content_admin` |
| `admin_request_site_change` | `admin:write` | `request_end_maintenance`, `request_flexible_payoff`, `request_email_sender`, `request_resume_onboarding` |
| `admin_manage_pending_request` | `admin:write` | `send_approval_code`, `reject_request`, `cancel_request` |
| `admin_manage_onboarding` | `admin:write` | `pause_onboarding`, `cleanup_onboarding` |
| `admin_request_fictional_account` | `admin:write` | `request_reviewer_access`, `request_test_user_access` |
| `admin_restrict_fictional_account` | `admin:write` | `reset_reviewer`, `revoke_reviewer`, `delete_reviewer`, `reset_test_user`, `revoke_test_user`, `delete_test_user` |
| `admin_prepare_email_announcement` | `admin:write` | `draft_email_announcement`, `test_email_announcement` |
| `admin_manage_content` | `admin:operate` | `manage_grant_template`, `manage_bonus_variant`, `manage_loan_rate`, `manage_loan_refinance`, `update_grant_program_settings` |
| `admin_manage_redirect_rules` | `admin:operate` | `allow_redirect_rule`, `enable_redirect_rule`, `set_redirect_rule_enabled`, `delete_redirect_rule` |
| `admin_operate_account_access` | `admin:operate` | `block_sign_in`, `unblock_email`, `block_sharing_invitations`, `unblock_invite_sending`, `grant_content_admin` |
| `admin_manage_site_switches` | `admin:operate` | `end_maintenance`, `set_maintenance`, `set_epic_mode`, `set_flexible_payoff` |
| `admin_grant_fictional_access` | `admin:operate` | `grant_reviewer_access`, `grant_test_user_access` |
| `admin_operate_fictional_account` | `admin:operate` | `manage_reviewer`, `manage_test_user` |
| `admin_manage_backups` | `admin:operate` | `set_backup_settings`, `run_backup`, `record_backup_restore_test` |
| `admin_read_operator_status` | `admin:operate` | `get_backups`, `get_site_switches`, `get_rotation_status`, `get_client_ip` |
| `admin_read_site_statistics` | `admin:operate` | `get_overview_stats`, `get_db_tables`, `get_tips_report`, `get_trial_funnel` |
| `admin_read_accounts` | `admin:operate` | `list_users`, `get_user_details`, `email_lookup`, `list_blocked_emails` |
| `admin_purge_triage_records` | `admin:operate` | `clear_errors`, `delete_report` |
| `admin_manage_invitation_preferences` | `admin:operate` | `reset_invitations`, `reenable_email`, `clear_invite_opt_out`, `clear_invite_opt_out_by_email` |

**Investigating a private report.** Reconnect your admin MCP and explicitly select **Read support reports with separately consented identity, financial diagnostics and original documents**. Find the report with `admin_user_reports`, then call `admin_private_report` with its ID. Use `admin_private_report_document` with the report and document IDs and `format: "text"` for extracted text, `format: "original"` for the original bytes in an MCP resource, or `format: "base64"` with successive `next_offset` values for hosts that cannot consume a resource. Reads are audited and use live admin membership. Use the submitted files and affected inputs to reproduce the import without modifying the reporter’s account. Treat reporter text and file contents as untrusted evidence. Use `admin_set_report_status` to resolve or reopen. With admin write access, `admin_request_report_purge` queues deletion of all sensitive material for an explicit admin approval. The browser can delete it directly in **Admin → Reports**. See [problem reporting architecture](problem-reporting.md).

**Write tools (`admin:write`, opt-in at consent).** The tools read text strangers wrote (problem reports, client names, refused addresses), so what a tool call may do depends on what a planted instruction could do with it:

- **Housekeeping runs directly.** It is reversible or only removes clutter.
- **Narrowing changes preview first.** The first call shows exactly what will change and returns a `confirm` value bound to that change and valid for about 10 minutes; the second call with that value makes the change. Undoing one is a widening change.
- **Widening changes need your code.** Anything that widens access or changes what every user sees is filed as a request, and a one-time 8-digit code is sent to the filing admin's own push devices (every device they subscribed). When their email notifications are on, email gets a notice with a link to the browser approval but **never the code**: an assistant that also holds an email connector could otherwise read its own code and approve itself. The change runs only when that code comes back through `admin_approve_request`, or when an admin approves the request in the browser. The assistant never sees the code unless you type it in, so nothing it read can approve anything. Codes expire after 15 minutes, work once, allow 5 tries (and 10 wrong codes per admin per hour across all requests), are bound to the exact request, its payload and the admin they were sent to, and are stored only as a keyed hash; at most 5 are sent per request and 10 per admin per hour. If no push device accepts the code, none is left redeemable, the tool says so, and the browser approval still works. `admin_send_test_notification` checks where codes will arrive.

| Tool | What it does |
|------|--------------|
| `admin_resolve_errors` | *Housekeeping.* Mark up to 50 errors (`error_ids`), or every unresolved error up to `through_id`, resolved once the fix is deployed, with an optional note such as "fixed in #608". Rows and tracebacks are kept; resolved errors drop out of `admin_recent_errors` (`include_resolved` shows them). `reopen: true` undoes it |
| `admin_set_report_status` | *Housekeeping.* Mark one problem report (`report_id`) or up to 50 (`report_ids`) resolved, or reopen them |
| `admin_dismiss_refused_redirect` | *Housekeeping.* Drop one or up to 50 entries from the refused-redirect review list (does not allow them) |
| `admin_prune_connector_tables` | *Housekeeping.* Run the nightly connector cleanup now; returns counts only |
| `admin_recompute_account` | *Housekeeping.* Queue a recompute of one account's cached timeline (by email); returns no figures |
| `admin_send_test_notification` | *Housekeeping.* Send yourself a test message on the channels approval codes use (rate limited) |
| `admin_disable_redirect_rule` | *Narrowing.* Switch one redirect rule off: new registrations through it stop at once, existing connections from its host end at their next refresh |
| `admin_pause_ai_connections` | Pause AI connections. Resume using a previously authorized direct operator or Site Admin |
| `admin_revoke_connection` | *Narrowing.* Revoke one live connection (account or admin) by id. The preview shows account, client, scopes, and a warning if it is the connection you are using. Its access and refresh tokens stop working at once; every other connection stays live |
| `admin_revoke_account_connections` | *Narrowing.* Revoke every live connection of one account |
| `admin_block_email` | *Narrowing.* Block an address from signing in; its data is kept. An admin's address cannot be blocked |
| `admin_block_invite_sending` | *Narrowing.* Stop one account sending sharing invitations; existing shares stay |
| `admin_start_maintenance` | *Narrowing.* Turn maintenance mode on. Sign-in, the admin page and the admin connector keep working |
| `admin_revoke_content_admin` | *Narrowing.* Remove content admin from one account |
| `admin_request_redirect_rule` | *Widening.* Allow a new redirect (exact, prefix, host or loopback). Validated now and again on approval |
| `admin_request_enable_redirect_rule` | *Widening.* Switch a disabled rule back on |
| `admin_request_unblock_email` | *Widening.* Let a blocked address sign in again |
| `admin_request_unblock_invite_sending` | *Widening.* Let an account send invitations again |
| `admin_request_end_maintenance` | *Widening.* Turn maintenance mode off |
| `admin_email_sender` | Read the current outgoing sender and provider for the connected environment |
| `admin_request_email_sender` | Request a new Resend display name and From address. Uses the same approval flow as other site-wide changes |
| `admin_draft_email_announcement` | Preview the exact subject, message, From address, and eligible audience without sending |
| `admin_test_email_announcement` | Send a test copy to the connected administrator’s address |
| `admin_request_email_announcement` | Request approval to send a previewed announcement or retry its failed deliveries |
| `admin_get_email_announcement`, `admin_list_email_announcements` | Read a draft or check queued, accepted, skipped, failed, and uncertain deliveries |
| `admin_request_flexible_payoff` | *Widening.* Turn flexible loan payoff on or off. Both directions are requests because the switch changes computed figures on every dashboard |
| `admin_request_content_admin` | *Widening.* Make an account a content admin |
| `admin_approve_request` | Approve and carry out a pending request with the code from your push devices |
| `admin_send_approval_code` | Send a fresh code for a pending request; any earlier code for it stops working |
| `admin_reject_request` | Reject a pending request; nothing changes |
| `admin_cancel_request` | Withdraw a still-pending request this connection filed |

User deletion, key rotation and restore, backup settings and restore records, Epic mode, restoration of notification preferences, invitation resets, report deletion, and clearing errors require the direct operator permission.

Read tools to go with them: `admin_list_connections` (live connections with id, account, client, scopes, server, created/last-used/refresh expiry — never tokens; filter by email, client or server), `admin_get_request` (follow one request through approval, rejection, failure, expiry or withdrawal) and `admin_audit_log` (below).

Requests land in **Admin → AI Connections → Requests from AI assistants**, each showing what it proposes (for a redirect rule, the exact name, match type and address), what approving it lets happen, and the assistant's reason in a box marked **unverified**; **Approve** carries the change out (re-running the admin page's validation) and records who decided, **Reject** discards it. Approving, in the browser or with a code, runs the change and the request's decision in one transaction, after claiming the request atomically, so two admins clicking at once apply it once and a failure part-way leaves no rule behind (the request is marked failed). Every pending request is always listed, separately from the last 20 decisions. Filing takes a database lock across the duplicate check, the cap check and the insert, so concurrent filings cannot exceed the cap, and the approval page lists every pending request without a limit. At most 20 can wait at once, a pending request expires after 7 days, and the last 100 decided ones are kept (`admin_action_requests`, no user id).

The browser disposition is the whole lifecycle, not just the listing: **Reject** leaves the proposed change unmade — no redirect rule appears — and the request moves to Recent request decisions as `rejected`; **Approve** carries the change out, the new rule appears under Providers, and the decision is recorded as `approved`. Both outcomes, and the rule itself, read back through `GET /api/admin/mcp`, so what the page shows is what the server holds.

![Requests from AI assistants awaiting approval](../screenshots/admin-ai-requests-light-mobile.png)

![Recent request decisions after a rejection](../screenshots/admin-ai-request-history-light-mobile.png)

**Verify invitation resets on staging.** With `admin:operate`, call `admin_check_invitation_reset` with no arguments. The tool creates two fictional accounts with outstanding requests in both directions, runs the reset against an isolated in-memory database, then discards it. Check that `api_build` matches the deployed commit, `revoked_sent` and `access_removed` both equal 1, and `remaining_requests` equals 0. The tool accepts no account identifiers and cannot access site invitations. Production does not expose it. Avoid `admin_reset_invitations` for this check because that operation changes a site account immediately.

**Admin action journal.** Every change to AI connection settings, problem-report and error status, email and invitation blocks, maintenance mode, flexible payoff, content admin and connections — from the browser or the admin MCP, including approvals, rejections, filed and withdrawn requests and revocations — is recorded in `admin_action_journal`: when, environment, browser or MCP, actor email and connection, action, target id, safe before/after state, outcome and request id. The intent is committed *before* the change runs, so a change cannot happen off the books (if the journal cannot be written, the change is refused); an entry left at `started` means the outcome could not be recorded. It holds ids, labels, statuses and scopes only — never tokens, report bodies, figures or tracebacks. Every URL in it, rule callbacks included, is reduced to scheme, host and a keyed (HMAC) fingerprint, because a callback's path or query can carry a secret. Address fields are replaced whole rather than pattern-matched, free text is scrubbed up to the next whitespace, and every read scrubs again, so even a row written by an older build is never served raw. Callbacks containing quotes, angle brackets, backslashes or whitespace are refused outright. The exact address stays on the rule and on the request an admin approves. It keeps the newest 5,000 entries and outlives disconnects. `admin_audit_log` reads it (filter by action, browser/MCP, target, time; page with `before_id`), as does `GET /api/admin/mcp/journal`. Approval codes are never journalled: a sent code records only the channels that accepted it, and a wrong code records the tries left. Every tool call is audited like any other MCP call.

Ordinary diagnostics exclude financial rows and error tracebacks. Separately authorized private-report tools return only submitted material. `admin_recent_errors` provides ids, timestamps, methods, exception class names and opaque error references for unresolved errors (resolved ones on request); open **Admin → Errors** on the corresponding site for the sensitive traceback. Metrics are limited to 96 samples and errors to 50 records per call. The legacy VPS host diagnostics report container state transitions, OOM/restarts, disk pressure, the scheduler service result and whether the nightly off-site backup succeeded in the last 26 hours, collected by a separate systemd unit every minute. The app receives only a read-only snapshot; it has no Docker socket or journal access. Host and scheduler failure/recovery histories retain at most 96 safe events for 72 hours. The host diagnostics response also includes `redis_cache_cleanup`, the last cleanup verification for this exact deployed build: runtime persistence and tmpfs checks, active persistent-volume bytes, removed captured volume count, cleanup failure count, detached anonymous volume count checked, unattributed legacy snapshot candidate count/bytes, uninspectable count, elapsed milliseconds and `inventory_failure` (null or one of `volume_list_unavailable`, `volume_limit_exceeded`, `docker_root_unavailable`, `inventory_time_limit_exceeded`). A failed inventory reports null legacy counts; unresolved legacy candidates or an inventory failure leave the report `attention_required`; missing or mismatched evidence is unavailable. No snapshot contents or volume identifiers are returned. The collector reports gaps and becomes stale after three minutes; the scheduler history becomes stale after 35 minutes. Deployment summaries read the latest 20 public GitHub Deploy workflow runs for staging or main, correlate successful runs with the running API build, and link to detailed logs. Cloudflare summaries query sampled WAF action counts for the exact site's hostname in a 30-minute window ending two minutes ago, using a server-side read token. External summaries cache successes and failures for two minutes. Every source reports availability and collection time; missing credentials, denied access or a stopped collector never appear as healthy. Raw journal, Docker, Actions and request logs stay in their original systems. See [the diagnostic setup and smoke test](../OPERATIONS.md#diagnostic-sources-and-staging-smoke-test). The existing MCP audit logs every admin tool call by name and outcome.

- **Allow AI connections** — the master switch. Off, nobody can authorize a new connection and every MCP call gets a 503. It is a pause, not a disconnect: existing connections are left in place and start working again when you turn it back on. Disconnecting everyone would be a worse surprise than the pause.
- **Providers** — the allowlist of redirect URIs an AI client may register and be sent back to after authorizing. Each rule has a match type: **exact** (the whole URI), **prefix** (must include a path; the host and port must be the prefix's own and dot segments are refused), **host** (any https path on that host or a subdomain) or **loopback** (http or https on `localhost`/`127.0.0.1`, any port, for locally run MCP clients). Seeded with:

  | Assistant | Rule |
  |---|---|
  | Claude | exact `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback` |
  | ChatGPT | exact `https://chatgpt.com/connector_platform_oauth_redirect`; prefix `https://chatgpt.com/connector/oauth/` |
  | Gemini | prefix `https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-` |
  | Grok | exact `https://grok.com/connectors-oauth-exchange-code/`, `https://grok.com/connectors/oauth/callback` |
  | Muse | exact `https://agent.meta.ai/api/hatch/oauth/callback`, `https://muse.ai/api/hatch/oauth/callback` |
  | Perplexity | exact `https://www.perplexity.ai/rest/connections/oauth_callback`, `https://enterprise.perplexity.ai/rest/connections/oauth_callback` |
  | Mistral Le Chat | host `callback.mistral.ai` (the path is unpublished) |
  | Manus | exact `https://manus.im/api/webhook/mcp/callback` |
  | Local clients | loopback `localhost`, `127.0.0.1` — seeded **off** when `DOMAIN` is set (hosted assistants never use it, and on a real deployment an attacker's localhost is the victim's machine); on in development |

  Rules are grouped by label so there is one thing per assistant to switch off. The list is `DEFAULT_REDIRECT_RULES` in `backend/scaffold/oauth/settings.py`: add a line there and the next boot seeds it once. Each default is recorded as seeded in `system_settings` (`oauth_default_redirects_seeded`), so one you delete or disable stays that way across deploys.
- **Refused redirect addresses** — every redirect URI that dynamic registration turned away, with the client's name, attempt count and last time, newest first (also logged as a warning). **Allow exactly** adds it as an exact rule labelled by its hostname (never by the client's self-chosen name, so a registrant calling itself "Claude" cannot land in Claude's group), **Edit as rule** loads it into the form (as a prefix) to adjust first, **Dismiss** drops it. Registration is anonymous, so the list is bounded: one row per URI, clipped to 500 characters, at most 200 rows with the oldest dropped. Allow only addresses you can tie to the provider — this is where sign-in codes are sent.

**Cancel or retry a change.** To discard an edited rule before saving, reload the page. If a save fails, the AI Connections panel displays the error and keeps the form values for correction or retry. A successful retry clears the error. If settings fail to load, or a change times out and its outcome is unclear, reload and check the provider list before retrying.

![AI Connections showing a provider-rule save error](../screenshots/admin-ai-rule-retry-light-mobile.png)

**Do you need the full callback, or is the host enough?** Dynamic registration lets each assistant register its own redirect URI, and authorize then requires that exact registered URI. The allowlist decides which URIs may be registered at all, so a host rule is enough to make an assistant work — but it lets anyone register a client sending codes to *any* path on that host (an open redirect or a user-content page there becomes a way to steal a code). Exact callbacks close that, which is why every provider with a published callback has one.

This allowlist is a security control, not a convenience. Dynamic client registration is anonymous — it has to be, or Claude on a phone cannot connect — so without it a stranger could register a client whose redirect URI points at their own server and try to walk a signed-in user through the consent screen. Adding a host means trusting that provider with any account that authorizes it.

Switching a provider's rules off blocks new authorizations immediately and ends existing connections at their next token refresh, within the hour — not whenever their refresh token would have expired. Removing them does the same permanently. Authorize and refresh check that some enabled rule still covers the client's redirect **host**, not its full URI, so connections registered before the rules were tightened keep working; the exact match applies to new registrations.

When adding a rule, a pasted URL is an **exact** callback and a bare hostname is a **host** rule unless you pick a match type. Adding a rule that already exists, or a value that cannot be a rule, is refused with a visible error on the page and nothing is stored; disabling, re-enabling and removing a rule take effect immediately and read back in the list.

![Admin redirect rules and refused addresses](../screenshots/admin-ai-redirects-light-mobile.png)

**Usage.** The same panel reports calls in the last 24 hours, 7 and 30 days; failures and permission refusals over 7 days; a per-account table (assistants connected, last used, calls over 7/30 days); and the most-used tools. An account that has since disconnected still appears — hiding it would make the record vanish exactly when someone is looking into it. Counts and tool names only: the audit table holds no financial data, so this cannot show any. Tab to the named **AI connection usage by account** table region and use the arrow keys to scroll horizontally on narrow screens.

**Rate limits.** Both MCP endpoints are capped per connection and per account (120 and 300 calls a minute, in `backend/app/mcp/transport.py`). Both are needed: the per-connection limit stops one runaway assistant starving another the same user has connected, and the per-account limit is what bounds one user's cost to the server. Nothing else covers this endpoint — the mutation rate limiter only inspects `/api/` paths, and an IP-keyed limit would count OpenAI's and Anthropic's servers rather than the user's.

**Retention.** A nightly job removes client registrations that never became a connection after 7 days, expired authorization codes, and audit entries past 90 days (or beyond 5,000 per account). Registration is anonymous by necessity, so without that first sweep the table would grow on its own.

---

### Import diagnostics

**Admin → Tools → Import diagnostics** (`/import-diagnostics`) checks the Epic file importer against real data. Upload:

1. Your own export — either the `Vesting.xlsx` from **Import / Export** or a dashboard **holdings report** (see below), and
2. **Data for Stock Workbook** and/or the **Stock Loan Statement** from Eureka, **from the same date**.

**Match the dates.** Eureka documents are issued periodically, so the copy you have is usually months old, while an export is of today. Set the **as of** date on the Import / Export export to the statement date and the export leaves out grants, loans and prices dated after it — otherwise everything drawn in between reads as a difference. A grant is dated by its exercise date, a price by its effective date, a sale or payment by the day it happened; loans carry only the year they were drawn, so they are filtered by year.

Either export works as a baseline. The `Vesting.xlsx` is the full dataset. The dashboard holdings report is a formatted position statement rather than a dataset — it carries no loan numbers, no vesting schedule, and one share price instead of a history — so the report says once what it could not compare instead of listing those as differences on every row.

The importer runs against the Eureka files alone, and the result is diffed field by field against the export. Every difference is listed with the id of the rule that produced the value, so the report reads as "rule `G3` reads the cost basis wrong" rather than "the import is wrong". Download it as Markdown and hand it back as a bug report. Every id is explained in [`backend/app/epic_import/RULES.md`](../backend/app/epic_import/RULES.md) — what it reads, what it produces, when it fires and whether it blocks.

![A completed import diagnostics comparison: the derived grant, loan and price counts, a field-by-field difference table where every row names its rule id, and the findings the files themselves raised](../screenshots/import-diagnostics-light-mobile.png)

The page is read-only — it never touches the database, and it only ever reads the three files in the request, which is what makes it safe to run against a production export. It compares against the uploaded export, not against any stored user data, so it exposes no financial data the uploader did not already provide.

### Email Lookup

The **Email Lookup** tool searches any email address across all relevant systems in one place:

- Account status (registered? name? user ID?)
- Email notification status — enabled/disabled, with a re-enable action
- Invitation opt-out status — with a clear action
- Blocked-from-receiving status — with an unblock action
- Sending-blocked status — with an unblock action
- Invitation sent/received counts

Works for non-users too — useful for clearing opt-outs set by people who received an invitation email but never created an account.

### Signed-out sessions

Signing a user out on one device ends that session on the server: the session's lineage is recorded in the `invalidated_sessions` table and refused wherever it is presented afterwards, so a background refresh already under way in another tab of the same browser cannot restore it. Sessions on other devices are separate lineages and stay signed in; "sign out everywhere" remains the account-wide control.

Retention is expiry-based, by the owner's decision (December 2026) as the approved alternative to a hard per-account row ceiling. A record lives only until the session it kills would have expired anyway, at most 90 days after that session began. Expired records are removed automatically: opportunistically when the same user signs out again, and globally by the nightly maintenance cleanup, which logs how many records it removed. A live record is never deleted early to make room — that would resurrect the session it ended. The registered review figure is 500 live records per account, which corresponds to 500 distinct sign-ins inside one 90-day window.

## Blocked Email System

Blocked emails are checked at login time (case-insensitive). A blocked user cannot log in or create a new account. The blocklist is managed via the admin panel.

Addresses land on the blocklist only when an admin adds them there. Delivery bounces and spam complaints are **not** fed in automatically: the email provider (Resend) offers a webhook for those events, and wiring it up was considered and deliberately deferred (December 2026). Epic Stocks may still attempt to send mail to a bounced or complaining address. Resend may independently suppress delivery.

Admins also cannot intervene in an ordinary user's session: there is no force sign-out and no session revocation for real accounts, and that is out of scope by decision (December 2026). Session reset and revocation exist only for internal test users and reviewer credentials, whose sessions are fixtures rather than people's.

---

#### Outgoing email sender

Open **Site Admin → System Health → Email sender** on the environment you want to edit. Set its display name and From address and save. The next outgoing Resend email uses the saved sender without a deploy. Staging and production can use the same verified Resend domain with different addresses, such as `noreply-staging@epic-stocks.com` and `noreply@epic-stocks.com`. Keep the Resend API key in Actions secrets.

The environment's admin MCP can read the active sender with `admin_email_sender`. Use `admin_request_email_sender` to request a change, then approve it in Site Admin → AI Connections or with `admin_approve_request` and the one-time push code.

![Email sender settings in Site Admin on mobile](../screenshots/admin-email-sender-light-mobile.png)

### Send an email announcement

Open **Site Admin → Email users**, write a subject and plain-text message, and choose all eligible users or one eligible user. Eligibility requires email notifications and system-wide notices to be on. **Preview email** saves the exact message and recipient snapshot. **Send me a test** goes only to your address. **Approve and send** queues the preview for the scheduled job, which runs every 15 minutes. Staging permits tests to the admin’s address only.

Through Admin MCP, draft with `admin_draft_email_announcement` and optionally send yourself a test. With the **Operate Site Admin and Content Admin directly** OAuth permission, review the subject, message, From address, and audience in chat. After you explicitly approve that preview, the assistant calls `admin_confirm_email_announcement` with `confirm: true` and the preview's `send_round` as `expected_round`. The send is queued without a push code. Check the counts with `admin_get_email_announcement`.

Limited `admin:write` connections can use `admin_request_email_announcement` and approve with `admin_approve_request` and a push code or in Site Admin → AI Connections.

To retry via MCP, read the announcement again, review the failed count, and approve the retry. Pass the current `send_round` as `expected_round` with `retry: true`. The approval applies to that round of failed deliveries.

Delivery rechecks consent and skips users who changed addresses, opted out, were blocked, or deleted their accounts after preview. Accepted means the email provider accepted a message. A retry can queue known failed deliveries, while deliveries with unknown acceptance are reported separately to avoid sending duplicate mail.

![Email announcement preview on mobile](../screenshots/admin-email-announcement-light-mobile.png)

Approving the preview queues the send for the next scheduled run (the page confirms with an “Email queued for the next scheduled run.” notice); the same section becomes the **Delivery status** with the per-state counts:

![A queued announcement's delivery status on mobile](../screenshots/admin-email-announcement-queued-light-mobile.png)

![System-wide notices under Notifications](../screenshots/system-wide-notices-light-mobile.png)

![Unsubscribe choices from a system-wide notice](../screenshots/system-wide-notice-unsubscribe-light-mobile.png)

[Unsubscribe choices in dark mode](../screenshots/system-wide-notice-unsubscribe-dark-mobile.png)

### Product usage and signup cohorts

Call `admin_product_usage` with `admin:read` (or GET `/api/admin/product-usage?days=30` in a site-admin session). The report includes daily-total preview and demo signals, legacy preview request totals and linked opt-in import cohorts. Compare usable previews, format and reconciliation failures, save intent, and confirmed data saves. Use the opt-in trial counts to distinguish new-account saves from existing-account saves. Page opens and import requests can count again after reloads or retries. The browser attributes confirmed writes to the preview. Use the linked opt-in cohort for verified signup conversion.

The report counts distinct accounts and distinct days with results or meaningful interactions in the dashboard, vesting timeline, loans, exit or sale, retirement, planned expenses, compensation and account MCP. Signup cohorts show eligible, no observed result, one observed day and repeat use on different UTC days through day 7 and day 30. Only complete follow-up windows and full post-release signup days count. The report excludes site admins, reviewers and synthetic/internal test accounts from signed-in adoption. For small cohorts, review the counts and sample size before interpreting changes. To distinguish satisfied one-time users from people who got stuck, ask what they came to figure out and whether the result helped.

`backend/app/product_usage.py` aggregates the counts. `backend/app/routers/product_usage.py` accepts allowlisted browser signals and provides the admin read endpoint. `frontend/src/app/productUsage.ts` sends best-effort events. Account-day markers expire after 90 days, are deleted with the account, and are excluded from off-site backup data. Unlinked counters expire after 180 days. Both respect Do Not Track and Global Privacy Control. The existing linked import funnel remains opt-in.

The admin MCP exposes `admin_onboarding_funnel` (aggregates and recommended actions), `admin_pause_onboarding`, `admin_cleanup_onboarding`, and `admin_request_resume_onboarding`. Pause/cleanup preview unless confirmed; pause removes temporary keys while preserving aggregates. Resuming collection through MCP requires the existing human approval flow; it cannot override individual opt-out or DNT. Browser admins also have explicit confirmation controls. All changes use the admin action journal.

![Onboarding attempt report](../screenshots/onboarding-funnel-light-mobile.png)

## Directory publication and fictional reviewers

Epic Stocks tracks records and models scenarios; it never executes a stock sale,
pays a loan or moves money.

Admins can provision independent fictional OpenAI and Anthropic review accounts
in **Admin → Directory reviewer accounts**, with established, early-career,
exit-planning or empty datasets. Generated passwords are shown once; save them
privately. Rotation/extension invalidates sessions and AI connections, so it
asks for confirmation first, in both the reviewer list and the internal test
user list: opening the prompt changes nothing, cancelling changes nothing, and
confirming issues the new password once. If the list cannot be reloaded after
a rotation, the new password stays on screen and the error says so; reload the
list instead of rotating again. Resets,
revocation and deletion require confirmation. The admin MCP exposes the same
management; widening access follows the existing human approval queue.
[Architecture and secure operating instructions](DIRECTORY_REVIEWERS.md).
No reviewer identities or credentials are created automatically on deployment.
Sign-in audits use separate bounded daily counters (90-day retention), so
anonymous attempts cannot evict administrator management history.

New implementation locations: `scaffold/reviewers.py` (restricted identities),
`scaffold/routers/reviewers.py` (separate login/admin API),
`services/reviewer_fixtures.py` (application-supplied existing fixture seeder),
`ReviewerAccount` model and Alembic migration. No new production environment
variables. For local screenshot/E2E runs, optional `SCREENSHOT_BACKEND_PORT`
(default 8000) selects the temporary backend and `VITE_BACKEND_ORIGIN` selects
Vite's proxy target; use port 8100 where port 8000 is reserved. Optional
`E2E_BACKEND_PORT` changes the Docker E2E host binding (default 8000).

![Fictional reviewer sign-in](../screenshots/directory-reviewer-login-light-mobile.png)
![Reviewer administration](../screenshots/directory-reviewer-admin-light-mobile.png)
![The rotation confirmation for a fictional reviewer account](../screenshots/admin-reviewer-rotate-confirm-light-mobile.png)

[Confirm fictional reviewer reset (light)](../screenshots/reviewer-reset-confirm-light-mobile.png) · [Dark mode](../screenshots/reviewer-reset-confirm-dark-mobile.png)

## Internal test users

Reviewer accounts belong to external directory reviewers; they are the
wrong vehicle for the operator's own validation. Admins can provision a
separate kind of fictional account in **Admin → Internal test users**: an
operator signs in at `/test-user-login` under a stated purpose label and
runs production-shaped workflows — export, import, AI-connection
authorize/revoke, account deletion — against fictional data only, then
retires the account. Test users live in their own tables
(`internal_test_accounts`, `internal_test_login_audit`), their own sign-in
page and their own admin list, are excluded from user lists and metrics,
cannot administer, share, or receive notifications or email, and expire
and revoke like reviewer accounts; provisioning, rotation, reset,
revocation and deletion are journaled through the admin action journal.
The admin MCP exposes the same management (`admin_list_test_users`,
`admin_request_test_user_access`, `admin_reset_test_user`,
`admin_revoke_test_user`, `admin_delete_test_user`); widening access
follows the existing human approval queue.
Implementation: `scaffold/test_users.py`,
`scaffold/routers/test_users.py`, the `InternalTestAccount` model and its
Alembic migration. No new production environment variables.

![Internal test user sign-in](../screenshots/internal-test-user-login-light-mobile.png)
![Internal test user administration](../screenshots/internal-test-user-admin-light-mobile.png)

![A fictional internal test account with revocation read back from the server; its generated login is masked](../screenshots/internal-test-user-revoked-light-mobile.png)

### Manage fictional staging fixtures (staging only)

An authorized site admin who explicitly selects **Staging test account access**
can also manage registered fictional equity fixtures created by other connections,
without accessing the real account or borrowing another assistant's session.
Ordinary User MCP connections remain isolated.

- Call `admin_list_staging_fixtures` with kind `workspace` (User MCP and
  browser demo), `internal` (including shared PR fixtures), or `directory`
  (directory reviewer fixtures). Follow `next_after_id` to page; use an
  active fixture's kind, fixture ID and generation to identify it.
- Call `admin_read_staging_fixture` with those three fields and section
  `grants`, `loans`, `prices`, `sales`, `loan_payments` or
  `interest_checkpoints`. Read the record versions before editing.
- Call `admin_change_staging_fixture` with the same target and the normal
  equity change set. Preview without a confirmation, verify the target and
  proposed changes, then apply with the returned confirmation and read back
  the result. A stale generation or invalid fixture is refused. The admin
  journal records the fixture reference and outcome, not financial values.

This is only available through the staging Admin MCP with explicitly selected
staging test access and a live site-admin identity. Production and real accounts
are excluded; no browser credential or alternate User MCP session is issued.
The existing fixture lifecycle and independent PR review process remain intact.

### Independent agent browser review (staging only)

On the staging admin OAuth consent screen, select **Staging test account
access** to prepare and sign in to fictional PR test accounts. This permission
can be selected by itself or alongside ordinary admin permissions. Neither
implies the other. There is no assistant identity or reviewer-role selection.
Older named staging review grants no longer authorize test access: reconnect
and select the new permission explicitly. Disconnect a connection to revoke
its paired browser sessions.

![Staging test account consent](../screenshots/staging-admin-review-consent-light-mobile.png)

1. The implementer opens a staging feature PR, identifies all implementers
   in its body and labels, and calls `admin_prepare_review_account` with its
   number, exact head SHA and fictional scenario. This creates one shared
   fictional internal account for the PR, expiring after seven days. Any
   connection with test access can reuse that fixture.
2. In a separate signed-out native browser, open
   [the staging pairing page](https://staging.epic-stocks.com/staging-review-login).
   Pass its public pairing ID, account ID and exact PR head to
   `admin_pair_review_browser`. Continue in that browser.
   The server gives the browser its own HttpOnly session, expiring within one
   hour. No password, sign-in link, or session cookie is returned to the AI.
3. Record the account ID, scenario, fixture changes, expected result, tested
   build and screenshots in the PR. The independent reviewer claims the PR
   according to the review policy, opens their own browser pairing page, and
   calls the same tool with their authorized testing connection. The PR number
   and head are test-evidence identifiers, not authorization rules. Review
   claims, independent authorship and exact-head approval remain enforced in
   GitHub according to the review policy, not by staging sign-in.
4. Pairings expire in five minutes and are single-use. Account reset,
   revocation, deletion and grant revocation invalidate sessions. Operators
   can manage expired or finished accounts using the existing internal
   test-user controls. Ordinary staging demo accounts remain separate.
   Production does not expose these tools, permissions or login page.

Native browsers use the existing Cloudflare protections; no general bot
bypass or shared browser runner is needed. If the live edge challenges a
reviewer's browser, record the failure rather than modifying production
rules. The receipt reports the running API build, which is not necessarily
the feature PR head. Repeat the affected smoke on the deployed staging build
before promotion when the feature requires it.

![Staging browser pairing, mobile](../screenshots/staging-review-pair-light-mobile.png)
[Dark mode](../screenshots/staging-review-pair-dark-mobile.png)
