# Independent database readiness alerts

The Cloudflare Worker checks the canonical Epic Stocks HTTP route every two minutes from outside Railway. It requires HTTP 200 and a JSON response with both `status: ok` and `check: database`. A timeout, redirect, oversized response, or liveness-only response counts as a failed check. Two consecutive samples trigger one outage or recovery email, usually within four minutes of the change. Duplicate or out-of-order scheduled events do not count as new samples.

Each environment uses its own Worker, SQLite-backed Durable Object and mail configuration. The object keeps only the last observation and one pending delivery, with no account data. It retries uncertain email deliveries with the same Resend idempotency key. The Worker logs an error if it cannot send and expires an undelivered transition before Resend’s 24-hour idempotency window ends. Inspect failed Worker invocations when troubleshooting missed notifications. There are no public Worker routes.

## Validate and deploy

1. Run `node --test ops/uptime-monitor/worker.test.mjs` from the repository root. The drill checks the public response contract with a loopback server and passes the scheduled handler through the durable state machine and a synthetic mail provider. It delivers one simulated outage and recovery email.
2. From this directory, run `npx wrangler@4.177.0 deploy --env staging --dry-run` to check the bundle and bindings. Confirm the chosen account has enough Workers, Durable Objects and mail quota before activation. Leave the scheduled trigger and namespace in this config.
3. After review, use the existing verified Epic Stocks sender with a separate domain-restricted Resend sending key. Configure `RESEND_API_KEY`, `ALERT_FROM` and `ALERT_TO` separately for the staging Worker through secret entry. Stage with a designated test inbox. Keep address and key values out of the repository and logs.
4. Deploy the reviewed staging configuration. Verify the scheduled invocations reach the canonical staging endpoint. In a disposable drill copy, point the probe at a fictional endpoint that can deliberately return 503 and then the healthy JSON. Confirm the intended transport accepts exactly one message per transition and the test inbox receives both. Remove the drill copy after the test. Keep the live staging database online during the drill.
5. After Rahul’s production activation approval, use the separate production environment, a dedicated sending credential and the approved on-call recipient. Verify a healthy scheduled invocation and confirm that the production Worker has no public route. Check the staged and deployed versions match the reviewed commit.

If rollout needs to stop, remove the affected Worker’s cron trigger first. Leave its state and the other environment alone while diagnosing the incident. Restore the trigger through the reviewed deployment once the problem is resolved.

Backup and scheduler freshness, PITR archive freshness, and storage capacity are tracked separately under [issue #1203](https://github.com/rahulshahepic/epic-stocks/issues/1203).
