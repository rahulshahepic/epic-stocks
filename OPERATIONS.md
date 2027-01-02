# Operations Guide

This document covers deployment, security hardening, monitoring, and incident response.

## Active hosted architecture (since December 27, 2026)

Both production (`epic-stocks.com`) and staging (`staging.epic-stocks.com`) serve from **Railway**. The canonical Cloudflare hostnames and OAuth/MCP issuers did not change. Each environment has its own private services and credentials.

| Component | Active hosted implementation |
|---|---|
| Public traffic | Cloudflare DNS, WAF and HTTPS → authenticated private Cloudflare Tunnel → Railway web service; no public Railway origin needed |
| Application | Railway web; application middleware enforces origin proof, security/cache headers and request bounds |
| Data | Private PostgreSQL 18 and private, memory-only Redis cache |
| Database migrations | Dedicated Railway web pre-deploy command, never concurrent replica startup |
| Scheduled jobs | Dedicated Railway cron every 15 minutes, one scheduler owner per environment |
| Backup and erasure ledger | Private Railway workers; separate scoped Cloudflare R2 backup and locked deletion-ledger storage |
| Deployment | GitHub Actions exact-commit deploy; independent review, staging tests, Rahul-only production approval |
| Monitoring | Railway deployment/logs/metrics, Admin Deployment heartbeat, Backups receipt, canonical health |

Hetzner remains an **isolated legacy migration/recovery source**, not a live writer or normal deploy target. Do not restart its web app or timers, switch DNS back, or treat its database as current. VPS, Caddy, systemd and SSH instructions below are retained for legacy recovery or independent VPS self-hosting only; do not apply them to the Railway services. Production now has two configured web replicas in the same region; isolation/failover acceptance and same-region PostgreSQL HA are tracked in [#1136](https://github.com/rahulshahepic/epic-stocks/issues/1136); confirm live topology rather than assuming HA is complete. Final legacy retirement and provider-independent restore acceptance are also tracked there.

## Operator quick links

- [Routine staging deployment](#railway-staging-deploy-during-the-migration) and [production deployment](#routine-production-deploy-after-railway-cutover)
- [Origin protection](#railway-staging-http-and-origin-parity) and [production origin configuration](#railway-production-candidate-pre-cutover-1136)
- [Scheduled jobs](#daily-jobs), [diagnostics](#diagnostic-sources-and-staging-smoke-test), [backups and recovery](#6-backups), [incident response](#7-runbook)

---

## 1. Edge Protection (Infrastructure — not in this repo)

> This must be configured by whoever operates the deployment. Self-hosters should follow these steps.

The active deployment uses Cloudflare in front of Railway through private tunnels, with origin authentication at the application and explicit Cloudflare rules. See the [Railway origin policy](#railway-staging-http-and-origin-parity) and the [production configuration](#railway-production-candidate-pre-cutover-1136). The following firewall and Caddy instructions apply only to independent VPS self-hosters; Railway does not use a Caddy server.

### Steps for self-hosters

1. Add your site to Cloudflare (free tier is sufficient), update nameservers at your registrar
2. Set SSL/TLS mode to **Full (Strict)** — Caddy provisions a Let's Encrypt cert; Cloudflare validates it end-to-end
3. Lock your VPS firewall to allow ports 80/443 **only from Cloudflare IP ranges**:
   - IPv4: https://www.cloudflare.com/ips-v4
   - IPv6: https://www.cloudflare.com/ips-v6
   - This prevents attackers from bypassing Cloudflare by hitting your origin IP directly
4. Set the GitHub Actions **variable** `CLIENT_IP_HEADER` to `CF-Connecting-IP`
   - Cloudflare sends this header with exactly the original caller's address
   - Step 3 is what makes it trustworthy: with the origin reachable only from
     Cloudflare, nobody else can set it. **Do not set this variable without step 3** —
     an exposed origin would let anyone forge an address and mint a fresh
     rate-limit bucket per request
   - The alternative is `TRUSTED_PROXY_HOPS=2` (Cloudflare + Caddy = two proxies).
     It works, but it is counted rather than named, and the default of `1` resolves
     every caller to a Cloudflare edge address instead — see below
5. Verify it, do not assume it: sign in as an admin and open
   `https://<your domain>/api/admin/client-ip`. `resolved_ip` must be the address you
   are actually browsing from (check against e.g. `curl ifconfig.me`) and
   `looks_correct` must be `true`. If it shows a Cloudflare address, every anonymous
   rate limit in the app is keyed on the edge rather than the caller, which collapses
   all visitors in a region into one shared bucket

> **Self-hosting without Cloudflare?** The app has no general request-rate limiting beyond the admin test-notify cap. Add Caddy's [`rate_limit` directive](https://caddyserver.com/docs/caddyfile/directives/rate_limit) or `slowapi` FastAPI middleware before exposing to the internet.

### Cloudflare's AI-bot blocking breaks AI connectors

Cloudflare can challenge AI agents — including OpenAI's `ChatGPT-User` — with a
**403 before the request reaches the origin**. This deployment has two custom
WAF rules: `Bots MCP` skips Bot Fight Mode and UA blocking for connector paths,
while `No bots on non mcp` challenges bot traffic outside those paths. Both
rules must use the same path expression. A Skip rule that only skips Bot Fight
Mode does **not** bypass a later custom challenge rule. The symptom is:

> Error creating connector — Dynamic client registration failed: registration
> endpoint returned 403

Nothing in the application logs shows it, because nothing reaches the
application. Confirm it from any machine:

```bash
# A challenge is a Cloudflare HTML 403 with cf-mitigated: challenge.
# Invalid metadata avoids registering a probe client; an app response is JSON 400.
curl -i -X POST https://<your domain>/admin-oauth/register \
  -H 'Content-Type: application/json' \
  -A 'ChatGPT-User/1.0; +https://openai.com/bot' \
  -d '{}'
```

**Fix — Cloudflare dashboard → Security → WAF → Custom rules.** Keep the
existing `Bots MCP` Skip rule before `No bots on non mcp`. Set the Skip rule's
expression to the following; its action skips **Bot Fight Mode**
(`http_request_sbfm`) and **UA blocking** (`uaBlock`):

```text
(http.request.uri.path in {"/mcp" "/admin-mcp" "/.well-known/oauth-protected-resource" "/.well-known/oauth-protected-resource/mcp" "/.well-known/oauth-protected-resource/admin-mcp" "/.well-known/oauth-authorization-server" "/.well-known/oauth-authorization-server/mcp" "/.well-known/oauth-authorization-server/admin-mcp" "/.well-known/oauth-authorization-server/admin-oauth"}) or starts_with(http.request.uri.path, "/oauth/") or starts_with(http.request.uri.path, "/admin-oauth/")
```

Edit `No bots on non mcp` as well: its expression must be **not (the same
allowed-path expression)**, joined with its existing bot-detection condition.
Preserve its `managed_challenge` action. Do not put `"/admin-oauth/*"` in the
path set: the asterisk there is literal, so it will never match OAuth routes.
For this deployment, the complete challenge expression is:

```text
not ((http.request.uri.path in {"/mcp" "/admin-mcp" "/.well-known/oauth-protected-resource" "/.well-known/oauth-protected-resource/mcp" "/.well-known/oauth-protected-resource/admin-mcp" "/.well-known/oauth-authorization-server" "/.well-known/oauth-authorization-server/mcp" "/.well-known/oauth-authorization-server/admin-mcp" "/.well-known/oauth-authorization-server/admin-oauth"}) or starts_with(http.request.uri.path, "/oauth/") or starts_with(http.request.uri.path, "/admin-oauth/")) and (cf.client.bot or len(http.user_agent) == 0 or (not http.request.headers["accept"][0] contains "text/html" and http.request.uri.path eq "/"))
```

For a new deployment without these two rules, create the Skip rule and either
exclude these paths from any custom challenge rule or have the Skip action
also skip **all remaining custom rules**. Keep other security protections
unless you have verified that they block the connector.

Scope it to those paths and no further. The rest of the site keeps its AI-bot
blocking, and the paths being opened are ones designed to face unauthenticated
callers: `/oauth/register` is anonymous by necessity (it is what lets Claude on
a phone connect), `/oauth/token` and `/admin-oauth/token` require PKCE, and both MCP endpoints require a connector
token. Their own bounds are described in the [AI Connections administration guide](docs/administration.md#ai-connections-admin).

The current rules are zone-wide, so they cover both hostnames; deploy the
admin MCP to production before connecting its production URL. On a phone,
open Cloudflare → Security → WAF → Custom rules, edit **both** rules, save,
then create each diagnostic connection from the downloads in Admin → AI Connections.
Verify staging: unauthenticated `GET /admin-mcp` returns JSON 405, POST
`/admin-mcp` returns 401 with admin resource metadata, the two admin
`/.well-known/` discovery URLs return 200, and invalid POST
`/admin-oauth/register` returns JSON 400. A Cloudflare HTML 403 means the
request never reached the app; inspect its Ray ID in Security Events.

### Add the admin diagnostic connections

1. On staging, open **Admin → AI Connections** on your phone. Check that
   **Allow AI connections** and the provider you will use are enabled.
2. Tap **Download admin MCP** on staging. On a phone,
   open ChatGPT's [Plugins web page](https://chatgpt.com/plugins) and use
   **+ → Upload plugin**, or Claude's **Customize → Plugins → Upload**. Select
   the ZIP from Files, review the connection, and proceed to sign-in. The
   package contains the exact endpoint; nobody needs to paste it.
3. Sign in to **staging** with an account listed in staging's `ADMIN_EMAIL`,
   approve the `admin:read` consent screen, and ask the newly named connector
   for `admin_deployment_status`. Confirm it reports `staging` and the expected
   API build. This completes the authenticated check that unauthenticated
   probes cannot perform.
4. Only **after the admin MCP is deployed to production**, open **production's Admin → AI Connections**, download its
   **admin MCP** ZIP and install it as a second plugin. Sign in to production and confirm its
   environment is `production`. The personal-data connector remains the
   separate production plugin downloaded from Settings → AI Connections.
5. Phone acceptance: confirm both hosts accept the combined ZIP, complete OAuth,
   discover only the intended tools and keep staging/production separate.
   A passing package-shape test alone does not establish host compatibility.

The [administration guide's AI Connections section](docs/administration.md#ai-connections-admin) describes
the diagnostic tools and how to revoke a connection.

If a deployment does **not** want AI connectors at all, the better lever is the
admin switch (Admin → AI Connections → *Allow AI connections*), which turns the
feature off in the app rather than leaving it half-reachable at the edge.

### Privacy page for self-hosters

The public browser privacy page (`/privacy`, content supplied by `frontend/src/app/AppProvider.tsx`) and server-readable policy (`/privacy-policy` and `/privacy.md`, sourced from `PRIVACY.md`) disclose Railway, Cloudflare (including R2), Porkbun, Resend, the former Hetzner hosting/retained migration copies, and configured identity/push providers. Update both sources and their version dates together whenever providers or data handling change. Self-hosters must disclose their own providers.

### Reference deployment status

Railway and Cloudflare tunnel origin protection are the reference setup. Verify exact canonical health and trusted client IP with the Admin endpoint; inspect tunnel readiness, WAF connector exceptions and absence of public web/connector domains in the corresponding environment. Do not change zone-wide TLS mode or open an origin to troubleshoot.

---

## 2. Application-Level Security (In this repo — applies to all deployments)

These are implemented in the codebase. Self-hosters get them automatically.

### Security headers (Caddyfile)

On Railway, `backend/scaffold/railway_http.py` enforces the HTTP policy in the application, including special OAuth/maintenance CSP and cache behavior. Caddy applies the equivalent policy only for VPS self-hosting.

All responses include:

| Header | Value |
|--------|-------|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' <OIDC-provider-origins>; frame-ancestors 'none'` — adjust `connect-src` to include your OIDC provider origins (e.g. `https://accounts.google.com`, `https://login.microsoftonline.com`). The Railway middleware or VPS Caddy configuration sets this policy; preserve the provider-specific consent exceptions. |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | `geolocation=(), camera=(), microphone=()` |

### Request body ceiling (Caddyfile + app)

Railway's application middleware enforces a global 16,000,000-byte request ceiling, including chunked requests. For legacy VPS/self-hosting, Caddy refuses any request body over **16 MB** (`request_body { max_size 16MB }`),
so an oversized upload is rejected at the edge and never reaches the app. If you
add an endpoint that legitimately accepts more, raise it in both `caddy/Caddyfile`
and `caddy/app.caddy`.

The app enforces its own, tighter ceiling per path in
`backend/scaffold/body_limit.py` — 1 MB for JSON endpoints, and the sum of the
files each multipart endpoint accepts. Both are needed: the proxy limit is where
a flood should die, and the app limit is the one that still applies to anything
that reaches the container directly. The app's ceiling is applied in the ASGI
layer, *before* the multipart parser spools anything, so an anonymous caller
cannot make the server write megabytes to disk on the way to a 401.

### Problem reports (`backend/scaffold/routers/reports.py`)

`POST /api/report` is unauthenticated by design — someone who cannot sign in must still be able to report it. What that costs, and what pays for it:

- Message capped at 2000 characters, client log at 8 KB, user agent at 400 — everything over the cap is truncated, not rejected.
- Two rate limits: **30 per 15 min per client IP** and **10 per 15 min per authenticated user**. Note that uvicorn runs without `--proxy-headers`, so behind Caddy `request.client.host` is the proxy for every request and the IP bucket is effectively global. That is why it is loose: an outage produces a burst of reports, and the limit must not silence it. The per-user limit is the precise one.
- The stored `ip_hash` is an HMAC, never the address, and behind a reverse proxy it is the proxy's address — it only distinguishes reporters on a directly-exposed deployment.
- Reports are stored in `user_reports`. Unlike `error_logs`, that table is **not** trimmed by the nightly job, so it grows with real usage — watch it in **Admin → Database Tables** and delete handled reports.
- Each report emails every address in `ADMIN_EMAIL` when email is configured. Sending is best-effort: a mailer failure is logged and never fails the submission.

### File upload hardening (`backend/app/routers/import_export.py`)

- Reject files larger than **5 MB** before parsing
- Validate **XLSX magic bytes** (`PK\x03\x04`) before passing to openpyxl
- Validate sheet structure and row data before committing anything to the database

### Error sanitization

- Unhandled exceptions are logged to the `error_logs` DB table (timestamp, path, method, error, traceback, user ID)
- Non-admin users receive a generic `"Internal server error"` — no stack traces leaked
- Admin users see full error detail in the response and in the admin dashboard Error Logs section

### Security test suite (`backend/tests/test_security.py`)

- JWT tampering: modified payload, bad signature, expired token all rejected (via session cookie — no Bearer token; signature verification via joserfc)
- IDOR: user A cannot read or modify user B's data
- File upload: oversized files and non-XLSX magic bytes rejected
- Admin endpoints: 403 for non-admin authenticated users

### Auth / XSS posture

The app uses the BFF (Backend For Frontend) session cookie pattern. The JWT never touches JavaScript: it is stored in an `HttpOnly; Secure; SameSite=Lax` cookie set by the backend at login. There is no Bearer token and no `localStorage` usage for auth. A successful XSS attack can make authenticated API calls within an active session (unavoidable with cookie auth) but cannot exfiltrate the credential for use from an external origin.

### Dependency auditing (CI)

The Test workflow runs directly on every PR and is called by Deploy on the
exact commit for pushes to `main` or `staging` and for manual Deploy runs. A
failed or cancelled test workflow blocks deployment. The production
environment approval follows successful tests. Dependency review remains a
PR-only check because it compares the proposed dependency changes.
- `npm audit --audit-level=high` on frontend dependencies
- `caddy validate` against the Caddyfile (catches syntax errors before deploy)
- E2E tests via Playwright (depends on backend + frontend passing)

`.github/workflows/security-audit.yml` runs `pip-audit` on Python dependencies weekly (Mondays 12:00 UTC) and on manual `workflow_dispatch`. It is intentionally off the PR hot path — a failure notifies via GitHub's standard scheduled-workflow email, it does not block merges.

`.github/workflows/branch-check.yml` enforces that PRs to `main` must originate from the `staging` branch.

---

## 3. SSH Hardening (Infrastructure — not in this repo)

> Legacy VPS/self-hosting only. Railway does not need public SSH or a manually managed server. Do not connect to or restart the held Hetzner origin for normal operations.

Port 22 is not behind Cloudflare (Cloudflare only proxies HTTP/S). The critical step is disabling password authentication so the only attack surface is a stolen SSH private key.

> A separate non-root deploy user is not worth the complexity here: any user that can run `docker` commands has effective root access (docker group = root equivalent). Disabling password auth is the real protection.

### Steps

1. Add your SSH public key to `~/.ssh/authorized_keys` on the server
2. Verify key-based login works **before** disabling password auth
3. Edit `/etc/ssh/sshd_config`:
   ```
   PasswordAuthentication no
   PermitRootLogin prohibit-password
   ```
4. Reload: `systemctl reload sshd`

### Reference deployment status

| Step | Status |
|------|--------|
| SSH key added, GitHub Actions deploys via key | ✅ Done |
| Password authentication disabled | ⚠️ Pending |

---

## 4. Deploy Pipeline (In this repo — applies to all deployments)

The deploy pipeline lives in `.github/workflows/deploy.yml` and runs on every push to `main` or `staging` (and on manual dispatch). `main` deploys production; every other ref deploys staging.

**Production deploys wait for approval.** The deploy job selects the `production` environment for `main` and `staging` for every other ref. The `production` environment must have **Required reviewers: rahulshahepic**, **Prevent self-review** off, and deployment branches restricted to `main` (Settings → Environments → production). Agents merge `staging` into `main` automatically once CI and the staging deploy pass (REVIEW_POLICY.md → "Promoting staging to main"), so this rule is the only manual gate before production. It is a GitHub setting, not something in this repo: if a `main` Deploy run ever starts without showing **Waiting** for review, restore the rule before promoting again.

### How it works

Normal hosted releases use the Railway paths below, not SSH. The following detailed VPS workflow is preserved for legacy/self-hosting only (including compatibility and migration rollback history).

**Step 1 — Caddy config validation (`caddy-validate` job)**

Before anything touches the server, a Docker container runs `caddy validate` against the Caddyfile. `caddy:2` is intentionally **unpinned** so CI catches any breaking syntax changes introduced by new Caddy releases before they reach production. This was motivated by a real silent outage where `caddy:2` pulled a new version with a breaking change.

**Step 2 — Deploy (`deploy` job, runs only if `caddy-validate` passes)**

**Key compatibility for revision `b896c71ae204`**

- Deploy checks the configured key format in the new image before stopping the running app. This cannot verify the secret against stored ciphertext. Preserve its case and exact bytes. The app requires 64 hexadecimal characters, at least 16 distinct decoded bytes and unequal 16-byte halves. These checks catch obvious placeholders but cannot prove randomness. Generate new installations with `openssl rand -hex 32`. If validation fails, the previous web container stays up but the scheduler uses the newly built image and can fail. Check scheduled job health and recover through the release process with the original key. Replacing the secret alone locks out existing data.
- Stop writers and use a verified backup. The migration authenticates and rewraps the master key and retained private support keys in one transaction. Each v2 envelope uses scrypt (N=32768, r=8, p=1), a random 16-byte salt and a fresh AES-GCM nonce. Budget about 32 MiB per concurrent derivation. User keys and financial ciphertext stay unchanged. Authentication failure aborts the migration. Verify the original secret and database pairing before retrying. Already converted records are checked and left intact.
- Before rolling back across this revision, follow §7 with writers stopped and the same secret. Downgrade using the newer image first to restore legacy envelopes. Older images cannot open v2 keys.

Connects to the VPS via SSH (key stored in GitHub Actions secrets) and:

1. Checks that the remote branch tip matches the workflow run's commit before changing the host. Then generates any missing server-side secrets (JWT, VAPID keys, Postgres password) into `/opt/epic-stocks/.secrets/` and writes `.env` from those files plus GitHub Secrets/Vars. On a new host the encryption key is seeded once from the environment's `KEY_ENCRYPTION_KEY` secret; afterwards `.secrets/key_encryption_key` is authoritative, including after an approved recovery. A differing non-empty GitHub secret produces a warning and is never allowed to replace the persisted key silently. Compose rejects an unset or empty key, and the app refuses to start in production mode with a missing or whitespace-only key. The workflow writes `COMMIT_SHA=${{ github.sha }}` into `.env` for the Docker build.
2. Creates a 2 GB swapfile if one doesn't exist (idempotent)
3. Resets the worktree to the workflow run's exact commit, the same SHA recorded in `.env`.
4. `docker compose build` — passes `COMMIT_SHA` and `APP_ENV` as build args to the frontend stage. `VITE_COMMIT_SHA` is displayed as a 7-char short hash in Admin and Settings. `VITE_APP_ENV=staging` activates the staging visual identity (amber icon, renamed PWA, amber header banner). After the image is built and before taking down the current app, the workflow installs and restarts `epic-stocks-jobs.timer` from `ops/systemd/`. It remains enabled if a later deployment step fails. After the database is healthy, a one-off app container runs `alembic upgrade head`. The web app starts with `RUN_MIGRATIONS_ON_STARTUP=0` so it does not rerun migrations. Local PostgreSQL starts still run them by default.
5. Polls `http://localhost/api/health` every 5 seconds for up to 60 seconds

The remote script takes an exclusive `flock` in the deployment checkout's
Git directory before checking the remote branch tip. A second run waits for
up to five minutes, then fails before touching the application if it still
cannot take the lock. The lock stays held until the script exits. The SSH
command timeout includes this wait. Production runs waiting for GitHub
environment approval have not connected to the VPS and hold no lock.

In the VPS Compose stack, the app, PostgreSQL, and Redis use `restart: unless-stopped`.
This recovers unexpected container exits while respecting an explicit operator stop.
PostgreSQL data stays on `pg_data`; the proxy's maintenance files stay on the shared
`caddy_appdata` volume defined in the infrastructure Compose file.

### Railway staging deploy during the migration

**Active staging:** set and keep `STAGING_DEPLOY_TARGET=railway`. The script still recognizes the historical `hetzner` (code default) and `both` values for migration compatibility only; never select them for the hosted staging environment now. A push to `staging` uses the existing Deploy workflow and its exact-commit tests. In `both`, the workflow deploys to Hetzner first and then deploys the same tested SHA to the Railway candidate. It records the shared staging deployment only after both steps succeed. The candidate uses isolated PostgreSQL and Redis, and its notifications and periodic jobs stay disabled while Hetzner owns staging traffic and writes.

The Railway web service must be linked to the repository and use the staging environment. Keep provider-side GitHub auto-deploy disabled so GitHub Actions is the single deployment trigger. Use a dedicated staging-environment Railway project token in `RAILWAY_STAGING_DEPLOY_TOKEN`. The existing `RAILWAY_STAGING_TRANSFER_TOKEN` can supply temporary access while rehearsing; remove it after a dedicated deploy token is verified. Keep one web replica, `RUN_MIGRATIONS_ON_STARTUP=0`, Railway pre-deploy command `python -m railway_staging_migrate`, and HTTP health check `/api/health` (120 seconds). The migration command refuses another service/environment, and readiness checks PostgreSQL, the private deletion ledger, actual Alembic heads, and the provider commit before accepting traffic.

The owner can dispatch Deploy on the current `staging` commit with `railway_candidate` to verify the pinned deployment and its provider health check. A candidate-only run leaves the shared staging deploy tag untouched. Candidate and dual-host deployments use the private provider probe, not a public origin URL. In active `railway` mode the workflow also verifies the exact serving commit through the canonical Cloudflare hostname. Record evidence in [#1136](https://github.com/rahulshahepic/epic-stocks/issues/1136). Never re-enable the old Hetzner writer because Railway has newer writes.

### Routine production deploy after Railway cutover

Normal Deploy runs for `main` retain the production environment approval gate. They now deploy only the exact approved main SHA to the enrolled Railway production web, deletion ledger, backup and scheduled-job services. The web's dedicated pre-deploy migration runs Alembic; canonical HTTPS must confirm that SHA and the HTTP security policy before auxiliary deployments begin. The old production VPS remains held and its timers stay disabled. Use a production-environment scoped project token in `RAILWAY_PRODUCTION_DEPLOY_TOKEN`; the existing `RAILWAY_PRODUCTION_TRANSFER_TOKEN` is a temporary fallback until a dedicated deployment token has been verified. Never remove that fallback before the dedicated token is installed and tested.

Approve only the latest tested automatic `main` deployment. Before approval, the `Supersede unstarted production releases` job cancels older automatic `main` runs that have not started deploying, including runs waiting for approval. It cannot approve or deploy anything and does not cancel running/completed deploys or manually dispatched operations. Production still shares its exclusive queue with cutover operations; an active deployment or manual recovery operation may legitimately block the latest release until it finishes. The exact-main guard remains in the deployment script. If GitHub refuses a cancellation, the job warns with the run ID and attempts the remaining candidates. A refused older run may still occupy the shared queue. Investigate that run or any cleanup job failure; approve only the latest release. Only Rahul can approve or retry production.

The private Railway backup worker records non-secret backup status and a bounded list of retained, complete archive IDs in the existing database after an encrypted archive has been independently anchored. The same receipt is read by the Admin screen and Admin MCP; no R2 credentials are given to the app. Before the first report, status is explicitly unavailable; a stale last success becomes overdue. A failed publication of the report does not discard an encrypted archive. The old VPS backup configuration, backup-now and restore-test file controls are unavailable on Railway; do not use the stale VPS to issue them. Configuration remains with the enrolled worker and restores continue through the separately authorized recovery flow. 

### Railway production candidate (pre-cutover, #1136)

> Historical configuration and cutover reference. Production moved on December 27, 2026; Railway now serves the canonical hostname and owns all writes. The one-time [cutover runbook](ops/railway-production-cutover.md) must not be rerun on the live services. Read the origin, worker and secret isolation configuration below as reference; preparation/activation and VPS relay steps are migration-only, not normal operations.

The approved migration used the held Railway candidate. The separate private
Railway project `Epic Stocks Production` (`073aed40-7c2d-4dd8-808e-54735da1ac26`), environment
`3598448d-b8a5-4644-b7c5-7678393cc6c9`, has an isolated Postgres 18 database and Redis in US East.
Its initial web deployment uses fictional keys and a fresh empty database, **not** the source
production credentials or data. It has no public Railway domain or TCP proxy. Do not import a live
backup into the initial serving deployment. Hold all writers and replace the fictional app keys with
the authoritative source keys by a sealed, reviewed handoff before opening the restored database.

- Production web is `bd4992ab-8711-48ae-a1ec-2b94982b9145`, one replica. Pin reviewed exact commits
  (no automatic branch-following deploys); configure `python -m railway_production_migrate`,
  `RUN_MIGRATIONS_ON_STARTUP=0` and the private `/api/health` check. Once the production-specific
  build is deployed, the hold defaults closed; both `RAILWAY_PRODUCTION_CANDIDATE_PAUSED=0` and
  `RAILWAY_PRODUCTION_WRITES_ENABLED=1` are required to leave it. Before then only the exact private
  provider probe enters the app, startup bootstrap is skipped, and pre-deploy does not migrate.
  Initialize/rehearse the disposable empty database independently before the held build, or the
  schema-head healthcheck correctly fails. On the restored candidate, compare Alembic heads without
  modifying it while held. Activation also requires the verified independent production ledger.
- The production Cloudflare Tunnel `epic-stocks-production` (`ea557595-4b5a-4bc8-a61a-3f1f07e79604`)
  has two always-on single-region connectors (US East and US West), each pinned to
  `cloudflare/cloudflared:2026.12.2`; `PORT=2000`, `/ready`, 90-second timeout. Keep the initial
  ingress fallback `http_status:404` until the reviewed, held web build and both connectors are
  healthy. The future canonical route is `epic-stocks.com` to
  `http://web.railway.internal:8000`, `httpHostHeader: epic-stocks.com`, followed by 404.
  The production apex DNS is still unchanged. Two single-region services avoid the plan's
  multi-region-per-service restriction; test each connector's private path before cutover.
- Caddy replacement is the same application security/cache/body-limit middleware as staging,
  with a separate exact production identity, canonical host and origin digest. The production-only
  Cloudflare header rewrite is prepared **disabled**; enable it only as part of the approved ingress
  transition. Keep all public Railway domains absent, including generated hostnames; configure the
  native deny fallback if a public recovery path is ever authorized. Don't reuse staging proofs or
  copy its R2 credentials. Validate production WAF and dynamic-cache bypass before DNS cutover; do
  not modify unrelated zone-wide rules.
- Production ledger service is `19cd8530-e09e-4c6e-a582-fa7610e5b5a7`, private only.
  Its exact identity and distinct `RAILWAY_PRODUCTION_LEDGER_TOKEN` /
  `RAILWAY_PRODUCTION_BACKUP_TOKEN` are required; independent locked production R2 ledger
  configuration and durable readiness must be proven before enabling any production writer.
  Keep the production backup, scheduler and restore services disabled during provisioning.
  The backup image is `ops/railway-production-r2-backup.Dockerfile` and runs only in the enrolled
  production backup service with `RAILWAY_PRODUCTION_BACKUP_ENABLED=1`. Give only that service the
  production backup R2 credentials, recipient, private `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/
  `PGPASSWORD`, and the authoritative `JWT_SECRET` and `KEY_ENCRYPTION_KEY`. Supply the original
  `UNSUBSCRIBE_SECRET` and `LEGACY_MASTER_KEY` if used and both VAPID keys together if push is used.
  Keep the decryption identity offline. Set the same `RECOVERY_LEDGER_EPOCH` and
  `RAILWAY_PRODUCTION_BACKUP_TOKEN` on the backup and ledger services. Set
  `BACKUP_DESTINATION_ID` on the ledger to the ID derived from the production backup settings.
  Completed archives appear under `production/railway/` after the independent ledger anchors the
  manifest. Use `python3 ops/backup_database.py list --environment production --source railway`
  to list encrypted archives. Use the same selectors with the `fetch` subcommand to download one.
  The private Hetzner-to-Railway restore worker uses `ops/railway-production-restore.Dockerfile`
  in the enrolled `production-db-rehearsal` service. It is disabled by default. Its only database
  destination is the separate, private `production-restore-postgres` PostgreSQL 18 service, using
  that service's password as `RAILWAY_RESTORE_DB_PASSWORD`. Do not alias that hostname to the
  serving PostgreSQL service or attach it to web or scheduled jobs during restoration.
  The worker reads the selected, anchored Hetzner archive from production R2 with the backup
  credentials and verifies the separate locked record with distinct ledger credentials. It reads
  backup settings from its service environment, including the existing public age recipient.
  Mount an owner-only handoff directory at `/var/lib/epic-stocks-railway-restore` for the worker's
  UID. With the image's `serve` command, the entrypoint restricts the mounted directory and
  drops privileges before starting the worker. The worker exchanges only a signed
  public challenge, a one-use browser-sealed request, and redacted status through a separate
  private R2 mailbox. Set `RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET` (32 random bytes in hex)
  on the restore worker and in the GitHub production environment for the root-only Hetzner relay.
  Both need `RAILWAY_RESTORE_MAILBOX_ACCOUNT_ID`, `RAILWAY_RESTORE_MAILBOX_BUCKET`,
  `RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID` and `RAILWAY_RESTORE_MAILBOX_SECRET_ACCESS_KEY`.
  Scope the mailbox credentials to its own bucket and configure a short object lifetime there.
  The restore worker can use read-only credentials for the backup bucket. Keep the mailbox
  signing key distinct from all storage credentials and away from the web application.
  The owner-only Deploy workflow's `prepare_production_railway` option transfers existing
  runtime settings from the still-running Hetzner app and non-secret backup settings to
  the three fixed Railway production services. The Railway backup worker uses its own
  bucket-scoped credentials. It checks the exact project and service
  identities, disabled automatic deployments and absent schedules before any update. It uses
  the temporary GitHub production environment secret `RAILWAY_PRODUCTION_TRANSFER_TOKEN`,
  scoped only to that Railway environment; it never prints settings or transfers database
  connection variables. It leaves the web hold and both job switches closed, does not deploy
  a service, and does not restart Hetzner or modify DNS. Verify the held web's exact reviewed
  deployment after the transfer; revoke the temporary token and delete the GitHub secret
  when no longer needed. This is independent of the final fenced backup and restore.
  The normal Hetzner production deploy reads the signed mailbox status using the installed
  host settings and reports one result in its log. This check leaves restore requests and live
  data alone. A ready challenge verifies the mailbox read. The production recovery card confirms
  that the host worker has passed that status to the app.
  Site Admin → Maintenance & Backups shows the private Railway restore button only with a
  current verified worker challenge for the configured backup destination. The browser seals
  the offline identity directly to that worker. The worker consumes the envelope once and creates a new database
  named for the challenge, checks the restored encryption keys, reapplies verified account
  deletions, and clears in-flight OAuth codes. It retains the remaining connector grants and
  publishes a private receipt only after the deletion records have been rechecked. Do not use a
  rehearsal database to release traffic. The approved final move requires a fresh copy taken
  after fencing and draining writes so revoked connections cannot return from an older backup.
  Follow [the signup-cohort reset in the restore runbook](#6-backups) on the final restored database
  before opening writes, since off-site archives omit the usage markers.
  The restore command does not connect the web service to the candidate or enable jobs. Before
  using a real archive, verify the private masked handoff from Site Admin, then exercise Google
  and both MCP connections on an isolated candidate with the authoritative app keys.
- The production scheduler container uses the application image and `python -m railway_production_jobs`
  every 15 minutes. Supply `DATABASE_URL` from the same private production database as web,
  the runtime credentials used by scheduled jobs, and reference web's
  `RAILWAY_PRODUCTION_CANDIDATE_PAUSED` and `RAILWAY_PRODUCTION_WRITES_ENABLED` flags. Set
  `RAILWAY_PRODUCTION_JOBS_ENABLED=1` only after the cutover verifies one authoritative writer and
  disables the Hetzner timers. The runner preserves the existing UTC completion markers and advisory
  locks. Keep R2 and ledger append credentials out of the scheduler. The staging-only import scripts
  remain scoped to staging. Validate the production restore path and the first anchored production
  backup before enabling public writes. Retain the source backup and rollback path.
- Before the last production backup, test the existing Admin MCP `set_maintenance` and
  `end_maintenance` round trip with a staging or isolated fictional fixture. Ordinary maintenance
  is deliberately not the candidate hold; it preserves Admin MCP but is **not a full write fence**.
  Stop and drain user MCP, auth/account changes, scheduler and any other source writers; verify
  the final consistency boundary and archive/ledger coverage. Do not toggle live maintenance,
  transfer real data, change DNS, enable writers or release production without Rahul's approval.
  After activation verify canonical browser/Google login, both existing MCP connections and fresh
  connections, verified client IP, streaming, cache, direct-origin rejection, production backup,
  and scheduler. Never return authority to stale Hetzner after Railway accepts newer writes.

#### Railway staging HTTP and origin parity

- Cloudflare must overwrite `X-Epic-Origin-Verify` with a randomly generated 32-byte URL-safe token on **only** `staging.epic-stocks.com`. Set the SHA-256 hex digest (not the token) in the Railway staging web variable `RAILWAY_STAGING_ORIGIN_SHA256`. No credential in GitHub, a deploy log, the browser response, or a public issue.
- Retain the Railway staging web service's ordered native Edge Rules as defense in depth: **Allow** exact header value AND exact canonical host; then **Block** all unmatched paths (`*`, 403). The terminal allow precedes the catch-all, including requests with no header and either IP family. Do not allow based on hostname or forwarded headers alone. Neither a generated nor a custom public Railway domain is needed with the private tunnel. Leave Railway CDN caching off; keep existing Cloudflare WAF rules intact. Private tunnel traffic bypasses the public Railway edge, so the app independently verifies the proof, one valid CF-Connecting-IP, and exact Host; it strips the proof before routing and derives rate-limit IPs from the verified address, not arbitrary forwarding headers.
- The only proof-free app path is the provider-private GET `/api/health` with Host `healthcheck.railway.app` and no query. Public `/api/health` and all other routes need the same proof as ordinary traffic. Do not add a public exception to the native edge rules for the provider probe.
- Cloudflare's staging-only cache rule bypasses paths outside `/assets/`. The app sets immutable only on fingerprinted static assets; HTML, service worker and icons revalidate, API/OAuth/MCP and errors are no-store. Security headers and the normal/OAuth/maintenance CSP live in the app, not an extra proxy. The global body limit is 16,000,000 bytes, including chunked requests; more restrictive route limits still apply. The pause gate serves 503/no-store.
- Rotate without opening the origin: set the new digest and previous digest in `RAILWAY_STAGING_ORIGIN_SHA256` and `RAILWAY_STAGING_ORIGIN_PREVIOUS_SHA256`; deploy and verify old traffic, then add a second exact native allow before the catch-all. Switch Cloudflare's overwrite to the new token and verify canonical traffic; remove the old native allow and previous digest, deploy again. Railway currently allows three rules. Never paste either value in a ticket.
- The staging hostname uses a proxied CNAME to the remotely managed Cloudflare Tunnel `epic-stocks-staging` (`541f3dfa-499f-4785-9940-32a0b8752017.cfargotunnel.com`, automatic TTL). Ingress is exactly `staging.epic-stocks.com` to `http://web.railway.internal:8000` with `httpHostHeader: staging.epic-stocks.com`; the fallback is `http_status:404`. No public Railway origin or connector domain. Cloudflare authenticates and encrypts the outbound tunnel connection; the last HTTP hop stays inside Railway's encrypted private network. This replaces the unverified public origin TLS hop rather than changing the zone-wide SSL mode (Full) or enabling Full (strict). Do not unproxy the hostname or change production DNS.
- Reproduce the staging connector as Railway service `staging-cloudflared` in **staging only**: one always-on replica in `us-west2`, pinned public image `cloudflare/cloudflared:2026.12.2`, start command `cloudflared tunnel --no-autoupdate --metrics 0.0.0.0:2000 run`, `PORT=2000`, private readiness `/ready` with 90-second timeout, restart policy Always. Put the remotely managed tunnel's credential only in the connector's service-scoped `TUNNEL_TOKEN` variable; do not include the token in the command, source, issue, PR, or logs. The token and the app origin proof are different secrets. Keep the staging-only Cloudflare overwrite in place. No web app or database redeploy is necessary to replace the connector.
- For connector changes, confirm Railway readiness and Cloudflare tunnel health, then verify exact canonical health and existing signed-in browser and both MCP connections, including trusted client IP. After initial switch, remove any public Railway web domains only after those checks pass. Recheck canonical health, both MCPs, and absence of domains on web and connector; former direct target must not reach the app. During initial cutover, the old CNAME may be restored only while its protected public Railway route still exists. After removal, recover by restoring the known-good connector/configuration and checking tunnel health. Recreating a public origin is a separate owner-authorized emergency change: retain proof and edge deny, verify the new Railway target and certificate before switching DNS, never unproxy or revert to the stale Hetzner writer. A single staging connector is not high availability; verify the actual production connector and replica topology separately against #1136.
- Before calling staging parity complete, verify the exact deployed SHA; canonical anonymous and signed-in browser, Google callback, existing User and Admin MCP reads and refresh, streaming, PWA and static cache/304, oversized uploads and private readiness; direct Railway domain/target with absent or forged proof and forwarding headers must not reach the app. Test maintenance and failure paths with an isolated fixture, not a live recovery on the active database. Record results on #1136. The edge settings here are staging-only; production changes and deployments still require separate owner approval.
- A rollback to a pre-parity image requires removing the new pre-deploy command (the older image has no module) and deliberately restoring its expected migration configuration. Retain native origin protection and the Cloudflare overwrite; do not reopen a public origin or revive stale Hetzner writers. Use the normal reviewed staging deploy workflow and verify current database ownership before any rollback.

### Railway staging database transfer

The [Railway staging database rehearsal](docs/railway-staging-database-rehearsal.md) is historical. Staging is already on Railway; preserve its authoritative database.

### Redis cache persistence verification

Redis caches computed timelines. Railway staging and production disable RDB and
AOF persistence and have no cache volume mounted. On January 1, 2027, the
operator verified that the two detached former Redis volumes had no Railway
volume backups, removed them, and confirmed their absence in Railway. See
[#1197](https://github.com/rahulshahepic/epic-stocks/issues/1197) for the rollout
and verification. Verify future changes using runtime settings and volume
metadata. Never inspect cached financial contents or delete an unidentified
volume.

Railway Redis serves as a disposable cache. Use the exact
[Railway Redis start command](ops/railway-redis-start-command.txt) on each enrolled
Redis service, with its existing private endpoint and service-scoped password.
It starts only without a persistent volume and disables RDB and AOF. The app
credential can inspect effective settings, but cannot enable persistence,
force a snapshot, or promote the cache into replication. Keep volume
detachment and the replacement start command in the same reviewed operation.
For production, apply the separately approved Redis change and verify health,
RDB and AOF are off, and no cache volume is mounted before approving the
production web deploy. Verify the pre-Alembic Redis check on the next web
deploy in each environment. The
timeline cache independently skips writes when Redis cannot prove persistence
is disabled. Preserve detached legacy storage until its ownership and
retirement are confirmed.

The following Docker volume inspection and cleanup steps are for retained VPS/self-hosted Compose installations only. Compose disables RDB and
AOF persistence and overrides the image's anonymous `/data` volume with tmpfs.
The normal Deploy workflow records the previous Compose Redis service's
anonymous local data volume before shutdown, then verifies the replacement's
runtime Redis settings and tmpfs mount after the healthy site is restored. It
removes only captured, detached cache volumes (never prunes Docker volumes or
touches database/proxy mounts). The pending cache identities survive interrupted
deployments; the next deploy retries them.

The deployment records a bounded cleanup report in the existing read-only host
diagnostics mount and in the Deploy log. The Admin MCP
`admin_host_diagnostics.redis_cache_cleanup` field includes the exact build,
time, active persistent-volume bytes (zero after the runtime mount/config checks),
number of captured volumes removed, unattributed legacy snapshot candidate
count and logical bytes, uninspectable volume count, and elapsed milliseconds.
A missing or mismatched report is unavailable, never a verified zero. A
historically detached anonymous volume has no reliable ownership; inventory
recognizes standard Redis snapshot/AOF names using file metadata only, but
never reads cache contents or removes an unattributed volume. A nonzero
candidate count, failed cleanup, or uninspectable volume leaves the report
`attention_required`; keep #1102 open if legacy cleanup cannot be verified.
A runtime persistence or mount failure fails Deploy. This procedure verifies
Docker persistence artifacts, not physical-media erasure or swap contents.

If the inventory fields are null, check the Deploy log and Admin MCP's bounded
`inventory_failure` code. `volume_list_unavailable` means the Docker listing
failed, `volume_limit_exceeded` means more than 16,384 detached anonymous volumes,
`docker_root_unavailable` means the Docker root could not be established, and
`inventory_time_limit_exceeded` means the metadata walk reached its 30-second
budget (checked between volumes). Docker commands have separate timeouts.
The capture/removal limit remains 512; the larger inventory is read-only.
A failed scan reports no partial counts. Both reports omit paths, volume IDs
and raw errors.
An empty successful listing reports zero inventory counts without accessing
the Docker root. A failed scan keeps the cleanup unverified.

#### One-time remediation of already-detached legacy volumes

On the dedicated Epic Stocks staging host, an authorized operator can run the
Deploy workflow on the `staging` branch with `remove_staging_redis_legacy`
selected. The input defaults off and the job rejects it for all other branches.
After the runtime persistence and mount checks pass, this mode removes only
detached anonymous local Docker volumes containing a single regular `dump.rdb`
in the expected mountpoint. It retains mixed, attached, named, custom-mounted
and uninspectable volumes, reports aggregate counts and repeats the normal
inventory. Compare the exact-build Deploy log with staging Admin MCP before
clearing the staging hold.

For the dedicated production host, Rahul can explicitly request the same
remediation in the Deploy workflow on `main`, using
`remove_production_redis_legacy` and the exact candidate count and logical byte
count from the latest production `host_diagnostics` report. Selecting the flag
attests that the host is dedicated to Epic Stocks and there are no other
current or historical Redis workloads whose snapshots could be in the set.
Do not select it if that attribution cannot be established. The flag defaults
off, is only accepted for an owner-dispatched `main` run, and the production
job still requires Rahul's GitHub environment approval. Regular deployments
never opt in. No direct server login is needed.

This production mode requires a complete inventory matching the approved
count and bytes, with no uninspectable volumes. Before removing any legacy
candidate it preflights the entire set: each must be a detached anonymous local
volume with no custom options or other application labels, at the expected
mountpoint, containing only one regular non-symlink, non-hard-linked
`dump.rdb`. It rechecks its metadata identity and detachment immediately
before each individual removal; a mismatch or failure stops further removal.
There is no forced removal or global prune. The mode fails the explicit
cleanup run unless the final inventory verifies zero candidates, bytes, and
failures. A new inventory and explicit owner authorization are needed if the
inventory has changed. Compare the exact-build Deploy report and production
Admin MCP before closing the issue. Never inspect or publish snapshot contents.

Start with the normal deployment and its exact-build log/Admin MCP report on
each environment. If the candidate count, bytes, cleanup failures and
uninspectable count are zero and the runtime checks pass, nothing else is
needed on that host. An earlier Redis container may have already been removed
before capture was introduced, however; its old anonymous volume can remain
detached without ownership metadata.

If candidates remain, an authorized VPS operator can identify them using
metadata only, in a private root shell on the affected environment. Confirm
the environment and deployment checkout first; do not run this on both hosts
at once or during a deployment. This is an exceptional historical-data
remediation procedure, not a step a normal automated Deploy runs against unknown
volumes. Any production remediation requires Rahul's explicit authorization.

```bash
docker volume ls --filter dangling=true --filter driver=local --quiet
```

Consider only a 64-character lowercase hexadecimal anonymous volume name
from that list. Inspect it individually with `docker volume inspect` and
confirm it is a local Docker-managed volume with no custom mount options,
that its mountpoint is the conventional `_data` directory under Docker's
reported root, and that the directory/entries are not symlinks. List the
directory names/types and logical sizes (including the immediate contents of
an `appendonlydir`) without opening, copying, grepping or uploading any
snapshot. For a single candidate locally, set `candidate` to the verified ID
and `mountpoint` to the verified conventional mountpoint, then use:

```bash
docker volume inspect "$candidate"
find -P "$mountpoint" -maxdepth 2 -printf '%y %s %f\n'
```

A Redis-only candidate has no files except standard Redis RDB/AOF
artifacts such as `dump.rdb`, `temp-*.rdb`, `appendonly.aof`, or the regular
AOF segments and manifest under `appendonlydir`. Mixed, unexpected, or
uninspectable content is not eligible for removal. A filename alone is not
proof of ownership: corroborate the volume against this stack's historical
container/deployment records and the host's service inventory. If ownership
cannot be established, leave the volume untouched and report the blocker.

For each individually confirmed old Epic Stocks Redis cache volume, check it
is still in the detached local-volume list immediately before removing that
specific volume with `docker volume rm "$verified_volume"`, where the
variable is the single verified ID. Never use a bulk-delete loop, force, a
global volume prune, or remove a named or referenced volume. Docker must
refuse removal if the volume has become attached. Do not delete files inside
an unidentified volume. Keep raw names and file details out of GitHub and
connector responses.

Re-run verification through the next normal gated Deploy and read back
`admin_host_diagnostics.redis_cache_cleanup` for that exact build. A zero
candidate count and logical bytes, zero failed/uninspectable counts, zero
active persistent-volume bytes, both runtime checks true, and
`state: verified` are required on staging and production. A failed status-file
publication is a failed verification, even though the site may be healthy;
the deployment recreates the diagnostics directory if missing. Record only
aggregate evidence on #1102. Never claim physical-media erasure from this
check.

**Legacy VPS Step 3 — Health polling**

If `/api/health` returns `{"status": "ok"}` within 60 seconds, the deploy succeeds. If not, the job prints diagnostic information and exits 1 (fails the workflow):

```
=== docker compose ps ===
=== docker compose logs (last 40 lines) ===
=== recent commits ===
MANUAL ROLLBACK INSTRUCTIONS: ...
```

No automatic rollback. The deploy runs Alembic before starting the app; reverting code after a schema migration requires manual review (see §7 Runbook).

### Daily jobs

Railway uses one private scheduled-job service per environment, firing every 15 minutes. It invokes the shared `python -m scheduled_jobs` CLI (production through `python -m railway_production_jobs`), not Uvicorn. Keep the old VPS timers disabled. Neither web replica startup nor a second worker should run these jobs. It runs nightly maintenance after 03:00 UTC, and notifications and the admin digest as separate jobs after 07:00 UTC. If installed after those times, the next firing runs the jobs for the current UTC day. Successful UTC dates live in `system_settings` as `scheduled:maintenance:last_completed`, `scheduled:notifications:last_completed`, and `scheduled:admin_digest:last_completed`; the corresponding `last_completed_at` keys record actual UTC finish times. A failed or missed job is retried at the next timer firing on the same day without rerunning the others. The scheduler holds one digest lock across all recipient commits. If a provider rejects one address or times out, the digest still attempts the remaining admins. Each success gets a hashed-address completion marker. The job reports failure until every pending recipient succeeds, and subsequent runs that UTC day skip recorded successes. The scheduler is deployed separately from the web service through `.github/workflows/deploy.yml`.

For Railway, inspect the exact scheduler service's cron execution and logs in Railway and confirm the Admin → Deployment heartbeat and actual completion markers; no SSH is required. For legacy VPS/self-hosting only, check `systemctl status epic-stocks-jobs.timer`, `systemctl status epic-stocks-jobs.service`, and `journalctl -u epic-stocks-jobs.service -n 100`. Check the recorded days with `docker compose exec db psql -U postgres -d vesting -c "SELECT key, value FROM system_settings WHERE key LIKE 'scheduled:%:last_completed';"`. If the timer fails, fix the tracked service/timer or app code through a PR and redeploy; the next invocation catches up for the current UTC day. If a site is down past midnight, old notification days are intentionally not replayed. An external send can be repeated if the process dies after sending but before recording success; per-user `last_notified_at` limits repeat user notifications.

#### Notification recovery

When no channel accepts a personal reminder, the job reports failure only for temporary delivery errors such as timeouts, connection failures, HTTP 408, 429 or 5xx, and SMTP 4xx. It first commits successful accounts and removes expired push subscriptions (404 or 410). Permanent rejections such as HTTP 403 or 422 and SMTP 550 do not count as delivery and are skipped for the rest of the UTC day. The next timer run retries only pending channels using current preferences. One accepted channel completes the account’s batch. Missing provider configuration alone does not trigger retries. A provider timeout can still mean a message was accepted without acknowledgment.

The `scheduled:notifications:pending` setting contains the UTC day and pending account IDs with subscription IDs or an email flag. It contains no addresses or message content. The job discards stale entries on the next day and removes the setting when the queue clears. Shared summaries remain best effort and are skipped on personal retries.

Admins can check this from a phone in **Admin → Deployment**. The API returns the running backend build, environment, last runner start and finish, latest job results and completion timestamps. The panel shows each due time for the current UTC job day in the phone's timezone and labels the completed UTC day. A completed notifications or digest job may have had no eligible recipients, and the panel cannot prove provider delivery. Runs completed before timestamps were introduced show their UTC day with the time unavailable until the next successful run. The panel warns if the check is older than 35 minutes, a job failed, a due job remains incomplete, or the frontend and backend builds differ. The runner writes its heartbeat in `system_settings` on each invocation; this measures actual job execution, not merely an enabled systemd timer. If the database itself is unavailable, the panel shows an error instead. The separate `admin_deploy_runs` tool reads GitHub Actions outcomes; the browser panel continues to show scheduler status.

For local development with no systemd timer, run `docker compose run --rm app python -m scheduled_jobs` to check due jobs. The Hetzner workflow writes `DB_POOL_SIZE=10` and `DB_MAX_OVERFLOW=20` into `.env` unless overridden by GitHub environment variables, preserving the prior VPS pool capacity. For request-based hosting, schedule the same CLI every 15 minutes, set `RUN_MIGRATIONS_ON_STARTUP=0` after a separate migration step, and set `SAMPLE_SYSTEM_METRICS=0`; size `DB_POOL_SIZE`, `DB_MAX_OVERFLOW`, and maximum instance count together against the PostgreSQL connection limit.

`APP_ENV` keeps its GitHub environment-variable override: `vars.APP_ENV` wins when set. Otherwise `main` defaults to `production` and every other ref defaults to `staging`, matching the existing Deploy job's environment selection. This includes a `workflow_dispatch` from a feature branch; it targets staging by default. The collector uses the exact resolved value from `.env`; it supports `staging` and `production`, and an unsupported override warns and leaves host diagnostics unavailable without blocking the app release.

### Diagnostic sources and staging smoke test

For active Railway, inspect provider service deployments/logs and the allowlisted metrics described in the [development guide](docs/development-and-operations.md#railway-service-metrics). Admin and Admin MCP read the same bounded scheduler-collected metrics; missing/stale readings do not establish health. Check the scheduler's 35-minute heartbeat, backup receipt and independent ledger anchor, and canonical exact-build readiness. The web app must not receive provider API credentials. The following systemd/Docker collector configuration and host heartbeat checks are legacy VPS-only; check Railway metrics and scheduler history rather than requiring a host collector on Railway.

The VPS deploy calls `ops/install_diagnostics.sh` to install `epic-stocks-diagnostics.service` and its one-minute timer. The collector script is copied to the root-owned `/usr/local/lib/epic-stocks/collect_diagnostics.py`, so `ProtectHome=true` works even when the repository checkout is under `/root` or `/home`. The whole diagnostics setup is best-effort: an installation or systemd failure emits a workflow warning and the application deployment continues. The initial collection is queued with `systemctl start --no-block`. Verify the collector heartbeat after deployment; a successful app deployment does not establish that diagnostics are available. The host-only collector runs fixed `docker inspect` and `systemctl show` metadata commands and measures disk usage. It does not read request bodies, container logs, journal messages, process environments or SQL. The service is hardened with a read-only filesystem (except its state directory), no new privileges and Unix sockets only. Docker access remains privileged, but stays outside the web container. Only `/var/lib/epic-stocks-diagnostics/host.json` is exposed to the app through a read-only directory mount. Do not mount the Docker socket or journal into the app.

The collector persists up to 96 event envelopes for 72 hours (UTC timestamp, environment, API build, component, severity, enumerated code and opaque reference). Snapshots are atomically replaced and capped at 256 KiB. The reader independently validates envelopes, environment, timestamp and limits. A heartbeat older than three minutes reports `stale`; a missing, oversized, malformed or wrong-environment snapshot reports `unavailable`. Gaps over three minutes add `collector_gap`. Collection samples transitions, so brief failures between samples can be missed. A failed scheduler service includes failures before the app can connect to the database; the scheduled-jobs CLI separately retains job failure/recovery metadata in `system_settings`, with a 35-minute freshness threshold.

`admin_deploy_runs` reads only the connected environment's branch (`staging` or `main`) from the latest 20 public Deploy workflow runs. It reports run IDs, commit, status/conclusion, start and last-update times, a latest failed run and successful-run correlation for the running API build. GitHub's workflow metadata does not supply the exact deploy-job finish time: `last_updated_at_utc` is explicitly a metadata update, not a fabricated completion time. Follow the returned GitHub run link using the GitHub app for exact job timing and detailed logs. The GitHub response is read up to 1 MiB; a larger one is reported as unavailable. Missing/denied GitHub data is explicit; private forks need the connected GitHub app rather than an app credential.

To enable `admin_edge_summary` and Admin → **Cloudflare edge**, add `DIAGNOSTICS_CF_ZONE_ID` as a GitHub **environment variable**, and `DIAGNOSTICS_CF_API_TOKEN` as an **environment secret**, on staging first. Use an Analytics **Read** token restricted to the required Cloudflare zone; do not reuse the Cloudflare management connector's write credential or a global key. Configure production independently when promoting. No token is sent to MCP clients. The query filters the exact `DOMAIN`. The aggregate dataset requires Pro or above. On Free zones, the fallback requests only the action field for up to 1,000 sampled events and counts them in the app. Both paths expose only action counts and never request IPs, cookies, URLs or raw requests. Its sampled 30-minute window ends two minutes before collection to allow ingestion delay. Counts are not a complete HTTP log or proof that an origin is healthy. Missing credentials, permissions, plan support, provider failures and oversized responses return `unavailable` with a fixed `reason` (`not_configured`, `denied`, `rejected` or `provider_error`) and never the provider's message; successes and failures cache for two minutes. GitHub queries need no credential for this public repository.

Before production promotion:

1. Deploy the reviewed PR to **staging**. Confirm the Railway scheduler and metrics collector report fresh data (or, for a legacy VPS, the collector timer is installed), and call the relevant admin tools from the staging phone connection. Check `environment`, `api_build`, `source`, `state` and `collected_at_utc` on each source. Confirm `admin_deploy_runs` matches the running build once its Deploy run finishes (allow two minutes for cache expiry).
2. Run `pytest backend/tests/test_diagnostics.py backend/tests/test_scheduled_jobs.py backend/tests/test_mcp_admin.py backend/tests/test_mcp_audit.py` locally/CI. These inject synthetic container OOM/restart, scheduler failure/recovery and collector gaps without affecting real user jobs. They verify redaction, retention, stale/missing sources, provider errors, per-call auditing and current-admin revocation.
3. On staging, read the Railway metrics and deployment/scheduler status; verify fresh scheduler history after the next 15-minute invocation. Host diagnostics and their heartbeat apply only to the legacy VPS. Compare the returned build to the current staging deploy. A synthetic unit test alone does not prove the VPS unit runs.
4. With staging's read token configured, compare `admin_edge_summary` to Cloudflare Security Events filtered to `staging.epic-stocks.com` and the returned UTC window. Confirm production traffic never appears in staging counts.
5. Disconnect the staging diagnostic connection or remove its admin membership and confirm calls fail. Reconnect only as needed. Record the live staging results in the PR before promoting to production; repeat the phone checks on the separate production connection after its approved deployment.

### GitHub Actions secrets and variables required

For normal Railway releases GitHub needs environment-scoped `RAILWAY_STAGING_DEPLOY_TOKEN` and `RAILWAY_PRODUCTION_DEPLOY_TOKEN` secrets (the corresponding transfer tokens are temporary fallbacks until dedicated tokens are tested), and staging `STAGING_DEPLOY_TARGET=railway`. Production is always Railway. Runtime configuration and credentials belong in the correctly scoped Railway services, not auto-generated VPS files; preserve the existing signing and encryption keys. See the [development guide](docs/development-and-operations.md#environment-variables) and the service configuration above. The table below is primarily the legacy VPS/self-hosting deployment configuration, retained for migration and independent self-hosters.

| Name | Type | Description |
|------|------|-------------|
| `VPS_SSH_KEY` | Secret | Private SSH key for the deploy user |
| `VPS_USER` | Secret | SSH username on the VPS |
| `ADMIN_EMAIL` | Secret | Semicolon-delimited admin email(s) |
| `RESEND_API_KEY` | Secret | Resend email API key |
| `RESEND_FROM` | Variable | Optional fallback for Resend before a sender is saved in Site Admin |
| `OIDC_PROVIDERS` | Secret | JSON array of OIDC provider configs (see [OIDC provider configuration](docs/development-and-operations.md#oidc-provider-configuration)) |
| `ACME_EMAIL` | Variable | Email for Let's Encrypt certificate notifications |
| `DIAGNOSTICS_CF_ZONE_ID` | Variable | Optional Cloudflare zone ID for this environment's WAF summary |
| `DIAGNOSTICS_CF_API_TOKEN` | Secret | Optional Analytics read token limited to the zone, never an edit/global token |
| `BACKUP_R2_ACCOUNT_ID` | Variable | Optional deployment default for the Cloudflare account ID; editable in Admin → Backups (§6) |
| `BACKUP_BUCKET` | Variable | Optional deployment default for the R2 bucket; editable in Admin |
| `BACKUP_AGE_RECIPIENT` | Variable | Optional deployment default for the `age1…` public key; editable in Admin; private key stays offline |
| `BACKUP_RETENTION_DAYS` | Variable | Optional deployment default, 30; Admin can override it; newest 7 complete runs are always kept |
| `BACKUP_ACCESS_KEY_ID` | Secret | Optional R2 Object Read & Write key scoped to that one bucket |
| `BACKUP_SECRET_ACCESS_KEY` | Secret | Its secret |
| `STAGING_DEPLOY_TARGET` | Variable | Staging only. Use `hetzner` (default), `both`, or `railway`. |
| `RAILWAY_STAGING_DEPLOY_TOKEN` | Secret | Project token scoped to the Epic Stocks Railway staging environment. |
| `RAILWAY_PRODUCTION_DEPLOY_TOKEN` | Secret | Project token scoped to the Epic Stocks Railway production environment. |
| `VPS_HOST` | Variable | VPS hostname or IP |
| `DOMAIN` | Variable | Your domain name |
| `TRUSTED_PROXY_IPS` | Variable | Cloudflare IP ranges for real-IP forwarding |
| `CLIENT_IP_HEADER` | Variable | Header carrying the caller's address. `CF-Connecting-IP` behind Cloudflare. Only safe with the origin firewalled to the proxy. |
| `APP_ENV` | Variable | Optional override for the app, frontend and collector environment. Defaults by ref: `main` → `production`; every other ref, including feature-branch manual dispatches → `staging`. `staging` enables the amber icon, PWA name, banner and Admin label. Local Compose defaults to `production`. |
| `DB_POOL_SIZE` / `DB_MAX_OVERFLOW` | Variable | Optional VPS pool limits. Defaults to `10` / `20` per app process when not set. |


### Direct admin MCP operations

Grant `admin:operate` explicitly on a trusted admin connection to operate Site Admin and Content Admin over MCP without an in-app approval or push code for each action. This includes global content editing, backup settings and operations, account management, connector access policy, sender settings, and encryption rotation. Previously granted scopes retain their original permissions. Private report material requires `admin:reports:sensitive` as well. The Admin MCP still verifies current site-admin membership and records the tool call and each administrative write. After pausing AI connections, already authorized operator connections can still resume access, including after a token refresh.

### Set the Resend sender

Open **Site Admin → System Health → Email sender** in each deployment and save its display name and From address. The app stores this setting in the deployment database and uses it on the next send, including scheduled jobs. Until it is saved, the app uses the existing `RESEND_FROM` value. Both environments can send from the same verified Resend domain with different addresses and separate API keys. After saving each sender, verify it using a test notification to an email-enabled admin account. A syntactically valid sender still needs a verified domain and a key allowed to send from it.

Use `admin_email_sender` to check the connected environment over MCP. `admin_set_email_sender` applies directly with `admin:operate`. `admin_request_email_sender` requires `admin:write` and queues the change for approval through Site Admin → AI Connections or `admin_approve_request` with a push code.

### Multi-app network

Legacy VPS/self-hosting only; active services use Railway private networking. `docker-compose.multiapp.yml` no longer exists. `docker-compose.yml` always joins the shared `proxy` Docker network. The deploy script automatically creates the `proxy` network and manages the infra Caddy container — no separate compose file or manual setup is required.

### Server-generated secrets

Legacy VPS/self-hosting only. On Railway the existing runtime keys live in service-scoped variables; preserve the key/database pairing during recovery. The following are generated once on first deploy, written to `/opt/epic-stocks/.secrets/` (mode 700, files mode 600), and read from there on every subsequent deploy. They never appear in GitHub.

| Location | Description |
|----------|-------------|
| `.secrets/jwt_secret` | 32-byte hex string for JWT signing |
| `.secrets/postgres_password` | 32-byte hex string for the PostgreSQL superuser |
| `.secrets/vapid_private_key` | P-256 EC private key for Web Push |
| `.secrets/vapid_public_key` | Corresponding P-256 public key (served to browsers) |
| `.secrets/key_encryption_key` | KEK that wraps the operational master key stored in the database. Set once, never changes in normal operations. The operational master key itself lives in the `system_settings` DB table and can be rotated live from the admin panel without touching this file. |

On transition from a prior setup, the deploy script seeds `.secrets/` files from the existing `.env` before generating fresh values, so no data loss occurs.

| Step | Status |
|------|--------|
| Caddy config validated in CI before every deploy | ✅ Done |
| Server-generated secrets persisted in `.secrets/`, not GitHub | ✅ Done |
| `.env` written from server secrets + GitHub vars on every deploy | ✅ Done |
| Deploy polls `/api/health` and fails loudly on outage | ✅ Done |
| Swapfile created automatically if missing | ✅ Done |

---

## 5. Uptime Monitoring (Infrastructure — not in this repo)

> This must be configured by whoever operates the deployment. Without it, a broken deploy can go undetected until manually noticed.

CI catches most failures (Caddyfile validation + health polling), but external monitoring catches anything that happens between deploys — server reboots, OOM kills, disk full, upstream issues.

`/api/health` supports unauthenticated GET and HEAD: GET returns `200` with `{"status":"ok"}`; HEAD returns `200` with the same headers and no body. Use GET for a body/keyword check, or HEAD for a status-only check. This is an app liveness check, not a database or maintenance-readiness check. Behind Cloudflare, exempt GET/HEAD on this exact path from browser challenges so monitors reach the app; keep security checks on other routes. Verify through the public hostname with `curl -I https://<your-domain>/api/health`.

For database readiness on the active Railway service, send GET requests to
`/api/health?check=database` on the canonical hostname. It returns HTTP 200
with `{"status":"ok","check":"database"}` when the database and enrolled
recovery ledger are ready, or HTTP 503 with
`{"status":"unready","check":"database"}` when readiness fails. Configure the
monitor to require both HTTP 200 and the `"check":"database"` body marker.
Treat a missing marker as a failed check, even if a rollback serves a
successful liveness response. Invalid or repeated `check` parameters return
HTTP 400. The monitor URL stays the same across deploys and retains the
ordinary origin checks. Deployment workflows continue to use the exact-commit
readiness query.

For the hosted deployment, see the [independent Cloudflare monitor](ops/uptime-monitor/README.md) for database readiness, optional scheduler and anchored backup freshness alerts, and rollout steps. The alternatives below describe generic liveness monitoring.

### Option A: UptimeRobot (free tier)

1. Create an account at [uptimerobot.com](https://uptimerobot.com)
2. Add a new **HTTP(S)** monitor:
   - **URL:** `https://<your-domain>/api/health`
   - **Monitoring interval:** 5 minutes
   - **Alert condition:** response body does not contain `"ok"` OR HTTP status is not 200
3. Add an alert contact (email and/or SMS) — free tier supports email alerts
4. Verify the monitor shows "Up" and test by temporarily returning a non-200 from health check

### Option B: Better Uptime (free tier)

1. Create an account at [betteruptime.com](https://betteruptime.com)
2. Add a **HTTP** monitor for `https://<your-domain>/api/health`
3. Set check frequency to 3 minutes (free tier minimum)
4. Configure on-call escalation with SMS + email

### Option C: Cloudflare Health Checks (paid plans)

1. In Cloudflare dashboard → **Traffic → Health Checks**
2. Create a health check:
   - **URL:** `https://<your-domain>/api/health`
   - **Type:** HTTP
   - **Interval:** 60s (minimum on paid plans)
   - **Expected response:** body contains `ok`
3. Attach a notification policy to send email/webhook on failure

### Goal

Alert within **5 minutes** of downtime. All three options above achieve this on free or low-cost plans.

### Reference deployment status

| Step | Status |
|------|--------|
| External uptime monitor (UptimeRobot / Better Uptime / CF) | ⚠️ Pending |

---

## 6. Backups

### Current Railway backup and recovery

The two private, environment-specific backup workers run nightly at **02:20 UTC**, streaming PostgreSQL 18 dumps through age encryption and uploading encrypted database/secrets files and a manifest under `staging/railway/` or `production/railway/` in the respective R2 backup bucket. The independent locked deletion-ledger service verifies and anchors each manifest before the completed archive is published. The private decryption identity stays offline; each worker has only its own scoped R2 backup credentials and the backup-only ledger token. The web and scheduled-jobs services do not get R2 credentials. Retain JWT, encryption KEK, VAPID and unsubscribe keys with the encrypted archive, never as plaintext objects. Preserve retention and the newest-seven floor.

Admin → Backups and Admin MCP read the worker's bounded status and retained archive inventory from the database. Verify the latest success, age, complete manifest and exact independent anchor; never equate a green deployment, archive upload, or stale receipt with tested restore readiness. Inspect worker cron status/logs for failure or missing publication. The old VPS Configure backups, Back up now and restore-test file controls are not available on Railway; do not use a stale VPS to issue them.

For a Railway archive an authorized recovery operator can list/fetch the exact run with `ops/backup_database.py list --environment staging --source railway` and `ops/backup_database.py fetch --environment staging --source railway --run <run> --dest <new-directory>` (use the matching production environment only for an authorized incident). Verify the independently locked manifest anchor before decrypting or restoring to a **private isolated PostgreSQL 18** database. Preserve the original key/database pairing, reapply all independent deletion intents before opening access, and verify auth, MCP registration/grant continuity, schema, and fictional data read-back. Do not insert the offline age identity into chat, logs, GitHub inputs, or browser-visible configuration. Use the masked recovery flow only where it supports the selected archive and environment; a verified private restore is not a live database switch.

**Recovery boundary:** the original masked VPS recovery and one-time migration flows are not evidence that a Railway-origin archive can be restored and activated independently of Hetzner. That end-to-end drill and same-region failover are tracked in [#1136](https://github.com/rahulshahepic/epic-stocks/issues/1136). Keep the current Railway database authoritative until a separately owner-approved, validated replacement is ready. No production recovery drills. See [recovery acceptance](docs/backup-recovery-acceptance.md).

> Application-level snapshots (last three per user before Excel imports) are not a substitute for off-site backups.

### Legacy VPS backups and recovery

The remainder of this section, including the SSH restore and offline PostgreSQL 16 examples, is preserved for independent VPS self-hosters or legacy archives only. Do not apply it to the authoritative Railway database.

### How the off-site backup works

The Deploy workflow runs `ops/install_backup.sh`, which installs `epic-stocks-backup.timer` (nightly at 03:17 UTC plus up to 20 minutes of jitter, catching up after downtime), the `age` binary and `epic-stocks-backup.path`. Credentials and legacy deployment defaults go to root-only `/etc/epic-stocks/backup.env`. Like diagnostics, installation is best-effort: a failure warns and the app release continues. No backup settings or credentials are required to deploy the application.

Admin saves the non-secret settings as an atomic, size-bounded `settings.json` in `/var/lib/epic-stocks-backup-config`, mounted read/write only at `/run/epic-stocks-backup-config` in the app (`BACKUP_SETTINGS_DIR`). This directory is owned by the app's UID 1000 with mode 0700; settings files use 0600. Once saved, these settings override the public deployment defaults, including an explicit disabled state. They survive redeploys. The path unit starts the fixed backup service on settings changes or a `request.json` written by **Back up now**. The host reads the same stdlib-only schema validator as the app; it rejects unknown fields, private keys, arbitrary endpoints, symlinks and environment mismatches. No shell command, Docker socket, host credentials or systemd access crosses into the app.

Each run:

1. Streams `pg_dump -Fc` from the `db` container straight into [`age`](https://github.com/FiloSottile/age), encrypted to a **public** key. The server can create backups but cannot read them, and no plaintext touches disk.
2. Encrypts a tar of `.secrets/` the same way, **including `key_encryption_key`**. A complete new backup is self-contained for financial-data decryption. The offline age identity plus access to R2 can recover the KEK and the user data, so protect that identity carefully. The KEK is never a plaintext storage object and is not logged. If the KEK is missing, blank or a symlink, the backup fails without publishing a manifest. Older backups with `kek_included: false` still require the original environment's `KEY_ENCRYPTION_KEY`. JWT, VAPID and unsubscribe secrets are included so a restore doesn't sign everyone out, break push subscriptions or invalidate email links.
3. Uploads `<env>/<UTC stamp>/database.dump.age`, `secrets.tar.age`, then `manifest.json` (time, commit, sizes, SHA-256s). Each upload is checked by size; a run without its manifest is incomplete and is never restored from.
4. Prunes runs older than the Admin retention setting (default 30 days), always keeping the newest 7 complete runs, so a timer that stopped for months cannot empty the bucket. Incomplete runs are removed after 2 days.
5. Writes `/var/lib/epic-stocks-backup/status.json` with credential readiness (a boolean), settings revision, attempt/success times, encrypted sizes and duration. Success metadata survives failed attempts. A retention failure leaves the backup successful and records a separate `prune_error`; `pruned_runs` is `null` because cleanup may be partial. The collector copies only bounded, allowlisted metadata into its read-only snapshot. Admin shows these details, warns when no successful upload occurred in 26 hours, and refuses to treat a stale collector snapshot as current. The diagnostic MCP retains its coarse backup state and now includes retention failure/recovery events, with no raw errors or secret values.

Encryption failures stop and reap the local dump/encryption processes and record a failed attempt. `age` error output goes to the service journal for both the database and secrets archive; inspect it with `journalctl -u epic-stocks-backup.service`. Retention failures also warn in that journal; the collector's `backup` state continues to report whether the backup itself succeeded.

The host scripts and shared protocol use only the Python standard library plus the `age` binary. The installer adds `age` even before backup setup so enabling backups in Admin later needs no package installation or redeploy. Package installation has a two-minute timeout; failure warns without blocking the app release. A missing/unwritable handoff leaves Admin controls unavailable. On platforms without the VPS host job, leave `BACKUP_SETTINGS_DIR` unset.

### One-time setup (per environment)

Everything below works from a phone browser. GitHub's mobile app cannot edit environment secrets, so use github.com in the browser (request the desktop site if a settings page is missing).

1. **Make the backup key pair — never on the server.** On a computer: `age-keygen -o epic-stocks-backup-key.txt` (`brew install age` / `apt install age`). **Phone only:** on github.com open this repo → **Code** → **Codespaces** → **Create codespace**, then in its terminal run
   ```bash
   sudo apt-get update -q && sudo apt-get install -y -q age && age-keygen
   ```
   It prints three lines: a comment, the private key (`AGE-SECRET-KEY-1…`) and `Public key: age1…`. Copy **all three** into a password-manager note named *Epic Stocks backup key*, then delete the codespace (**Codespaces** → … → **Delete**) so no copy is left behind. Without the private key the backups are unreadable — by design. One key serves both environments.
2. **Turn on R2:** Cloudflare dashboard → **R2 Object Storage** → enable (Cloudflare asks for a payment method even for the free tier; nightly dumps of this app stay well inside the 10 GB free allowance).
3. **Create the buckets:** `epic-stocks-backup-staging` and `epic-stocks-backup-production`, private, no public access.
4. **Create one API token per bucket:** R2 → **Manage API tokens** → *Create Account API token* → **Object Read & Write**, applied to *that one bucket only*. Copy the Access Key ID and Secret Access Key. Per-bucket tokens mean staging can never touch production backups.
5. **Add just the R2 credentials to the GitHub environment** (Settings → Environments → staging, then production):

   | Name | Kind | Value |
   |---|---|---|
   | `BACKUP_ACCESS_KEY_ID` | Secret | From step 4 |
   | `BACKUP_SECRET_ACCESS_KEY` | Secret | From step 4 |

6. **Deploy** to install the credentials on the host. No destination or encryption settings are required yet. Admin → Backups should show whether the host reported credentials configured. Replacing the R2 credentials later also requires a redeploy; they are never submitted to the application.
7. In **Admin → Backups → Configure backups**, enter the Cloudflare account ID, environment-specific bucket, the `age1…` **public** key and retention days. Check **Enable nightly backups** and save. The host starts a backup without another deploy. The panel may show waiting/in progress before reporting a result; use Refresh after about a minute. **Back up now** requests another run (at most one request per minute), and the nightly timer continues independently of the app. An already-running backup may finish before saved changes take effect.
8. **Do a test restore** once per environment, after changing destination/encryption key, and after any Postgres major-version upgrade. Use [Test restore in a Codespace](#test-restore-in-a-codespace-phone-friendly), which never touches the server. Then confirm that specific run in Admin → Backups → Restore testing. This records your explicit confirmation of an offline test; the application does not decrypt or automatically verify a restore. Changing destination or encryption key removes the old confirmation from the panel.

Existing `BACKUP_R2_ACCOUNT_ID`, `BACKUP_BUCKET`, `BACKUP_AGE_RECIPIENT` and `BACKUP_RETENTION_DAYS` GitHub variables remain supported until the first Admin save. After that, the Admin file takes precedence and deploys do not replace it. Retain or re-enter the non-secret destination settings when rebuilding a lost host; they and the test-restore confirmation live in the host handoff directory, not in the backed-up database.

### Test restore in a Codespace (phone-friendly)

Legacy VPS/PostgreSQL 16 archives only; this example is not the current Railway recovery workflow. For Railway-origin archives, use the isolated PostgreSQL 18 and independent-ledger verification described above. Proves a backup decrypts and loads, without touching the server. Create a codespace on this repo (as in setup step 1) and run in its terminal:

```bash
sudo apt-get update -q && sudo apt-get install -y -q age
docker run -d --name pg -e POSTGRES_PASSWORD=scratch postgres:16-alpine && sleep 5
export BACKUP_R2_ACCOUNT_ID=… BACKUP_BUCKET=epic-stocks-backup-staging \
       BACKUP_ACCESS_KEY_ID=… BACKUP_SECRET_ACCESS_KEY=…
python3 ops/backup_database.py fetch --environment staging --dest restore || exit 1
cat > key.txt   # paste the three lines from the password manager, then press Ctrl-D
age -d -i key.txt restore/database.dump.age | docker exec -i pg pg_restore -U postgres -d postgres --no-owner
docker exec pg psql -U postgres -c "select count(*) from users;"
rm key.txt
```

The count should match the number of users in **Admin**. (Rows' financial columns stay encrypted — this proves the backup is complete, not that the KEK matches; a real restore checks that.) Delete the codespace afterwards; it held the private key.

### Restore procedure

Legacy VPS/self-hosted recovery only, not the authoritative Railway environment. Never switch the hosted canonical route back to a stale source. This needs SSH to the server, so it is a computer task (or a codespace with the deploy SSH key). Run it from there, so the private key never goes to the server. The script needs only Python 3 and the same storage variables:

```bash
export BACKUP_R2_ACCOUNT_ID=… BACKUP_BUCKET=epic-stocks-backup-production \
       BACKUP_ACCESS_KEY_ID=… BACKUP_SECRET_ACCESS_KEY=…
python3 ops/backup_database.py list  --environment production
python3 ops/backup_database.py fetch --environment production --run latest --dest ./restore
```

Use a new or empty directory for each fetch. The default is now `./restore`. The command checks the manifest format, environment and UTC run timestamp, then verifies both encrypted files against the manifest's SHA-256 hashes in a private temporary directory beside the destination. It publishes the directory in one rename. A failed download leaves previous restores untouched. **Stop on any error.** Check storage access and free space, then retry with a fresh path and use that same path below. Continue only after the command prints the expected run and exits successfully.

1. **Prepare the server.** On a new or rebuilt host, run Deploy once to provision the checkout, `.env`, containers and an empty database. Before restoring on any host, stop the app and the scheduled jobs: `ssh root@HOST 'systemctl stop epic-stocks-jobs.timer epic-stocks-jobs.service && cd /opt/epic-stocks && docker compose stop app'`.
2. **Restore the secrets** (skip if the server's own `.secrets/` survived):
   `age -d -i epic-stocks-backup-key.txt restore/secrets.tar.age | ssh root@HOST 'tar -x -C /opt/epic-stocks/.secrets && chmod 600 /opt/epic-stocks/.secrets/*'`
3. **Restore the database**, replacing what is there:
   `age -d -i epic-stocks-backup-key.txt restore/database.dump.age | ssh root@HOST 'cd /opt/epic-stocks && docker compose exec -T db pg_restore -U postgres -d vesting --clean --if-exists --no-owner --single-transaction'`
4. **Migrate and re-apply deletion tombstones.** With the app and scheduler stopped, run `docker compose run --rm --no-deps app python -m alembic -c /app/alembic.ini upgrade head` from the current release checkout so the restored database has the current schema. The backup predates any accounts deleted since it was taken, so the restored database contains them again. Deleting an account records a marker — a hash of the account's sign-in subject only, no email and no financial data — in `deleted-accounts.json` in the backup settings handoff directory (`/var/lib/epic-stocks-backup-config`), which lives outside the database and survives the restore. Run the check explicitly:
   `ssh root@HOST 'cd /opt/epic-stocks && docker compose run --rm --no-deps app python -m tombstone_reapply'`
   The host reports `oldest_retained_utc` after successful retention cleanup that lists the new manifest. Missing inventory (including an older host version) suspends marker pruning. Before switching destinations or keeping offline archives, preserve the deletion ledger separately and reconcile later deletions before restoring any archive outside the current inventory.
   It re-deletes every restored account that was deleted after the backup was taken and prints how many; a non-zero exit means the marker file could not be read — fix that before opening the service, do not skip the step. (The app also applies the markers at startup, so step 5 is a backstop, not a substitute.)
   Off-site backups omit signed-in product usage markers. Before re-opening the site, restart signup-cohort coverage in the restored database with `UPDATE system_settings SET value = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') || '+00:00' WHERE key = 'product_usage_started_at';` (using `psql` against the restored database). This keeps pre-restore signups out of the new cohort denominators. A report will still include restored anonymous request totals.
   Scheduled off-site backups exclude announcement drafts and delivery rows. After migrations finish, reset the notice preference with `UPDATE users SET announcement_email_enabled = false;` before restarting the app or the scheduler. A stale snapshot could otherwise restore a preference withdrawn after the backup.
5. **Re-run the Deploy workflow.** It keeps the restored `.secrets/` files, treats the recovered `.secrets/key_encryption_key` as authoritative, rewrites `.env` from those files, runs `alembic upgrade head` (in case the backup predates a migration) and starts the app. A differing GitHub `KEY_ENCRYPTION_KEY` is reported as a warning but does not overwrite the recovered key. An old backup without the KEK requires the original key from GitHub or the surviving host before recovery can proceed. Never generate a replacement KEK for a restored encrypted database. Keep the recovered key in secure owner custody; do not print it or paste it into a workflow input or issue.
6. **Verify:** `curl https://<domain>/api/health`, sign in, and check that a dashboard shows the expected figures (decryption works only if the KEK matches).

For a **scratch test restore**, restore into a separate database instead (`createdb -U postgres restore_test` inside the `db` container, then `-d restore_test` in step 3) and compare `select count(*) from users;` with production. Drop it afterwards.

### Hetzner snapshots (optional)

Hetzner automated backups (server → **Backups**, ~20% of server cost, 7 daily) restore the whole machine fastest, but sit in the same account as the server. Take a manual snapshot before risky infrastructure changes.

Keep the restored host isolated and stop `epic-stocks-jobs.timer` and `epic-stocks-jobs.service` before opening it to users or outbound mail. With the app stopped, apply migrations and the notice preference reset above, then run `DELETE FROM email_announcements;`. This clears drafts and delivery rows through the foreign key. A draft or failed row restored from an old snapshot could already have been sent later. Re-run Deploy to restart the services after these steps.

### Reference deployment status

Railway production cutover and recurring anchored backup verification are documented in [#1171](https://github.com/rahulshahepic/epic-stocks/issues/1171). Inspect current worker receipts and ledger anchors each time. Provider-independent recovery and legacy retirement remain tracked in [#1136](https://github.com/rahulshahepic/epic-stocks/issues/1136).

---

## 7. Runbook

### Health check fails after deploy

For active Railway: inspect the exact GitHub Deploy run, Railway web build/pre-deploy migration and readiness logs, service health, private PostgreSQL and ledger availability and tunnel readiness. Check canonical `/api/health` and Admin Deployment; do not expose a direct public origin or restart the stale source. If a web build is bad, follow the reviewed deployment rollback path below. Do not restart a database or run migrations manually as a first diagnostic step.

The legacy VPS deploy job will print diagnostics and exit 1. Legacy/self-hosted steps to investigate:

1. Check the GitHub Actions log for the printed `docker compose ps` and `docker compose logs` output
2. SSH into the VPS: `ssh <user>@<host>`
3. In `/opt/epic-stocks`:
   ```
   docker compose ps
   docker compose logs --tail=100
   ```
4. Check if a migration ran:
   ```
   docker compose exec db psql -U postgres -d vesting \
     -c 'SELECT version_num FROM alembic_version;'
   ```

### Rolling back after a failed deploy

For deployments with rollback tags, locate the last healthy Deploy run for the
environment and compare its commit with the result of
`git ls-remote origin refs/tags/deployed/production/<run-id>` (use `staging`
for non-main branches). Use the run ID from the Actions URL. A successful
deployment records the run commit even if the branch later advances.

Only the separate record-deployment job gets `contents: write` via the automatic
GitHub token. It needs no VPS credentials or new secret. If this job fails,
the deployment job already succeeded. Check the running build and tag permissions
before treating the failure as an outage. A retry accepts an existing tag only
at the expected commit. Never move a conflicting tag. Do not redeploy to
repair a missing tag.

Record the failed Deploy run, the last healthy release SHA, and the current
and target Alembic revisions. For a code-only failure on a shared environment,
revert through the usual PR and Deploy workflow. An older run that includes
the commit check stops if the branch has advanced. Runs created before that
check was added can still fetch the current branch tip and report the old
run's SHA. Their reported build SHA alone cannot verify which code deployed.
A rollback across a schema change needs a reviewed recovery path through Deploy and a
known-good database backup. Check each downgrade for data loss first.

#### Scratch rollback drill

The following original scratch procedure exercises legacy VPS/Compose recovery. Railway failure/restore drills must use isolated Railway services and fictional data; do not run against live production.

Use a disposable host or VM with its own Docker daemon, scratch credentials,
and a database seeded with fictional data. The Compose project uses fixed
container names and host paths. Start from the newer release and record the
application SHA and Alembic revision. Use two known release SHAs from the
same branch. Before timing the rollback, determine the target revision from
the older release's own migration files. Build it under a separate image tag
so the active scratch app still has the newer migration files.

```bash
read -r -p 'Previous healthy release SHA: ' previous_ref
previous_sha=$(git rev-parse --verify "$previous_ref^{commit}")
previous_checkout=$(mktemp -d)
git worktree add --detach "$previous_checkout" "$previous_sha"
previous_image="epic-stocks-rollback-target:$previous_sha"
docker build --tag "$previous_image" "$previous_checkout"
docker run --rm --network none --entrypoint python "$previous_image" \
  -m alembic -c /app/alembic.ini heads
read -r -p 'Target Alembic revision from the head above: ' previous_revision
test -n "$previous_revision"
git worktree remove "$previous_checkout"
```

Proceed when the older image reports exactly one head and the target revision
is recorded. Start timing before step 1 and stop after the application checks.

1. Record the running database revision:

   ```bash
   docker compose exec -T db psql -U postgres -d vesting -Atc \
     'SELECT version_num FROM alembic_version;'
   ```

2. Stop the scratch app. If the database revision changed, use the newer
   application image, which contains the migration being reversed. Run the
   downgrade only after reviewing that revision's downgrade and confirming
   the scratch database has a recovery point.

   ```bash
   docker compose stop app
   docker compose run --rm --no-deps app \
     python -m alembic -c /app/alembic.ini downgrade "$previous_revision"
   ```

   Skip the downgrade command when both releases use the same revision. Check
   the revision again before proceeding.

3. From the same scratch checkout, start the previous application revision
   with automatic startup migrations disabled:

   ```bash
   git switch --detach "$previous_sha"
   git rev-parse HEAD
   COMMIT_SHA="$previous_sha" RUN_MIGRATIONS_ON_STARTUP=0 \
     docker compose up -d --build --wait --wait-timeout 120
   docker compose exec -T app printenv COMMIT_SHA
   docker compose exec -T app curl -fsS http://localhost:8000/api/health
   ```

4. Confirm the running SHA and expected schema revision. Exercise a
   database-backed application path with a fictional user, in addition to the
   health endpoint. Record elapsed time, observed results, and deviations on
   issue #820. In the same session, follow
   [Test restore in a Codespace](#test-restore-in-a-codespace-phone-friendly)
   with a staging backup. Record the run timestamp and restore result. Keep
   the offline key and restored records out of the issue.

The [Recovery drill](.github/workflows/recovery-drill.yml) automates the
code-only scratch rollback and backup/restore checks. A pull request changing
the drill or backup code uses a private temporary filesystem store without
deployment credentials. The corresponding trusted push to `staging` runs the
same checks with the staging R2 credentials in the `staging` GitHub
environment, using the non-secret `BACKUP_R2_ACCOUNT_ID` environment variable.
The drill never starts a VPS deployment, publishes a service port, or uses
production credentials. The disposable hosted runner generates fictional
accounts and a fresh age identity; the identity never reaches an app container
and is discarded when the drill ends. All R2 operations, including retention
and cleanup, are confined to `drills/<run-id>-<attempt>/`, outside nightly backup
prefixes. The restore uses a separate database and exercises the explicit
tombstone reapplication command after verifying the deleted account was in
the archive. The job summary records the rollback elapsed time, commit SHAs,
schema revision, exact backup run timestamp and restore outcome. It does not
constitute verification of a permanent offline key or a production backup.

The older release is the PR base for uncredentialed checks and the previous
staging commit for trusted runs; both must be exact ancestor commits and have
unchanged migration files and the same database revision. The older build is
rebuilt from its own checkout before timing begins. A migration mismatch
fails closed; do not automate an unreviewed downgrade. Use the manual,
reviewed schema-changing procedure above when a downgrade is necessary.
The drill uses the same Compose and backup/restore functions as the runbook,
but uses a local E2E-only fictional login, a namespaced store adapter and a
separate restore database on the hosted runner rather than real deployment
credentials or a Codespace. A passing local drill is not evidence of a
successful R2 upload: require the trusted staging run.

Use the drill evidence to factor repeatable checks into the Deploy workflow.
Keep schema-changing recovery behind the existing production approval gate.

### Service is up but behaving incorrectly

- Check error logs in the admin dashboard → Error Logs section
- On Railway, check the matching web service deployment/logs and Cloudflare Tunnel/edge state; use the Admin scheduler and backup status for workers.
- For legacy VPS self-hosting only, check `docker compose logs app --tail=200` and `docker compose logs caddy`.

### OOM kill / server unresponsive

- On Railway check service CPU/memory/volume/replica telemetry, deployment failure/restart events, database health and connection saturation. Scale or roll back compute through the approved release process after diagnosis; do not restart the database or legacy writer blindly.
- Legacy VPS only: the deploy job creates a 2 GB swapfile on first run; verify it's still active: `swapon --show`
- Check memory: `free -h` and `docker stats`
- If the DB container was OOM-killed, PostgreSQL will recover on restart: `docker compose restart db`

### ChatGPT portfolio UI

Set the optional `CHATGPT_UI_ORIGIN` in the enrolled Railway web service; the legacy VPS workflow carries the GitHub variable into its `.env` and container. For public UI submission it must be a unique HTTPS origin owned by this plugin; omit it during development to use the host sandbox. After a tool/resource metadata change, refresh the connection in ChatGPT Plugins. See [host acceptance and rollout](docs/chatgpt-plugin.md).


## Public MCP setup discovery

The exact public-document exception to the Cloudflare crawler challenge is versioned in `ops/cloudflare_mcp_discovery.json`; [Public MCP discovery at Cloudflare](docs/connecting-ai.md#public-mcp-discovery-at-cloudflare) documents scope and verification. It affects only GET/HEAD of the enumerated setup documents and credential-free connector packages on official hostnames. Keep OAuth and account authorization in the app, and do not exempt `/api/`, reset/seed mutations or arbitrary URL prefixes. The deployed app serves the setup documents before login; both staging and production retain separate MCP issuers and account stores.


## Optional onboarding collection

Use admin MCP `admin_onboarding_funnel` for UTC attempt cohorts and collection
health. The report supplies recommended actions, capacity, expired linkage,
last scheduled cleanup and the last fixed-code measurement write failure.
Counts describe opted-in attempts, not unique employees or verified accuracy.
No attempt keys, account bindings or financial values are exposed.

`admin_pause_onboarding` previews by default; confirm to pause collection and
erase all temporary attempt keys. Aggregate history remains. Use
`admin_cleanup_onboarding` (preview then confirm) to remove expired keys and
aggregate history past 180 days. The normal scheduler runs cleanup every
invocation (normally 15 minutes); a cleanup failure does not stop reminders or
other scheduled jobs. Expired keys are rejected even before physical cleanup.

Resume with `admin_request_resume_onboarding`: it creates a request for the
existing human approval flow; an assistant cannot approve it. A browser admin
can also use the report's confirmation controls. Resuming never overrides a
user's opt-out or DNT. Every admin action is journalled. If measurement write
failures recur, investigate the fixed `onboarding_measurement_unavailable`
server warning and database/schema health; do not collect request bodies or
financial records for this diagnosis. The report's last-failure timestamp is
historical evidence and remains visible after recovery.

### Private support reports

The scheduled database backup excludes the contents of `sensitive_reports`
and `sensitive_report_documents`. Deploy verifies the installed backup
executable before running migrations. Report stubs and access audit records can
remain in backups. The service refuses access once material is 30 days old.
Daily maintenance deletes expired ciphertext and wrapped keys. Account
deletion or an approved admin purge removes it sooner. See
[problem reporting architecture](docs/problem-reporting.md).

## Bot access for public pages

1. Identify the intended automated readers for each new page. Connector
   reviewers, assistants fetching a page on request, search crawlers, and
   training crawlers have different purposes. Keep account data and private
   pages behind their existing access controls.
2. For pages intended for automated readers, check the deployed `robots.txt`
   and fetch the exact HTTPS URL without cookies or JavaScript. Check that
   GET returns the expected content, since an app shell or an edge challenge
   can mask a routing or access problem. Check HEAD when the page supports it.
   A probe with a bot user-agent checks that request pattern. Use Cloudflare
   events or real crawler traffic to confirm verified-bot behavior when available.
3. If Cloudflare blocks an intended reader, inspect the live rules and the
   blocking product, then attempt the narrowest applicable change through
   authorized Cloudflare access. Prefer an exact public path and GET/HEAD
   on the affected hostname. Verify on staging first, record the exact proposed
   production rule change in the PR, and obtain Rahul's explicit approval before
   applying it to production. Preserve the site's training crawler policy and
   protections for authentication and private routes. The
   [historical directory review rules](ops/cloudflare_directory_review.json)
   illustrate scoped exceptions. Re-read the live rules before making a change.
4. Re-test after the change and record the outcome in the PR. If you lack
   access, or the Cloudflare product cannot make a scoped exception, report
   the specific blocker and the required change.

## OpenAI plugin domain verification

OpenAI's submission verifier fetches `/.well-known/openai-apps-challenge` without
cookies. The app serves the exact public token on the configured production and
staging domains. Keep it in place through review. If a replacement submission
issues a new token, update `OPENAI_APPS_CHALLENGE` and its test together.

Cloudflare's **No bots on non mcp** rule challenges this path. For staging,
append `and not` followed by the predicate below to the parenthesized live
expression of that rule. Append `or` followed by the same predicate to the
parenthesized live expression of **Browser Integrity Check exception for public
MCP discovery**. Preserve each rule's action and settings.

```text
(http.host eq "staging.epic-stocks.com" and http.request.method in {"GET" "HEAD"} and http.request.uri.path eq "/.well-known/openai-apps-challenge")
```

After staging verification and explicit production approval, extend this
predicate in both rules by replacing the host clause with
`http.host in {"staging.epic-stocks.com" "epic-stocks.com"}`. Re-read the live
expressions before editing them.

After deploying to each host, use an anonymous GET with an empty user agent.
Require HTTP 200, `text/plain`, and a byte-for-byte match with the token issued
by the submission portal before selecting **Verify Domain**.

## Directory reviewer staging acceptance

The tracked Deploy workflow invokes `python -m directory_reviewer_smoke` inside
the running app **only on staging** after service health and routing restoration.
The module additionally requires `APP_ENV=staging` and the exact staging domain,
and refuses production before database/network work. It uses the existing
fictional fixture provider and audited management services; no permanent review
passwords, admin sessions or new deployment secrets are provisioned. Temporary
accounts have one-day expiration and are removed with their OAuth registrations
in `finally`. Only coarse status/phase information is logged, never credentials,
tokens, document content or financial results.

The acceptance flow traverses public HTTPS, including Cloudflare, and therefore
will deliberately fail if reviewer login is challenged. Review
`ops/cloudflare_directory_review.json` before narrowly exempting documentation
GET/HEAD and reviewer login GET/POST from inappropriate browser challenges. Keep
application authentication, CSRF and rate limiting intact. The staged recipe
must use only the staging hostname; production changes remain a separate release
gate. Re-read live rule versions before applying a patch. If cleanup fails,
inspect the system journal for the acceptance-created reviewer IDs and revoke/
delete only those restricted fictional accounts through the admin controls.

Permanent production reviewer credentials are provisioned deliberately by the
administrator after approved deployment, never by the Deploy workflow. Existing
production approval protections are unchanged. See `docs/DIRECTORY_REVIEWERS.md`
and `submissions/README.md` for lifecycle and submission instructions.

The read-only `Submission packages` Actions workflow validates/package-builds
allowlisted public files and uploads ZIP artifacts for 30 days. It has no
production environment, deployment rights, or credentials. Source updates can
regenerate the artifacts without storing duplicate screenshots in Git.
