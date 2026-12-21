# Admin and MCP backup recovery acceptance

This checklist tracks the implementation in [#820](https://github.com/rahulshahepic/epic-stocks/issues/820). The existing [scratch restore procedure](../OPERATIONS.md#test-restore-in-a-codespace-phone-friendly) remains available during implementation.

## Operator workflows

- [ ] Site Admin and the Admin MCP card let an authorized operator choose an exact backup run. Both show the environment, selected run, progress, and final result.
- [ ] Test restore starts an isolated restore and verifies that recovered application data can be opened. The live application and database remain in service.
- [ ] Recover uses the same isolated verification before requesting a separate owner confirmation for cutover. A failed cutover leaves a verified rollback path.
- [ ] The operator enters the offline identity through the recovery UI. The MCP model never receives it. Requests, status, audit records, and logs expose no private key or recovered financial data.
- [ ] Reapply independently retained deletion tombstones before cutover. Exercise a simulated lost host and refuse cutover when the deletion record cannot be verified.
- [ ] Demonstrate that the next ordinary deployment preserves the recovered key configuration.

## Verification before promotion

- [ ] Exercise both entry points with fictional staging backups and verify the status reports the actual worker result.
- [ ] Verify refusal for unauthorized accounts, wrong environment or backup, expired or reused key submission, missing or corrupt backup, and failed candidate verification.
- [ ] Exercise a healthy cutover and forced rollback in controlled staging. Capture the exact build and sanitized evidence.
- [ ] Run unit, integration, browser, and accessibility checks. Capture the operator workflow for the Admin guide.

## Rollout and verification

The host stores a verified candidate for 30 minutes. In **Recover backup** on GitHub Actions, Rahul chooses the environment branch and supplies the candidate ID. Production also requires the existing GitHub environment approval. Until the candidate verifies, the site stays available. The workflow then pauses application writers, reapplies the independent deletion ledger, switches databases, and opens the recovered master key through the running application. If health or key verification fails before traffic returns, it restores the prior database and credentials. A stopped workflow can be resumed with the same candidate ID to complete rollback or finalize an already committed switch.

For each environment, provision a dedicated private Cloudflare R2 ledger bucket with an indefinite lock over the environment/epoch prefix. Use a bucket-scoped token distinct from the backup token, with object read/write permissions. Set the GitHub environment variables `RECOVERY_LEDGER_EPOCH` (32 lowercase hex characters, stable for that environment), `RECOVERY_LEDGER_ACCOUNT_ID`, `RECOVERY_LEDGER_BUCKET`, and secrets `RECOVERY_LEDGER_ACCESS_KEY_ID` and `RECOVERY_LEDGER_SECRET_ACCESS_KEY`. The application sees only the epoch and a restricted local socket. The host verifies R2's object lock and records authorized erasure intents before database commit. An intent already retained off-host is honored during recovery even if its original SQL transaction failed. An unavailable ledger causes enrolled account deletions to return a retryable 503.

A replacement host can use a fresh bootstrap key if the original GitHub key is unavailable. The recovered backup supplies the original data key during cutover. Take a new backup with the guarded app after enrollment. The independent ledger must contain that exact manifest anchor. Pre-enrollment backups remain eligible for Test restore. Do not roll an enrolled host back to a release that predates the ledger guard. Use the normal Deploy workflow after recovery. It reads the persisted recovered key and uses the GitHub key only for first-time provisioning.

Regenerate the fictional mobile card capture from `frontend/` with `RECOVERY_CARD_CAPTURE=1 npx playwright test e2e/admin-recovery-card.spec.ts --project=main`.
