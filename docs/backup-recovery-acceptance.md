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
