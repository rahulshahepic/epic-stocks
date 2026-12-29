# Admin and MCP backup recovery acceptance

This checklist tracks the original VPS implementation in [#820](https://github.com/rahulshahepic/epic-stocks/issues/820). Staging and production now serve from Railway. The legacy host-based card, `Recover backup` handoff and host restoration procedure below are not a demonstrated Railway-origin recovery path. Follow [Railway backup and recovery operations](../OPERATIONS.md#6-backups); an isolated Railway-origin recovery and provider-independent cutover remain acceptance items in [#1136](https://github.com/rahulshahepic/epic-stocks/issues/1136). Do not reopen the stale VPS database.

## Test boundary and evidence

All recovery drills, induced failure, and restore testing use isolated scratch
or staging environments with fictional data. Never perform a recovery drill
against production. An actual production incident follows the separate owner's
approval process; a normal production deploy may be checked read-only.

- The [scratch rollback and restore](https://github.com/rahulshahepic/epic-stocks/issues/820#issuecomment-7912011441)
  verified a code-only rollback in 31.1 seconds and a fictional guarded
  cutover/forced failure. The disposable runner additionally distinguishes
  the former live database from the candidate using a post-backup fictional
  account: it must survive rollback and disappear after recovery.
- The [deployed staging Admin MCP test](https://github.com/rahulshahepic/epic-stocks/issues/820#issuecomment-7934730683)
  completed an isolated restore through the masked card.
- The [controlled staging restore read-back](https://github.com/rahulshahepic/epic-stocks/issues/820#issuecomment-7948684852)
  verified the restored fictional fixture and absence of a post-backup price
  marker. This is not a byte-for-byte whole database comparison.
- For Site Admin, the browser test in `frontend/e2e/admin-backups.spec.ts`
  exercises the masked test flow, keyboard order, status/error roles, and axe
  across light and dark themes; the MCP card has separate browser coverage.
  Automated accessibility assertions are not a substitute for a deployed
  manual screen-reader check.
- After the next ordinary staging backup, read Admin/MCP backup status for
  the exact successful run. `last_success_ledger_anchored` is true only when
  the host successfully wrote and verified the immutable anchor for that
  backup manifest before publishing it. False means no anchor was established;
  null means there is no applicable record. This flag is historical: check
  `last_result`, `last_success_run`, the current destination and freshness as
  well. A successful upload alone does not prove an anchor or recovery readiness.

## Operator workflows

- [ ] Site Admin and the Admin MCP card let an authorized operator choose an exact backup run. Both show the environment, selected run, progress, and final result.
- [ ] Test restore starts an isolated restore and verifies that recovered application data can be opened. The live application and database remain in service.
- [ ] Recover uses the same isolated verification before requesting a separate owner confirmation for cutover. A failed cutover leaves a verified rollback path. A successful cutover retains the replaced database until a separate owner-confirmed cleanup.
- [ ] The operator enters the offline identity through the recovery UI. The MCP model never receives it. Requests, status, audit records, and logs expose no private key or recovered financial data.
- [ ] Reapply independently retained deletion tombstones before cutover. Exercise a simulated lost host and refuse cutover when the deletion record cannot be verified.
- [ ] Demonstrate that the next ordinary deployment preserves the recovered key configuration.

## Verification before promotion

- [ ] Exercise both entry points with fictional staging backups and verify the status reports the actual worker result.
- [ ] Verify refusal for unauthorized accounts, wrong environment or backup, expired or reused key submission, missing or corrupt backup, and failed candidate verification.
- [ ] Exercise a healthy cutover and forced rollback in controlled staging. Capture the exact build and sanitized evidence.
- [ ] Run unit, integration, browser, and accessibility checks. Capture the operator workflow for the Admin guide.

## Fictional backup for deployed staging tests

After a trusted staging push, the **Recovery drill** workflow uses its isolated GitHub-hosted database and publishes a fictional backup once the scratch checks pass. It uses the staging GitHub environment's existing `BACKUP_R2_ACCOUNT_ID`, `BACKUP_BUCKET`, `BACKUP_AGE_RECIPIENT` (public key) and bucket-scoped credentials. Those destination settings must match the host's active staging backup destination. A missing public recipient skips publication. If publication or its read-back fails, the staging drill run fails even when its isolated recovery checks passed. The fixture lives under `recovery-fixtures/`, outside the ordinary backup inventory and retention namespace.

After the drill and Deploy succeed, open `admin_show_recovery` using the staging Admin MCP connection and confirm the deployed build. Select **Fictional test backup**, enter the corresponding offline identity in the masked field and submit **Test restore**. Verify the card reports **Isolated restore verified** for that exact run. Record the build, run and result, and check the card's keyboard and screen-reader behavior. If the option is absent, check the staging drill summary and confirm its configured destination matches the active staging destination. The app and worker reject a fictional backup for Prepare recovery or on production.

## Rollout and verification

The host stores a verified candidate for 30 minutes. In **Recover backup** on GitHub Actions, Rahul chooses the environment branch, leaves **operation** set to `recover`, and supplies the candidate ID. Production also requires the existing GitHub environment approval. Staging has no environment approval, but the workflow still requires both the initiating and re-running GitHub actor to be `rahulshahepic`; this is deliberate so an authorized agent can exercise the fictional staging drill. Until the candidate verifies, the site stays available. The workflow then pauses application writers, reapplies the independent deletion ledger, switches databases, and opens the recovered master key through the running application. If health or key verification fails before traffic returns, it restores the prior database and credentials. A stopped workflow can be resumed with the same candidate ID to complete rollback or finalize an already committed switch.

After a successful cutover the database that was live immediately beforehand remains on the same PostgreSQL host as `before_<candidate>`. It contains writes made after the selected backup and is intentionally kept for comparison or salvage; the recovery finalizer never drops it. Once Rahul has verified recovery and no longer needs that copy, run **Recover backup** again on the same branch with **operation** set to `cleanup` and the same candidate ID. Production cleanup goes through the production approval gate again. Cleanup can drop only the fixed database named in the host's retained-recovery record. It does not accept an arbitrary database name. This retained copy is not an off-site backup and consumes local disk until cleanup.

For each environment, provision a dedicated private Cloudflare R2 ledger bucket with an indefinite lock over the environment/epoch prefix. Use a bucket-scoped token distinct from the backup token, with object read/write permissions. Set the GitHub environment variables `RECOVERY_LEDGER_EPOCH` (32 lowercase hex characters, stable for that environment), `RECOVERY_LEDGER_ACCOUNT_ID`, `RECOVERY_LEDGER_BUCKET`, and secrets `RECOVERY_LEDGER_ACCESS_KEY_ID` and `RECOVERY_LEDGER_SECRET_ACCESS_KEY`. The application sees only the epoch and a restricted local socket. The host verifies R2's object lock and records authorized erasure intents before database commit. An intent already retained off-host is honored during recovery even if its original SQL transaction failed. An unavailable ledger causes enrolled account deletions to return a retryable 503.

The ledger inventory is intentionally bounded by the validated 256 KiB tombstone document and by a 4,096-object enumeration ceiling. Monitor deletion-object count before that ceiling. Epoch rotation is not an ordinary variable edit: it needs a new locked prefix, a fresh complete snapshot of every still-relevant deletion intent, and a newly anchored backup before the old epoch can be retired. The deploy guard refuses an unplanned epoch change. Treat rotation as a separately reviewed recovery migration rather than weakening the bound.

The recovered database also contains the scheduled-job completion markers from the selected backup. Before approving a recovery, expect notifications or the admin digest completed after that run to be eligible again; pause external delivery providers if duplicate delivery would be harmful, and verify the markers after cutover before re-enabling them. Recovery deliberately does not copy rows from the replaced database into the candidate automatically.

A replacement host can use a fresh bootstrap key if the original GitHub key is unavailable. The recovered backup supplies the original data key during cutover. Take a new backup with the guarded app after enrollment. The independent ledger must contain that exact manifest anchor. Pre-enrollment backups remain eligible for Test restore. Do not roll an enrolled host back to a release that predates the ledger guard. Use the normal Deploy workflow after recovery. It reads the persisted recovered key and uses the GitHub key only for first-time provisioning.

Regenerate the fictional mobile card capture from `frontend/` with `RECOVERY_CARD_CAPTURE=1 npx playwright test e2e/admin-recovery-card.spec.ts --project=main`.
