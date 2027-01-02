# Independent database readiness alerts

The Cloudflare Worker checks the canonical Epic Stocks HTTP route every two minutes from outside Railway. It requires HTTP 200 and a JSON response with both `status: ok` and `check: database`. A timeout, redirect, oversized response, or liveness-only response counts as a failed check. Two consecutive samples trigger one outage or recovery email, usually within four minutes of the change. Duplicate or out-of-order scheduled events do not count as new samples.

Each environment uses its own Worker, SQLite-backed Durable Objects and mail configuration. Each signal has its own state and pending delivery, with no account data. Both the readiness probe and mail requests identify the monitor as `EpicStocksReadinessMonitor/1.0`. It retries uncertain email deliveries with the same Resend idempotency key. The Worker attempts a pending delivery before the next check for that signal, so repeated mail failures pause that check. Undelivered transitions expire after 23 hours, before Resend’s 24-hour idempotency window ends. If an outage continues after its notice expires, the monitor resumes checking but sends no further outage mail for that incident. Inspect failed Worker invocations when troubleshooting missed notifications. There are no default public Worker routes.

## Validate and deploy

1. Run `node --test ops/uptime-monitor/worker.test.mjs` from the repository root. The drill checks the public response contract with a loopback server and passes the scheduled handler through the durable state machine and a synthetic mail provider. It delivers one simulated outage and recovery email.
2. From this directory, run `npx wrangler@4.177.0 deploy --env staging --dry-run` to check the bundle and bindings. Confirm the chosen account has enough Workers, Durable Objects and mail quota before activation. Leave the scheduled trigger and namespace in this config.
3. After review, use the existing verified Epic Stocks sender with a separate domain-restricted Resend sending key. Configure `RESEND_API_KEY`, `ALERT_FROM` and `ALERT_TO` separately for the staging Worker through secret entry. Stage with a designated test inbox. Keep address and key values out of the repository and logs.
4. Deploy the reviewed staging configuration. Verify the scheduled invocations reach the canonical staging endpoint. In a disposable drill copy, point the probe at a fictional endpoint that can deliberately return 503 and then the healthy JSON. Confirm the intended transport accepts exactly one message per transition and the test inbox receives both. Remove the drill copy after the test. Keep the live staging database online during the drill.
5. After Rahul’s production activation approval, use the separate production environment, a dedicated sending credential and the approved on-call recipient. Verify a healthy scheduled invocation and confirm that the production Worker has no public route. Check the staged and deployed versions match the reviewed commit.

If rollout needs to stop, remove the affected Worker’s cron trigger first. Leave its state and the other environment alone while diagnosing the incident. Restore the trigger through the reviewed deployment once the problem is resolved.

## Scheduler and off-site backup freshness

The Railway scheduler sends a signed timestamp after a successful runner completion. The backup worker sends a separate timestamp after the independent ledger acknowledges the anchor and the completed manifest is published. A send failure leaves the job or backup outcome intact. The Cloudflare cron evaluates the last accepted timestamp independently of both producers and the Epic Stocks web app.

- Scheduler successes run every 15 minutes. Two consecutive checks beyond 35 minutes without a success trigger an alert.
- Anchored backups are due daily at 02:20 UTC. Two consecutive checks beyond 26 hours without an anchored success trigger an alert. A fresh receipt and two healthy checks trigger a recovery email for that signal.
- An enabled signal with no prior receipt gets one full grace period starting at its first scheduled check. Signed requests are scoped to an environment and signal. The Worker accepts no account data or status reads; duplicate or older timestamps do not extend a deadline.

After review, enroll staging first. Use the existing staging monitor Worker and map only its reserved `staging-status-signals.epic-stocks.com` hostname to that Worker. Verify hostname ownership and that it has no existing service before binding it. Keep the Worker’s development and preview URLs disabled. Set separate random 32-byte hex secrets `HEARTBEAT_SCHEDULER_KEY` and `HEARTBEAT_BACKUP_KEY` on the Worker and the respective enrolled Railway producers only. A secret enables its corresponding check. The producer uses HTTPS and sends a single authenticated timestamp to the matching `POST /v1/heartbeat/{signal}` endpoint. Other routes return 404. Use distinct secrets and the separate `status-signals.epic-stocks.com` host after owner-approved production activation.

Run a hosted drill with fictional producers and the staging test inbox. Verify each stale signal sends one alert, repeats keep the email count stable, and a fresh receipt sends one recovery. Verify unauthenticated and cross-environment requests receive no acceptance. For rollback, remove the affected signal secret from the monitor to suspend its check, then remove its producer secret. Keep the database readiness monitor scheduled.

PITR archive freshness and storage capacity remain under [issue #1203](https://github.com/rahulshahepic/epic-stocks/issues/1203).
