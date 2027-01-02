# Development and deployment

[← Project overview](../README.md) · [All guides](../README.md#guides)

## Contributing and review

Contributors and coding agents must read [AGENTS.md](../AGENTS.md) and
[the PR review policy](../REVIEW_POLICY.md) from current staging. CLAUDE.md is a
compatibility entry point to these same instructions.
Open feature PRs against `staging`; production PRs must come from `staging`.
Collaborator merges require Rahul's code-owner approval after review by
ChatGPT/Codex or Claude. Rahul and agents using his authenticated account may
merge without a formal approval; required CI still applies. The policy includes
the exact GitHub ruleset setup and verification steps.

## For Site Operators

### Tech Stack

| Layer | Technology |
|-------|-----------|
| Backend | Python 3.12, FastAPI, SQLAlchemy, PostgreSQL (Alembic migrations) |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS 4, Recharts |
| Auth | OIDC PKCE (any provider) → BFF session cookie (HttpOnly, XSS-safe); OAuth 2.1 authorization server + MCP server for AI connectors |
| Hosted deployment | Railway (private web, PostgreSQL 18, Redis and workers) + Cloudflare private tunnels and R2; Docker Compose/Caddy for local development or independent VPS hosting |
| Tests | pytest (backend), Vitest + RTL (frontend), Playwright (E2E) |

---

### Quick Start (Local Development)

**Prerequisites:** Python 3.12+, Node.js 20+, and at least one OIDC provider configured.

```bash
# Copy env template and fill in OIDC_PROVIDERS (minimum required)
cp .env.example .env

# Backend
cd backend
pip install -r requirements.txt
uvicorn main:app --reload --port 8000

# Frontend (separate terminal)
cd frontend
npm install
npm run dev
```

The backend creates `data/vesting.db` (SQLite) automatically on first run. The dev server proxies `/api` to `localhost:8000`. To reset: `rm backend/data/vesting.db`.

---

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `JWT_SECRET` | Yes (local) | Random secret for signing JWT tokens. Provision in the appropriate runtime service; preserve existing keys on recovery. Legacy VPS deploys generate missing values. |
| `OIDC_PROVIDERS` | Yes | JSON array of OIDC provider configs — see [OIDC Provider Configuration](#oidc-provider-configuration). |
| `CHATGPT_UI_ORIGIN` | No | Unique HTTPS component origin for ChatGPT UI submission. Omit for development to use the host sandbox. |
| `DATABASE_URL` | Yes (prod) | PostgreSQL DSN. Railway uses the private environment database reference; Docker Compose sets this automatically from `POSTGRES_PASSWORD`. |
| `RUN_MIGRATIONS_ON_STARTUP` | No | Defaults to `1` for local PostgreSQL development. The Hetzner deploy workflow sets it to `0` after running Alembic once in its isolated deploy step. Keep it `0` on both active Railway web services; their dedicated `python -m railway_staging_migrate` and `python -m railway_production_migrate` pre-deploy commands run Alembic once. SQLite tests still create their tables. |
| `RAILWAY_STAGING_ORIGIN_SHA256` | Railway staging web | SHA-256 hex digest of the randomly generated Cloudflare staging origin proof, not the header value. Set only on Railway staging web; fail closed when missing or invalid. See [origin setup](../OPERATIONS.md#railway-staging-http-and-origin-parity). |
| `RAILWAY_STAGING_ORIGIN_PREVIOUS_SHA256` | No | Previous origin proof digest accepted only during a controlled staging rotation. Remove after the new proof is live. |
| `RAILWAY_PRODUCTION_ORIGIN_SHA256` | Railway production web | Unset by default. Set the SHA-256 hex digest of the production Cloudflare origin proof on the enrolled web service. A missing or invalid digest blocks the pre-deploy command and refuses canonical requests. See [production origin configuration](../OPERATIONS.md#railway-production-candidate-pre-cutover-1136). |
| `RAILWAY_PRODUCTION_ORIGIN_PREVIOUS_SHA256` | No | Unset by default. Set the previous production origin digest on the web service during a controlled rotation, then remove it once the new proof is live. |
| `RAILWAY_PRODUCTION_CANDIDATE_PAUSED` | Active Railway production web | Unset by default, which keeps the candidate held. Set to `0` together with `RAILWAY_PRODUCTION_WRITES_ENABLED=1` only at the approved activation. |
| `RAILWAY_PRODUCTION_WRITES_ENABLED` | Active Railway production web | Unset by default, which keeps writes disabled. Activation requires this to be `1`, the candidate pause flag to be `0`, and the independent production ledger to be ready. |
| `RAILWAY_PRODUCTION_LEDGER_TOKEN` | Active Railway production web and production ledger service | Unset by default. Share this 43-character URL-safe secret between the production web and private ledger services for readiness and deletion appends. |
| `RAILWAY_PRODUCTION_BACKUP_TOKEN` | Production ledger service and production backup worker when configured | Unset by default. Share this separate 43-character URL-safe secret between the private ledger service and the backup worker for backup manifest anchoring. Keep it out of the web service. |
| `RAILWAY_PRODUCTION_BACKUP_ENABLED` | To run Railway production backup | Unset by default. Set to `1` only on the enrolled backup worker, after the database and authoritative recovery keys are verified. The worker also needs the production R2 credentials, the same ledger epoch as the private ledger, and its backup-only token. |
| `RAILWAY_PRODUCTION_JOBS_ENABLED` | To run Railway production jobs | Unset by default. Set to `1` after the approved writer handoff, on the dedicated Railway scheduler only. That worker also requires the active web pause and write flags and the private production database URL. |
| `HEARTBEAT_SCHEDULER_KEY` | No | Optional 32-byte hex secret shared only by the enrolled Railway scheduler and its matching environment’s [Cloudflare monitor](../ops/uptime-monitor/README.md). Signs timestamps for successful scheduler runs. |
| `HEARTBEAT_BACKUP_KEY` | No | Separate optional 32-byte hex secret shared only by the enrolled Railway backup worker and its matching environment’s Cloudflare monitor. Signs timestamps after the backup is anchored and its manifest is published. |
| `BACKUP_SETTINGS_DIR` | No | Legacy VPS-only non-secret host handoff directory for Admin backup controls; omit on Railway, where worker receipts are stored in the database. VPS Compose sets `/run/epic-stocks-backup-config`, backed by `/var/lib/epic-stocks-backup-config` on the host. Omit on deployments without the host job; backup controls are then read-only/unavailable and the rest of Admin still works. No R2 credentials belong here. |
| `DB_POOL_SIZE` / `DB_MAX_OVERFLOW` | No | PostgreSQL connections per app instance: defaults to 5 pooled and 5 extra at peak for local or request-based hosting. The Hetzner deploy writes 10 pooled and 20 extra (overridable with GitHub environment variables) to preserve its prior concurrency capacity. Keep the combined ceiling across web instances and jobs below the database's connection limit. |
| `DIAGNOSTICS_GITHUB_REPOSITORY` | No | Public `owner/repo` for bounded Deploy run metadata. Set automatically to this repository by the VPS workflow. When unset on Railway, the app uses the connected repository from `RAILWAY_GIT_REPO_OWNER` and `RAILWAY_GIT_REPO_NAME`. No GitHub token. Staging queries `staging`, production queries `main`. |
| `DIAGNOSTICS_CF_ZONE_ID` | No | Cloudflare zone ID for hostname-scoped WAF summaries. Set in the enrolled Railway web service, or the GitHub environment variable for legacy VPS. |
| `DIAGNOSTICS_CF_API_TOKEN` | No | Server-side Cloudflare Analytics read token restricted to the relevant zone. Set in the enrolled Railway web service, or its GitHub environment secret for legacy VPS; absent/denied credentials report source unavailable. Never use an edit or global token. |
| `DIAGNOSTICS_HOST_FILE` | No | Optional local-test override of `/run/epic-stocks-diagnostics/host.json`; deployed app uses the read-only host snapshot mount. |
| `SAMPLE_SYSTEM_METRICS` | No | Defaults to `1` for the Hetzner app's 15-minute CPU/RAM sampler. Set to `0` on Railway; use the scheduled Railway service metrics collector instead. |
| `REDIS_URL` | No | Redis connection string for the L2 timeline cache (e.g. `redis://redis:6379/0`). When set, computed timelines are cached and pre-warmed after data writes; shared across replicas while Redis runs. Railway staging and production disable RDB and AOF and run without a mounted cache volume. The `redis` service in `docker-compose.yml` disables persistence and uses tmpfs for cache storage. If the first connection fails, the cache and rate limiter each retry on the next use after 30 seconds. Each process allows one background retry per pool. The triggering request also uses fallback until a subsequent request can use the recovered connection. Other requests use the local cache and existing per-process or database rate limits during recovery. Fallback counts are separate from Redis counts. New writes resume cache warming after reconnection. Reads recompute missing timelines on demand. |
| `POSTGRES_PASSWORD` | Yes (local) | PostgreSQL password. Provision in the appropriate runtime service; preserve existing keys on recovery. Legacy VPS deploys generate missing values. |
| `KEY_ENCRYPTION_KEY` | Required by `docker-compose.yml` and when `APP_ENV=production` | Wraps the operational master key used for per-user AES-256-GCM encryption. Use a key generated with `openssl rand -hex 32` when setting up a new database. Keep the exact existing key for an existing database. Startup requires 64 hex characters and rejects obvious repeats. See the upgrade precautions in OPERATIONS.md before migrating. Railway stores the existing KEK in scoped runtime configuration; the legacy VPS deploy uses the GitHub environment secret only to seed a fresh host, then treats `.secrets/key_encryption_key` as authoritative. |
| `LEGACY_MASTER_KEY` | No | One-time migration aid. Set to the old `ENCRYPTION_MASTER_KEY` value on first deploy after upgrading to the two-level key hierarchy; unset after first successful boot. |
| `ADMIN_EMAIL` | No | Semicolon-delimited email(s) granted admin access on login. |
| `VAPID_PUBLIC_KEY` | No | Required for push notifications. Provision in the appropriate runtime service; preserve existing keys on recovery. Legacy VPS deploys generate missing values. |
| `VAPID_PRIVATE_KEY` | No | Required for push notifications. Provision in the appropriate runtime service; preserve existing keys on recovery. Legacy VPS deploys generate missing values. |
| `EMAIL_PROVIDER` | No | `resend` (default) or `smtp` |
| `RESEND_API_KEY` | No | Enables email notifications via Resend |
| `RESEND_FROM` | No | Bootstrap sender address for Resend. The setting saved in Site Admin takes precedence |
| `SMTP_HOST` | No | SMTP server hostname (when `EMAIL_PROVIDER=smtp`) |
| `SMTP_PORT` | No | SMTP port, default 587 |
| `SMTP_USER` | No | SMTP username |
| `SMTP_PASSWORD` | No | SMTP password |
| `SMTP_FROM` | No | Sender address for SMTP emails |
| `APP_URL` | No | Public app URL included as a link in email notifications |
| `ACME_EMAIL` | No (prod) | Legacy VPS: email for Let's Encrypt certificate expiry notifications. Set as a GitHub Actions variable. |
| `TRUSTED_PROXY_IPS` | No (prod) | Legacy VPS: Cloudflare IP ranges passed to Caddy for real-IP forwarding. Set as a GitHub Actions variable. |
| `CLIENT_IP_HEADER` | No | Header carrying exactly one address, put there by the proxy in front — `CF-Connecting-IP` behind Cloudflare. Set it and `TRUSTED_PROXY_HOPS` stops mattering, because there is no counting to get wrong. **Only safe when the origin cannot be reached except through that proxy** (firewall the origin to the proxy's ranges); otherwise anyone can forge it and mint a fresh rate-limit bucket per request. Check the result at `GET /api/admin/client-ip`. |
| `TRUSTED_PROXY_HOPS` | No | How many trusted reverse proxies sit in front of the app, so anonymous rate limits can be keyed on the real caller instead of the proxy. `0` (default) ignores `X-Forwarded-For` entirely — correct for a directly-exposed app. `1` for Caddy alone, `2` when Cloudflare proxies to Caddy. docker-compose defaults it to `1`. |
| `MUTATION_RATE_LIMIT` | No | Writes (POST/PUT/PATCH/DELETE on `/api/…`) one signed-in account may make per minute. Default `120` — far above any real session, and a ceiling on how fast one account can grow the database. Shared across replicas when `REDIS_URL` is set, per-process otherwise. |
| `PDF_PARSE_SLOTS` | No | Statement PDFs parsed at once. Default `3`. Extraction is the most expensive thing an anonymous caller can reach (`POST /api/trial/analyze` takes no session) and a bounded parse still costs ~65 MB, so slots are taken without waiting and a full set sheds load with `503` instead of queueing behind the request. Raise it only with the container's memory limit. |
| `EVENT_CACHE_WORKERS` | No | Threads that recompute cached timelines in the background. Default `4`. Cache invalidations are coalesced into one queue drained by this pool, so a burst of writes never spawns a thread per write. |
| `INVITE_TOKEN_SECRET` | No | Key for the HMAC verifiers that replace plaintext invitation tokens in the database. Falls back to `JWT_SECRET`. Rotating it invalidates outstanding invitations and hides stored short codes — revoke and re-send. |
| `PUSH_ALLOW_PRIVATE_ENDPOINTS` | No | Set to `1` for local development against a push relay on a private address. Never set in production: it disables the SSRF check on push subscription endpoints. |
| `PUSH_ALLOWED_HOSTS` | No | Comma-separated hosts that may be used as push endpoints. Defaults to the browser push services (FCM, Mozilla autopush, Apple, WNS); an entry starting with `.` matches any subdomain. Set to `*` to accept any public host — only needed for a browser whose push service is not in the built-in list. |
| `MCP_ACCESS_TOKEN_MINUTES` | No | Lifetime of a connector access token. Default `60`; refresh tokens carry the connection beyond that. Whether AI connections are on, and which providers may connect, are **not** environment variables — they are admin settings, see [AI Connections](administration.md#ai-connections-admin). |
| `COMMIT_SHA` | No | Git commit SHA injected at Docker build time and set automatically by the deploy workflow. Displayed as a 7-character hash in Admin and Settings. The enrolled Railway production web service reports the running commit in `RAILWAY_GIT_COMMIT_SHA` for its API and Admin MCP build identity. |
| `APP_ENV` | No | `staging` enables the amber staging icon, PWA name and header banner. The GitHub `vars.APP_ENV` override wins when set; otherwise the VPS workflow defaults `main` to `production` and other refs (including feature-branch manual dispatches) to `staging`. Local Compose defaults to `production`. The frontend, app and collector use the same resolved value. |

---

### OIDC Provider Configuration

The ID token must contain a nonblank string subject, an `email` without surrounding whitespace and the JSON boolean `email_verified: true`. A username cannot substitute for a verified address. Providers that return verification as a string must map it to a boolean before sign-in. Optional `name` and `picture` claims must be strings or null.

Set `OIDC_PROVIDERS` to a JSON array of provider objects:

```bash
OIDC_PROVIDERS='[{"name":"google","label":"Google","client_id":"YOUR_ID.apps.googleusercontent.com","client_secret":"YOUR_SECRET","discovery_url":"https://accounts.google.com/.well-known/openid-configuration"}]'
```

Each object supports:

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Internal identifier (e.g. `"google"`, `"azure"`) |
| `label` | Yes | Text on the sign-in button (e.g. `"Google"`) |
| `client_id` | Yes | From your IdP's app registration |
| `discovery_url` | Yes | OIDC discovery endpoint (`.well-known/openid-configuration`) |
| `client_secret` | No | Omit for PKCE-only / native-app clients |
| `scopes` | No | Defaults to `["openid","email","profile"]` |
| `subject_claim` | No | Defaults to `"sub"`. Set to `"oid"` for Azure Entra ID |
| `prompt` | No | OIDC `prompt` value. Defaults to `"select_account"` so users always get the account chooser instead of being silently re-signed-in as their last account. Set to `""` to omit it |

Multiple providers show as separate "Sign in with X" buttons. Redirect URI to register in your IdP: `https://yourdomain.com/auth/callback`

Sign-in uses the ID token directly, with no separate UserInfo call. Discovery and signing keys are cached only after validation. If the provider times out, returns unusable metadata or reports a server error, sign-in returns HTTP 503. Start a fresh sign-in when the provider recovers. Rejected codes and invalid tokens return HTTP 401. Check the server warning log for the provider name and HTTP status or failure class. Provider response bodies are omitted.

**Example — Google + Azure Entra ID:**
```json
[
  {
    "name": "google",
    "label": "Google",
    "client_id": "YOUR_ID.apps.googleusercontent.com",
    "client_secret": "YOUR_SECRET",
    "discovery_url": "https://accounts.google.com/.well-known/openid-configuration"
  },
  {
    "name": "azure",
    "label": "Contoso Azure AD",
    "client_id": "YOUR_AZURE_CLIENT_ID",
    "discovery_url": "https://login.microsoftonline.com/YOUR_TENANT_ID/v2.0/.well-known/openid-configuration",
    "subject_claim": "oid"
  }
]
```

For local development, generate VAPID keys with:
```bash
npx web-push generate-vapid-keys
```

The login page fetches available providers from the backend at `GET /api/auth/providers` — no frontend env vars needed.

---

### Production Deployment

Hosted staging and production run on Railway with private Cloudflare Tunnels, separate PostgreSQL 18 and private, memory-only Redis, dedicated ledger/backup/scheduler services, and separately scoped runtime configuration. Normal releases use GitHub Actions `.github/workflows/deploy.yml`: staging deploys the exact tested commit with `STAGING_DEPLOY_TARGET=railway`; production publishes only the approved main commit. Disable Railway's automatic GitHub source deployments so the GitHub environment approval cannot be bypassed.

Use the dedicated staging/production project tokens `RAILWAY_STAGING_DEPLOY_TOKEN` and `RAILWAY_PRODUCTION_DEPLOY_TOKEN` (transfer tokens are temporary fallbacks). Store runtime settings in the enrolled services, not in the VPS checkout or a shared environment containing all secrets. Use the web pre-deploy Alembic command, private provider readiness probe and exact canonical health verification before rolling out the workers. The scheduler and nightly backup worker remain separate from web replicas. See [current operations](../OPERATIONS.md#active-hosted-architecture-since-december-27-2026), [production deploy procedure](../OPERATIONS.md#routine-production-deploy-after-railway-cutover) and [backup and recovery](../OPERATIONS.md#6-backups).

Do not switch back to the frozen Hetzner databases. The following VPS instructions are retained solely for independent self-hosters and legacy recovery, not for hosted staging or production.

#### First-time VPS setup

```bash
curl -fsSL https://get.docker.com | sh
mkdir -p /opt/epic-stocks/data
cd /opt/epic-stocks
git clone <repo-url> .
```

Set secrets as GitHub Actions variables — the deploy workflow writes `.env` automatically on every push to `main`. **Never create `.env` on the VPS manually.** Manual changes get overridden by the next deploy and leave the repo out of sync with reality. Every fix must go through code → PR → merge → deploy.

#### GitHub Actions secrets and variables

For the active Railway deployments, the necessary normal CD settings are the two scoped Railway deploy tokens above and staging's `STAGING_DEPLOY_TARGET=railway`. The table below describes primarily legacy VPS deployment/bootstrap variables. Railway runtime values belong to the matching Railway services, and backup/ledger credentials belong only to the dedicated workers.

| Name | Type | Description |
|------|------|-------------|
| `VPS_SSH_KEY` | Secret | Private SSH key for the deploy user |
| `VPS_USER` | Secret | SSH username on the VPS |
| `ADMIN_EMAIL` | Secret | Semicolon-delimited admin email(s) |
| `RESEND_API_KEY` | Secret | Resend email API key |
| `RESEND_FROM` | Variable | Optional legacy Resend sender until this environment saves its sender in Site Admin |
| `OIDC_PROVIDERS` | Secret | JSON array of OIDC provider configs |
| `ACME_EMAIL` | Variable | Email for Let's Encrypt certificate notifications |
| `DIAGNOSTICS_CF_ZONE_ID` | Variable | Optional Cloudflare zone for WAF summaries, configured per environment |
| `DIAGNOSTICS_CF_API_TOKEN` | Secret | Optional zone-scoped Analytics read token; never a write/global token |
| `BACKUP_R2_ACCOUNT_ID`, `BACKUP_BUCKET`, `BACKUP_AGE_RECIPIENT`, `BACKUP_RETENTION_DAYS` | Variable | Optional deployment defaults for off-site backups. Admin → Backups overrides them after its first save; see [OPERATIONS.md §6](../OPERATIONS.md#6-backups) |
| `BACKUP_ACCESS_KEY_ID`, `BACKUP_SECRET_ACCESS_KEY` | Secret | R2 key scoped to that environment's backup bucket only |
| `STAGING_DEPLOY_TARGET` | Variable | Staging only. Use `hetzner` (default), `both`, or `railway`. |
| `RAILWAY_STAGING_DEPLOY_TOKEN` | Secret | Project token scoped to the Epic Stocks Railway staging environment. |
| `RAILWAY_PRODUCTION_DEPLOY_TOKEN` | Secret | Project token scoped to the Epic Stocks Railway production environment. |
| `VPS_HOST` | Variable | VPS hostname or IP |
| `DOMAIN` | Variable | Your domain name |
| `TRUSTED_PROXY_IPS` | Variable | Cloudflare IP ranges for real-IP forwarding |
| `TRUSTED_PROXY_HOPS` | Variable | Reverse proxies in front of the app (default `1`; `2` with Cloudflare). Keys anonymous rate limits on the real caller. |
| `DB_POOL_SIZE` / `DB_MAX_OVERFLOW` | Variable | Optional PostgreSQL connection limits on the VPS; default to `10` / `20` in the deploy workflow. Size against Postgres `max_connections` when changing them. |

JWT, VAPID, and Postgres credentials are generated on the server on first deploy and stored in `/opt/epic-stocks/.secrets/`. Configure `KEY_ENCRYPTION_KEY` in the GitHub environment to seed a new hosted installation; after that, the persisted host file is authoritative so a recovered database keeps its matching key. A mismatch is warned about rather than silently overwriting the host key. For a standalone Compose installation, put the key in the local `.env` before running Compose.

#### What the deploy workflow does

GitHub tests the exact staging commit before deployment; production may reuse matching exact-tree staging evidence. The Railway step deploys the web, waits for the requested deployment and verifies the serving commit, PostgreSQL, schema and ledger readiness before deploying the workers. `both` and `railway_candidate` were migration modes, not normal hosted releases. See [Railway staging deployment in OPERATIONS.md](../OPERATIONS.md#railway-staging-deploy-during-the-migration).

For the VPS target, the workflow:

1. Takes a lock for the VPS checkout, then checks that the remote branch tip matches the workflow run’s commit. A run whose commit is stale exits before changing the application.
2. Generates any missing server-side secrets and creates a 2 GB swapfile if needed.
3. Checks out the exact commit associated with the workflow run.
4. `docker compose build && docker compose up -d`
5. Polls `http://localhost/api/health` every 5 seconds for up to 60 seconds; prints diagnostics and exits 1 on failure

#### Multi-app Caddy (shared infrastructure)

VPS/Compose self-hosting only: the app uses a shared Caddy reverse proxy. Each deployed app writes a `caddy/app.caddy` snippet into the shared `caddy_config` Docker volume and reloads Caddy — all handled automatically by the deploy workflow. No manual SSH steps are needed.

#### Deploy safety

- **Origin and HTTP policy** — Cloudflare private tunnels and the application origin verifier protect Railway; middleware enforces response headers, cache rules, the global 16,000,000-byte request ceiling and tighter per-path bounds. Caddy validation remains a required compatibility check for independent VPS hosting.
- **Pre-deploy migrations and readiness** — use `python -m railway_staging_migrate` or `python -m railway_production_migrate` in the enrolled web service, not web startup; verify private readiness and exact canonical build. Review schema compatibility before rollback.
- **Maintenance and rollback** — Railway's in-app pause gate returns 503/no-store. Use the normal reviewed release/recovery path and current database; never restart the held legacy source. See [incident response](../OPERATIONS.md#7-runbook).

#### Branch strategy

PRs to `main` must originate from the `staging` branch, enforced by `.github/workflows/branch-check.yml`. `.github/workflows/test.yml` runs directly on pull requests and is reusable via `workflow_call`. It runs backend lint (`ruff`) and tests (pytest), import-boundary contracts (`lint-imports`), frontend type-check (`tsc -b`, tests included), frontend lint (`eslint`), frontend tests (Vitest + npm audit), Caddy config validation, and E2E tests (Playwright). Dependency review runs only on pull requests, and `pip-audit` runs weekly via `.github/workflows/security-audit.yml`.

New commits cancel older Test runs for the same PR. Feature PRs, staging pushes and manual Deploy runs still use the full suite. A same-repository promotion PR can reuse the backend, frontend and browser results from the exact staging push Deploy after checking that GitHub's proposed merge matches the staging tree. The required check names remain visible and report the evidence. Dependency review, branch source and Caddy checks still run separately. The promotion waits at most 18 minutes for an in-progress staging Deploy before falling back to its own tests; missing evidence that does not appear within 45 seconds also falls back.

Staging pushes and manual Deploy runs call Test on the exact commit they will deploy. For an automatic push to `main`, Deploy can reuse a successful staging push deployment when the new commit is a two-parent merge from the previous `main` tip and its tree exactly matches the second parent. It looks up that specific staging commit, checks the Deploy run and its required test, deployment, and recording jobs, and links the evidence in the run summary. Missing, failed, or mismatched evidence sends the production commit through the full suite. Deploy still requires its own Caddy check, and production still requires GitHub environment approval.

Staging deploy jobs queue together, and the staging VPS checkout still uses its own lock. Normal production deploys use Railway and share a queue with the protected production cutover workflow. Before asking for approval, a tested automatic `main` release cancels superseded automatic `main` runs whose deploy has not started. Intermediate commits need not be deployed: the latest commit includes their changes. The cleanup job has GitHub Actions write permission only for queue management, no production environment or deployment credentials, and preserves active or completed deployments, manual dispatches and cutover operations. Cancellation refusals are reported by run ID and cleanup continues with the remaining candidates. Incomplete listings or an unreadable main tip block the new approval request. A superseded cleanup run skips approval; the approved deployment still checks the exact `main` tip before Railway mutations. Railway deploys the approved web commit first and checks canonical readiness before releasing the workers. After a successful branch deployment, a separate job creates and verifies a lightweight Git tag named `deployed/staging/<run-id>` or `deployed/production/<run-id>`. Only that job receives `contents: write`. See [rollback procedures](../OPERATIONS.md#rolling-back-after-a-failed-deploy) if tagging fails.

**Timeline recovery.** Railway checks Redis persistence before web migrations. The legacy VPS Deploy workflow records and verifies cleanup of detached Compose cache storage. See [Redis cache persistence verification](../OPERATIONS.md#redis-cache-persistence-verification). Redis timeline keys use the `timeline:v2:` prefix. The stored checksum covers the build, account, input hash and serialized events. A mismatched or unreadable entry triggers recalculation from the account records. If Redis rejects the replacement, the current request can still use the result in memory. Older entries expire after 24 hours. The checksum detects accidental corruption and does not authenticate Redis. Keep Redis access restricted.

**Cache warming.** GitHub scopes caches written during PR runs to the PR's own ref. `.github/workflows/warm-cache.yml` runs on pushes to `staging` and `main` and installs dependencies without running tests, so later PRs can restore a cache from their base branch. Keep its cache keys identical to the ones in `test.yml`.

For the full ops guide — uptime monitoring, backup strategy, SSH hardening, and incident runbook — see **[OPERATIONS.md](../OPERATIONS.md)**.

---

### Development

#### Running Tests

```bash
# From the repo root, install backend and test dependencies
python -m pip install -r backend/requirements.txt pytest pytest-asyncio pytest-cov httpx PyYAML==6.0.3

# Backend unit tests
pytest backend/tests/ -v

# Lint backend (CI gates on this; config and rule rationale in pyproject.toml)
ruff check .

# Frontend unit tests
cd frontend && npm test

# Frontend unit tests — watch mode
cd frontend && npm run test:watch

# Lint frontend (CI gates on this; `-- --fix` re-indents and applies safe fixes)
cd frontend && npm run lint

# Type-check frontend, tests included
cd frontend && npx tsc -b --noEmit

# All unit tests
pytest backend/tests/ -v && cd frontend && npm test
```

#### Running E2E Tests

First-time setup:
```bash
cd frontend && npm ci && npx playwright install chromium
```

Then from the repo root (handles type-checking, spinning up fresh backend + frontend, waiting for both to be healthy, and cleanup):
```bash
./e2e.sh
```

Pass Playwright args as needed:
```bash
./e2e.sh --grep "quick-flow"
./e2e.sh e2e/user-journey.spec.ts
./e2e.sh --reporter=list
```

The disposable Playwright server uses March 1 for import and trial dates
when run in January or February. This lets the browser exercise real
repricing requests in any month. Backend tests cover the March 1 threshold
through both import endpoints.

The required Playwright job audits populated Dashboard, retirement planner,
Compensation Calculator, financial records, account settings, public pages and
administration in light and dark mode. It requires zero WCAG 2.1 A/AA
violations and checks chart-axis labels against their chart surface at 4.5:1.
Focused workflow tests also exercise confirmation, failure recovery, persisted
read-back, keyboard operation and mobile overflow. To run the route audit
and financial result checks with the local SQLite test setup:

```bash
E2E_LOCAL=1 PLAYWRIGHT_SPECS="e2e/site-accessibility.spec.ts e2e/populated-contrast.spec.ts" ./e2e.sh
```

#### Browser evidence in CI

The e2e job runs Playwright four times. The normal suite checks 79 named
captures. The card and settings run supplies a synthetic screenshot account
and checks nine images. The staging run enables fictional workspaces and
checks 15 images. The encrypted reporting run exercises private attachments
and deletion with a disposable encryption key.

The normal run skips the staging-only workspace cases and encrypted reporting
until those dedicated runs. The screenshot catalog is opt-in except for the
selected card and settings tests. The submission recording is a separate
opt-in task. Other skips fail CI, as does any skip in a dedicated run.

Run the normal suite first. Its attempt log records the destination phase
for each required skip. Each dedicated run reads that log for the same
GitHub SHA and checks that the final attempt for every deferred Playwright
test ID passed. An empty mapping fails the run. When changing the card
selection, keep the workflow's grep and the reporter's filter in sync.

When adding a required capture, update [the reporter](../scripts/browser-evidence.cjs),
its [tests](../scripts/browser-evidence.test.cjs) and the matching upload paths in
[test.yml](../.github/workflows/test.yml). Run `node --test scripts/browser-evidence.test.cjs`.
An unchanged checkout image cannot satisfy a capture requirement. The
`browser-attempts-<commit>` artifact records test IDs, locations, timings,
retries, outcomes and missing filenames for 14 days. Match the location to
the job log for failure details. The artifact excludes browser storage,
request data and raw errors.

#### Regenerating Screenshots

First-time setup:
```bash
cd backend && pip install -r requirements.txt
cd frontend && npm ci && npx playwright install chromium
```

From the repo root, select the capture cases for the UI you changed. For
example, to refresh the mobile dashboard image:

```bash
GREP='Screenshots dashboard - light - mobile$' ./screenshots/run.sh
git add screenshots/dashboard-light-mobile.png
```

Most screenshots are captured by `frontend/e2e/screenshots.spec.ts` and
written directly into `screenshots/`. Several change-specific workflow specs
(e.g. sale reconciliation, compensation pay, reviewer management, tax
assumptions and account workflows) instead write PNGs under
`frontend/test-results/`. To regenerate one of those, select the feature
spec and its test name, then copy only the matching output PNG to its exact
published path:

```bash
PLAYWRIGHT_SPECS=e2e/tax-assumptions.spec.ts GREP='light' ./screenshots/run.sh
find frontend/test-results -name 'tax-confirm-light.png'
# Inspect and copy the generated PNG to screenshots/tax-confirm-light.png.
python scripts/check_documentation.py
```

The [published screenshot manifest](workflow-screenshots.json) maps every published PNG to its capture spec. A dedicated screenshot fixture demonstrates appearance, not the entire workflow; feature tests and the strict review evidence remain required. Update the manifest whenever a published image is added or removed.

The README shows only core journeys. Other published illustrations belong in
the linked topic guide. See the relevant feature spec for exact capture
names; do not commit every verification artifact or duplicate dark/desktop
image unless it adds useful information.

The runner starts temporary services with fictional data. Git ignores new PNGs
under `screenshots/`. Inspect the results and stage tracked updates by exact
path. For a new image, use `git add -f screenshots/<name>.png` when adding a
documentation link or submission package reference. Put verification-only
captures in the PR or link the relevant CI artifact.

---

### Project Structure

`frontend/src/scaffold/components/SectionNavigation.tsx` provides the category list, desktop sidebar and hash navigation used by Settings, Site Admin, Content Admin, Retirement assumptions and the Compensation Calculator. Site Admin's user-detail and notification dialogs use `frontend/src/scaffold/pages/admin/useDialogKeyboard.ts` for local keyboard navigation, initial focus and restoring the opener.

Problem reporting uses `frontend/src/scaffold/components/ReportProblem.tsx`, `backend/scaffold/routers/reports.py` and `backend/scaffold/sensitive_reports.py`. Browser Admin and the admin MCP share the support service. The [architecture notes](problem-reporting.md) cover encryption, permissions, audit and lifecycle.


The codebase is split into **scaffold** (auth, admin, crypto, notifications — reusable across projects) and **app** (equity tracking domain logic — replaceable when forking). See [FORK_GUIDE.md](../FORK_GUIDE.md) for forking instructions.

Anonymous demo inputs are defined in `backend/app/demo.py` and passed through `backend/app/calculation_inputs.py` to the existing accounting services by `app/routers/demo.py`. `POST /api/demo/preview` accepts only a profile, bounded date and optional share count; it has a shared office-network budget and two non-queueing calculation slots per worker. It never uses account storage, account caches or encryption keys. The UI is `frontend/src/app/pages/Demo.tsx`; `app/workers/demoSimulation.ts` runs the existing retirement engine away from the main thread.

Dashboard snapshot presentation is in `backend/app/dashboard_view.py`, fed by the shared accounting in `app/routers/events.py`. Read-only default tax settings are shared by dashboard, events, previews and tips through `backend/app/tax_settings.py`. The browser response types are in `frontend/src/app/pages/Dashboard.types.ts`; `Dashboard.math.ts` contains only display/date helpers.

```
epic-stocks/
├── backend/
│   ├── main.py              # FastAPI app + router wiring + metrics sampler
│   ├── database.py          # SQLAlchemy engine setup
│   ├── schemas.py           # Shared Pydantic schemas
│   ├── alembic/             # Alembic migrations (Railway pre-deploy; VPS deploy for self-hosters)
│   ├── scheduled_jobs.py    # Daily job entry point shared by host schedulers
│   ├── scaffold/            # Reusable auth/infra layer (keep when forking)
│   │   ├── auth.py          # JWT creation/verification + admin checks
│   │   ├── client_ip.py     # Real caller address behind a proxy (TRUSTED_PROXY_HOPS)
│   │   ├── crud.py          # get-or-404, the optimistic-lock 409, and the update-and-bump every user-owned endpoint does
│   │   ├── crypto.py        # Per-user AES-256-GCM encryption (fails closed without a key)
│   │   ├── email_sender.py  # Email dispatch (delegates to providers/)
│   │   ├── invite_tokens.py # HMAC verifiers + sealed short codes for invitations
│   │   ├── maintenance.py   # Sentinel path for app-managed downtime
│   │   ├── models.py        # SQLAlchemy models (User, BlockedEmail, SystemMetric, etc.)
│   │   ├── notifications.py # Push + email notification logic
│   │   ├── body_limit.py    # Request-body ceiling, applied above the app (per path)
│   │   ├── push_endpoints.py # SSRF guard on user-supplied push destinations
│   │   ├── quota.py        # Per-user row ceilings on the tables a user can grow
│   │   ├── push_transport.py # The HTTP session pushes go through — never follows a redirect
│   │   ├── rate_limit.py    # Per-user/per-IP limits; Redis counters when available
│   │   ├── safe_workbook.py # Size bounds on an uploaded .xlsx before a parser opens it
│   │   ├── user_deletion.py # The one place that erases a user (self-serve + admin)
│   │   ├── providers/
│   │   │   ├── auth/        # OIDC PKCE provider (joserfc for JWT/JWKS verification)
│   │   │   └── email/       # Email providers: Resend, SMTP
│   │   └── routers/
│   │       ├── auth_router.py   # OIDC PKCE endpoints + JWT issuance
│   │       ├── admin.py         # Admin dashboard, user mgmt, blocklist, email lookup
│   │       ├── notifications.py # Email notification preferences
│   │       ├── push.py          # Push subscription management
│   │       ├── reports.py       # Problem reports (no-auth POST) + what a report may carry
│   │       ├── sharing.py       # Email invitations + shared data viewing
│   │       └── unsubscribe.py   # Public (no-auth) email unsubscribe endpoints
│   ├── services/
│   │   ├── price_state.py   # Applicable/announcement dates and price certainty
│   │   └── timeline_cache.py # Timeline adapter shared with notifications
│   ├── app/                 # Equity tracking domain (replace when forking)
│   │   ├── core.py          # Event generation logic (frozen)
│   │   ├── loan_state.py    # Refinance state (as_of is required) + accrual window + cycle validation
│   │   ├── loan_projection.py # Unbooked Interest/Tax loans: daily accrual, 31 Dec capitalisation, payoffs
│   │   ├── sales_engine.py  # FIFO cost-basis + tax + gross-up calculations
│   │   ├── excel_io.py      # Excel read/write (openpyxl)
│   │   ├── epic_import/     # Import from the Eureka documents
│   │   │   ├── pdf_statement.py # Stock Loan Statement PDF -> loan rows (pdfplumber)
│   │   │   ├── share_csv.py     # Share summary CSV -> grant rows
│   │   │   ├── skeleton.py      # Content tables -> structure an import may not invent
│   │   │   ├── rules.py         # Named derivation rules (G*, L*, P*)
│   │   │   ├── draft.py         # Draft type, derivation, and the checks (C1-C12)
│   │   │   ├── prompt.py        # The brief a user pastes into their own assistant
│   │   │   ├── changes.py       # What accepting a draft would change, in plain words
│   │   │   ├── reconcile.py     # Diff a draft against exported data
│   │   │   ├── models.py        # Parsed value types
│   │   │   └── RULES.md         # What every rule id means (pinned to the code by tests)
│   │   ├── timeline_cache.py # L1 in-process memoized event computation
│   │   ├── event_cache.py   # L2 Redis cache + background recompute
│   │   ├── content_service.py # Seeder + load_content() for grant-program data
│   │   ├── changes.py       # The one multi-row write path: a change set run through the routers in one transaction, previewed then applied
│   │   ├── mcp/             # The MCP server an AI assistant connects to
│   │   │   ├── transport.py    # JSON-RPC over Streamable HTTP at POST /mcp + rate limits
│   │   │   ├── tools.py        # The tool registry: schema, scope, handler, annotations
│   │   │   ├── read_tools.py   # The reads — each a call through to the router's own service function
│   │   │   ├── admin_tools.py  # Scoped deployment, metrics and redacted error diagnostics
│   │   │   ├── comp_tools.py   # The writes: salary/bonus history and retirement balances (comp:write)
│   │   │   ├── equity_tools.py # apply_changes: preview, then confirm-token apply of a change set (equity:write)
│   │   │   ├── import_tools.py # get_import_guide: how to read documents, the fields, what the account holds
│   │   │   ├── import_guide.py # What an assistant is told: Epic paperwork, plain words, best guesses
│   │   │   └── accounts.py     # Whose data a tool reads — own account only today
│   │   └── routers/
│   │       ├── grants.py    # Grant CRUD + bulk
│   │       ├── loans.py     # Loan CRUD + bulk
│   │       ├── prices.py    # Price CRUD
│   │       ├── events.py    # Computed timeline + dashboard + preview-exit
│   │       ├── flows.py     # Quick flows (new purchase, bonus, price)
│   │       ├── import_export.py # Excel import/export + template
│   │       ├── epic_import.py   # Epic CSV/PDF analyze loop, draft → changes, diagnostics diff
│   │       ├── trial.py     # No-account preview: computed timeline + dashboard data, plus anonymous funnel counters
│   │       ├── sales.py     # Sales CRUD + tax breakdown
│   │       ├── tips.py      # Smart Tips: scenario tax comparisons + acceptance recording
│   │       ├── changes.py   # POST /api/changes/preview and /apply — the web's door to app/changes.py
│   │       ├── retirement.py # Retirement Simulator: persist sim params + dashboard prefs
│   │       └── content.py   # Grant-program content: GET (any user) + content-admin CRUD
│   └── tests/               # pytest tests
├── frontend/
│   ├── src/
│   │   ├── config.ts        # API_BASE + apiUrl() — the one place the API origin is decided
│   │   ├── app/loanState.ts # Shared date-aware refinance state for projections
│   │   ├── platform/        # Capabilities that differ between the PWA and a native shell
│   │   │   ├── types.ts     # auth / storage / files / push interfaces
│   │   │   ├── web.ts       # Browser implementation (cookies, blob downloads, Web Push)
│   │   │   └── index.ts     # Selects the active implementation
│   │   ├── scaffold/        # Reusable UI layer (keep when forking)
│   │   │   ├── oidc.ts      # Shared OIDC PKCE start/complete (used by Login + InviteLanding)
│   │   │   ├── pages/       # Login, AuthCallback, Admin, Settings, ConnectAi (Connect your AI: MCP address + per-assistant setup), PrivacyPolicy, InviteLanding, Unsubscribe
│   │   │   ├── pages/admin/ # Admin panels (DeploymentHealth, EdgeTraffic, Overview, SystemHealth, Users, DangerZone, …) plus dialogs
│   │   │   ├── components/  # Layout shell, Toast, ErrorBoundary + ReportProblem (problem reporting), DisclaimerNotice + UnofficialBadge (affiliation notices), AiConnectionsSection + connectAiGuides.ts (the assistant setup guides)
│   │   │   ├── components/ui/ # The shared primitives: Card (one card surface for the whole app — `pad` picks the inset, cardShell.ts has the classes for the few cards that are a button or a label), ChartCard, Segmented, icons, ConflictBanner (the 409 "changed elsewhere" notice), and Field/SelectField/PercentField (one input style for the whole app)
│   │   │   ├── reportLog.ts # In-memory trail (routes, failed requests, JS errors) a report can attach
│   │   │   ├── contexts/    # ThemeContext, MaintenanceContext, ViewingContext, AppContext (injection interface)
│   │   │   └── hooks/       # useAuth, useConfig, useDark, usePush, useMe
│   │   ├── app/             # Equity tracking UI (replace when forking)
│   │   │   ├── dateUtils.ts  # Local-day clock + leap-safe calendar date arithmetic
│   │   │   ├── pages/       # Dashboard, Events, Grants, Loans, Prices, Sales, ImportExport, ImportDiagnostics, Content, CompCalculator, Retirement, Try (no-account preview: upload → dashboard/events tabs)
│   │   │   ├── components/  # GetStarted, EurekaFileGuide, EquityTerms (expandable explanations), ImportEvidence, EpicFileImport, ChangeList (one screen of edits: tick, check, save), ChatImportIntro, VestingEditor, FindingList, TipCarousel, StockJourney, AppSettingsSections
│   │   │   ├── vesting.ts   # A grant's vesting rows, read the way the server stores them
│   │   │   ├── pages/Dashboard.math.ts # The dashboard's sums as pure functions — card values, per-grant holdings, active loans, breakdowns
│   │   │   ├── pages/dashboard/ # The dashboard's card rows (ShareCards, EarningsCards, CostCards), its Breakdown row and its charts
│   │   │   ├── components/charts.tsx  # Shares / income / price charts + date-range plumbing (Dashboard + /try)
│   │   │   ├── components/StatCard.tsx # The dashboard stat tile (Dashboard + /try)
│   │   │   ├── format.ts    # The one set of money / number / percent / date formatters
│   │   │   ├── epicImport.ts # Client for the Epic importer endpoints
│   │   │   ├── trialImport.ts # Client for the no-account trial preview + sessionStorage handoff to signup
│   │   │   ├── hooks/       # useApiData, useDataSync, useContent, useRecordList
│   │   │   └── AppProvider.tsx  # Injects app name + unofficial badge, affiliation disclaimer, nav items, notify templates, privacy content into scaffold
│   │   ├── App.tsx          # Router + layout wiring
│   │   └── __tests__/       # Vitest tests
│   ├── public/
│   │   ├── sw.js            # Service worker (cache busting + push)
│   │   └── manifest.json    # PWA manifest
│   ├── e2e/                 # Playwright specs
│   └── playwright.config.ts
├── infra/
│   ├── docker-compose.infra.yml  # Shared Caddy + proxy network (one per server)
│   └── Caddyfile                 # Root config: imports per-app snippets
├── caddy/
│   ├── Caddyfile            # Per-app Caddy config (reverse proxy + cache headers)
│   └── app.caddy            # Caddy snippet for multi-app mode
├── screenshots/             # Auto-generated by Playwright
│   ├── run.sh               # Screenshot capture orchestrator
│   └── seed.py              # Sample data seeder
├── .env.example             # Environment variable template
├── .github/workflows/
│   ├── deploy.yml           # Deploy exact staging/main build to Railway
│   ├── test.yml             # PR CI and reusable tests called by Deploy
│   ├── security-audit.yml   # Weekly pip-audit (scheduled + workflow_dispatch)
│   └── branch-check.yml     # Enforce PRs to main come from staging
├── Dockerfile               # Multi-stage build (frontend + backend)
├── Dockerfile.e2e           # E2E test container (Playwright + chromium)
├── docker-compose.yml       # App compose (joins shared proxy network)
├── docker-compose.e2e.yml   # E2E test compose (isolated DB + app + playwright)
├── FORK_GUIDE.md            # How to fork for a different domain
└── test_data/
    └── fixture.xlsx         # Synthetic test fixture
```

---

### API Overview

All authenticated endpoints accept a valid `session` cookie (set automatically by the browser after sign-in) or an `Authorization: Bearer <jwt>` header. The cookie takes precedence and is the only mechanism the web app uses: the JWT lives in an HttpOnly cookie that JavaScript cannot read, and a companion `auth_hint` cookie (readable by JS) tells the SPA whether a session exists without exposing the credential.

The Bearer header exists for a client that cannot use cookies — a native shell, whose WebView origin is not this server's, so the cookie is never attached. Such a client obtains the token by passing `return_token: true` to `POST /api/auth/callback`; the web app never asks, so no readable copy of the credential is handed to script on the page. Bearer tokens carry the same `session_version` check as cookies, so "sign out everywhere" revokes both.

**Connector tokens are a separate kind.** A token issued by an OAuth endpoint carries `typ: "mcp"` and is accepted only at its audience-bound `/mcp` or `/admin-mcp` endpoint; a session token is accepted only by app routes. Presenting either in the other's place is a 401. Without that split, one leaked assistant credential would be a full account session, admin endpoints included. Connector tokens are additionally bound to this server by an audience claim and checked against their grant row on every request, so disconnecting takes effect immediately rather than at the next expiry. Refresh tokens rotate on each refresh; presenting a known retired refresh token at its original issuer with the correct client authentication disconnects that connection and invalidates its current access and refresh tokens. The assistant must authorize a new connection; other connections are unaffected. Retired tokens are stored only as keyed verifiers and are erased with the grant. After 10,000 rotations a connection must be reauthorized, rather than discarding replay history.

Cross-origin requests are accepted only from the native shell origins (`capacitor://localhost`, `https://localhost`) with credentials disallowed — those clients authenticate by Bearer, never by cookie. The PWA is served from the same origin as the API and never reaches CORS at all.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/auth/providers` | List configured OIDC providers (name + label) |
| GET | `/api/auth/login?provider=&code_challenge=&redirect_uri=&state=` | Start PKCE flow — returns IdP authorization URL |
| POST | `/api/auth/callback` | Exchange PKCE code for JWT. Sets the session cookie; also returns `access_token` when the body sets `return_token: true` |
| POST | `/api/auth/logout` | Clear session cookie |
| POST | `/api/auth/refresh` | Re-issue session cookie with extended expiry (sliding session) |
| POST | `/api/auth/logout-everywhere` | Bump `session_version` to revoke every outstanding token for this user |
| GET | `/api/me` | Current user info + `is_admin` and `is_content_admin` flags |
| POST | `/api/me/reset` | Reset all financial data (keeps account) |
| DELETE | `/api/me` | Delete account and all associated data |
| GET | `/api/config` | Client config (VAPID key, email availability, etc.) |
| GET, HEAD | `/api/health` | Public liveness check — 200 while the app is serving, including app-managed maintenance. GET returns `{"status":"ok"}`; HEAD returns the same headers without a body. |
| GET | `/api/status` | Operational status `{"maintenance": bool}` — polled by SPA |
| GET | `/api/dashboard` | Legacy cumulative summary; `?as_of=YYYY-MM-DD` returns the dated position, server-prepared cards, grant/loan breakdowns and chart series |
| GET | `/api/dashboard/charts` | Date-independent dashboard financial chart series and loan-payment schedule; shared viewers use `/api/sharing/view/{invitation_id}/dashboard/charts` |
| GET | `/api/events` | Computed event timeline |
| GET | `/api/preview-deduction?enabled=` | Preview investment interest deduction impact without saving. Pass `as_of` for a dashboard date and `include_exit=true` for the hypothetical exit |
| GET | `/api/preview-exit?date=` | Preview full-liquidation scenario on a given date |
| GET/POST | `/api/grants` | List/create grants |
| GET/PUT/DELETE | `/api/grants/{id}` | Get/update/delete grant |
| POST | `/api/grants/bulk` | Bulk create grants |
| GET/POST | `/api/loans` | List/create loans |
| GET/PUT/DELETE | `/api/loans/{id}` | Get/update/delete loan |
| POST | `/api/loans/bulk` | Bulk create loans |
| GET/POST | `/api/prices` | List/create prices |
| GET/PUT/DELETE | `/api/prices/{id}` | Get/update/delete price |
| GET/POST | `/api/sales` | List/create sales |
| GET/PUT/DELETE | `/api/sales/{id}` | Get/update/delete sale |
| GET | `/api/sales/{id}/tax` | Tax breakdown for a sale |
| GET | `/api/sales/tax` | Bulk tax breakdown for all sales |
| GET | `/api/sales/lots` | Available share lots grouped by cost basis |
| GET | `/api/sales/tranche-allocation` | Lot-level allocation for a proposed sale |
| GET | `/api/sales/estimate` | Gross-up estimate: shares needed to net a target cash amount |
| GET | `/api/loans/{id}/payoff-sale-suggestion` | Suggested gross-up sale for a loan |
| POST | `/api/loans/regenerate-all-payoff-sales` | Recompute all future payoff sale share counts |
| GET/POST | `/api/loan-payments` | List/create early loan payments |
| PUT/DELETE | `/api/loan-payments/{id}` | Update/delete a loan payment |
| POST | `/api/flows/new-purchase` | Create grant + optional loan |
| POST | `/api/flows/annual-price` | Add a price entry (future dates flagged as estimates) |
| POST | `/api/flows/growth-price` | Generate yearly estimate prices from % annual growth |
| POST | `/api/flows/add-bonus` | Add a bonus grant |
| POST | `/api/import/excel` | Upload Excel file to populate tables |
| GET | `/api/import/template` | Download empty Excel template |
| GET | `/api/import/sample` | Download sample Excel file with fake data and cell comments |
| GET | `/api/import/backups` | List import backup snapshots (last 3 per user) |
| POST | `/api/import/backups/{id}/restore` | Restore data from a backup snapshot |
| GET | `/api/export/excel` | Download Vesting.xlsx with all data. `?as_of=YYYY-MM-DD` (optional) drops records dated after that day |
| GET | `/api/export/holdings-report` | Download formatted Excel holdings report as of a given date |
| POST | `/api/epic-import/analyze` | Read the Eureka CSV + PDF, or check a repaired draft against them — returns the draft, the edits it implies for the account, shares needing a sale date and price, what failed, and a prompt to paste out. Writes nothing |
| POST | `/api/epic-import/diff` | Diff the derivation against an uploaded Excel export — read-only |
| POST | `/api/epic-import/diff.md` | The same report as a downloadable Markdown file |
| POST | `/api/trial/analyze` | No-account preview: read the Eureka CSV + PDF and return the computed timeline, dashboard-shaped grants/loans/prices, and the default tax rates. No auth, stores none of the uploaded data, IP rate-limited |
| POST | `/api/trial/save-intent` | Add one to today's "pressed save" count. No auth, no body, IP rate-limited |
| POST | `/api/trial/converted` | Add one to today's "signed up carrying preview data" count. Requires auth |
| POST | `/api/changes/preview` | Run a change set (grant/loan/price/sale/loan_payment creates, updates, deletes) through the app's own checks, roll it back, and return what would change, the position before and after, and a `confirm` token |
| POST | `/api/changes/apply` | Apply the change set previewed with that `confirm` token, all or nothing. Refused if the changes or the account differ from the preview |
| POST | `/api/epic-import/changes` | The edits a draft (from a file import or a `/try` preview) implies for the account. Writes nothing |
| GET/PUT | `/api/tax-settings` | Get/set tax rate configuration and lot selection preferences |
| GET | `/api/tips` | Smart tips: scenario-based tax savings recommendations |
| POST | `/api/tips/accept` | Record acceptance of a tip recommendation |
| **AI connectors** | | |
| GET | `/.well-known/oauth-protected-resource` | RFC 9728. How an MCP client discovers who issues tokens for `/mcp`. No auth |
| GET | `/.well-known/oauth-authorization-server` | RFC 8414. What this authorization server supports. No auth |
| POST | `/oauth/register` | RFC 7591 dynamic client registration. Anonymous — it is what lets Claude on a phone connect. Redirect URIs must match an enabled rule in [AI Connections](administration.md#ai-connections-admin); refusals are logged for the admin |
| GET/POST | `/oauth/authorize` | Consent screen, server-rendered. Needs an app session; a signed-out user is sent through `/login?next=` and returned here |
| POST | `/oauth/token` | `authorization_code` and `refresh_token`. PKCE `S256` required. Each refresh rotates the token only if it is still current. |
| POST | `/oauth/revoke` | RFC 7009. Always 200 |
| POST | `/mcp` | The account-data MCP server: JSON-RPC over Streamable HTTP (`initialize`, `tools/list`, `tools/call`, `ping`). Account read tools and separately scoped compensation, import proposal and equity write tools. Requires a connector token, never a session one |
| GET | `/api/oauth/connections` | This account's live AI connections, for Settings |
| DELETE | `/api/oauth/connections/{id}` | Disconnect. Deleting the grant row is the revocation — it takes effect on the next request |
| GET | `/api/oauth/activity` | This account's last 50 connector events — tool names, outcomes and times, never figures |
| POST | `/admin-mcp` | Admin diagnostic MCP. Separate OAuth issuer `/admin-oauth`, `admin:read` plus opt-in `admin:write`; no account tools or resources |
| POST | `/api/admin/mcp/requests/{id}/approve` | Admin: carry out a change an AI assistant filed (validation runs again) |
| POST | `/api/admin/mcp/requests/{id}/reject` | Admin: discard a filed change |
| GET | `/api/admin/mcp/journal` | Admin: the admin action journal, newest first (`limit`, `before_id`, `action`, `via`) |
| DELETE | `/api/admin/mcp/connections/{id}` | Admin: revoke one AI connection (same service as Settings → Disconnect) |
| GET | `/api/admin/mcp/usage` | Admin: connector usage per account and per tool, plus totals. Counts only |
| DELETE | `/api/admin/mcp/rejected/{id}` | Admin: dismiss a refused redirect URI |
| **Grant-program content** | | |
| GET | `/api/content` | Global grant-program content blob — any logged-in user |
| POST/PUT/DELETE | `/api/content/grant-templates[/{id}]` | CRUD grant templates (content admin) |
| POST/PUT/DELETE | `/api/content/bonus-schedule-variants[/{id}]` | CRUD bonus vesting variants (content admin) |
| POST/PUT/DELETE | `/api/content/loan-rates[/{id}]` | CRUD loan interest/tax/purchase rates (content admin) |
| POST/PUT/DELETE | `/api/content/loan-refinances[/{id}]` | CRUD purchase/tax refinance chain entries (content admin) |
| PUT | `/api/content/grant-program-settings` | Update singleton program settings (content admin) |
| POST/DELETE | `/api/push/subscribe` | Subscribe/unsubscribe push notifications |
| POST | `/api/push/status` | Whether *this* device is subscribed (`registered_here`), how many devices are (`total_devices`), and whether the user wants push (`intent`). POST so the device's push endpoint stays out of URLs and access logs |
| PUT | `/api/push/intent` | Record whether to offer push on devices that have not been asked. Clearing it stops the offer; it does not unsubscribe anything |
| POST | `/api/push/test` | Send a test push notification to the current user |
| GET/PUT | `/api/notifications/email` | Get/set email notification preference |
| PUT | `/api/notifications/advance-days` | Set advance notification timing (0, 3, or 7 days) |
| **Unsubscribe** | | |
| GET | `/api/unsubscribe?token=&email=&type=` | Verify unsubscribe token (no auth required) |
| POST | `/api/unsubscribe` | Process unsubscribe — type is `invite` or `notify` (no auth required) |
| POST | `/api/unsubscribe/one-click?token=&email=&type=` | RFC 8058 one-click unsubscribe — the URI in the `List-Unsubscribe` header, POSTed by Gmail/Outlook when the recipient presses their client's own Unsubscribe button. No session, no body read, no confirmation step |
| GET | `/api/unsubscribe/one-click?token=&email=&type=` | Redirects to the `/unsubscribe` page. Deliberately does not unsubscribe — a link scanner opening every URL in a message must not opt the recipient out |
| POST | `/api/report` | Submit a problem report (no auth required — works signed out, and stays open during maintenance) |
| **Sharing** | | |
| GET | `/api/sharing/invite-info?token=&code=` | Validate invitation token/code (no auth required) |
| POST | `/api/sharing/invite` | Send an invitation email |
| GET | `/api/sharing/sent` | List invitations the current user has sent |
| POST | `/api/sharing/invite/{id}/resend` | Resend an expiring invitation (resets 7-day timer) |
| DELETE | `/api/sharing/invite/{id}` | Revoke a sent invitation |
| POST | `/api/sharing/accept` | Accept a verified match by token or code. On `confirmation_required`, ask before resubmitting with `request_access: true` and the shown `invitee_account_email`. A `requested` response grants no data access. |
| POST | `/api/sharing/invite/{id}/approve` | Sender approves an unexpired request using the displayed `invitee_id` and `invitee_account_email`. Revoke to deny. |
| GET | `/api/sharing/received` | List accepted invitations (accounts shared with me) |
| POST | `/api/sharing/decline/{id}` | Decline a pending invitation |
| DELETE | `/api/sharing/access/{id}` | Remove my access to someone's data (invitee side) |
| PUT | `/api/sharing/access/{id}/notify` | Toggle per-inviter notifications |
| GET | `/api/sharing/view/{id}/dashboard` | Shared user's dashboard (read-only) |
| GET | `/api/sharing/view/{id}/events` | Shared user's event timeline (read-only) |
| GET | `/api/sharing/view/{id}/grants` | Shared user's grants (read-only) |
| GET | `/api/sharing/view/{id}/loans` | Shared user's loans (read-only) |
| GET | `/api/sharing/view/{id}/prices` | Shared user's prices (read-only) |
| GET | `/api/sharing/view/{id}/sales` | Shared user's sales (read-only) |
| GET | `/api/sharing/view/{id}/sales/{sale_id}/tax` | Tax breakdown for a shared user's sale |
| GET | `/api/sharing/view/{id}/export/excel` | Download shared user's data as Excel |
| **Admin** | | |
| GET/POST | `/api/admin/maintenance` | Get/set app-managed maintenance mode (admin only) |
| GET | `/api/admin/rotation-status` | Whether a rotation snapshot exists (admin only) |
| POST | `/api/admin/rotate-key` | SSE stream: rotate encryption master key (admin only) |
| POST | `/api/admin/rotation-restore` | Restore DB from on-disk snapshot after a crashed rotation (admin only) |
| GET | `/api/admin/stats` | Aggregate stats + latest CPU/RAM snapshot (admin only) |
| GET | `/api/admin/deployment-status` | Build and scheduled-job heartbeat/completion status (admin only) |
| GET | `/api/admin/users?q=&limit=10&offset=0` | User list with metadata, searchable + paginated (admin only) |
| DELETE | `/api/admin/users/{id}` | Delete user + all data (admin only) |
| GET/POST | `/api/admin/blocked` | List/block emails (admin only) |
| DELETE | `/api/admin/blocked/{id}` | Unblock email (admin only) |
| POST | `/api/admin/test-notify` | Send a test notification to any user (admin only) |
| GET | `/api/admin/errors` | List recent backend error logs (admin only) |
| DELETE | `/api/admin/errors` | Clear error log (admin only) |
| PATCH | `/api/admin/errors/{id}` | Mark one error resolved or reopen it, with an optional note; the row is kept (admin only) |
| GET | `/api/admin/reports` | List problem reports, newest first. `?status=new\|resolved` (admin only) |
| PATCH | `/api/admin/reports/{id}` | Mark a report resolved or reopen it (admin only) |
| DELETE | `/api/admin/reports/{id}` | Delete a report (admin only) |
| GET | `/api/admin/metrics?hours=72` | Time-series CPU/RAM/DB metrics history (admin only) |
| GET | `/api/admin/db-tables` | Per-table DB size breakdown, PostgreSQL only (admin only) |
| GET/POST | `/api/admin/flexible-payoff` | Get/set flexible loan payoff method (admin only) |
| POST | `/api/admin/users/{id}/content-admin` | Promote user to content admin (admin only) |
| DELETE | `/api/admin/users/{id}/content-admin` | Revoke content admin role (admin only) |
| GET | `/api/admin/trial-funnel` | Anonymous daily totals for the /try funnel — previews, saves, signups, conversion rate (`?days=`, default 30) |
| GET | `/api/admin/tips-report` | Aggregate tip acceptance report (admin only) |
| GET | `/api/admin/email-lookup?email=` | Comprehensive email lookup (admin only) |
| GET | `/api/admin/users/{id}/detail` | User detail with email status, invitations (admin only) |
| POST | `/api/admin/users/{id}/block-sending` | Block user from sending invitations (admin only) |
| DELETE | `/api/admin/users/{id}/block-sending` | Unblock user from sending invitations (admin only) |
| POST | `/api/admin/users/{id}/reset-invitations` | Revoke all sent invitations and remove received access (admin only) |
| POST | `/api/admin/users/{id}/reenable-email` | Re-enable email for a user who unsubscribed (admin only) |
| DELETE | `/api/admin/opt-outs/{id}` | Clear an invitation opt-out entry (admin only) |
| DELETE | `/api/admin/opt-outs?email=` | Clear invitation opt-out by email (admin only) |

---

### Key Design Decisions

- **Events are never stored.** Computed per-request from Grants + Prices + Loans. Eliminates sync issues entirely — changing a grant or price immediately recalculates everything.
- **The app never calls a language model.** When a parse cannot be trusted it hands the user a prompt for their own assistant instead. That needs no API key, no cost cap, no billing, no secret to store, and no outbound request from the server — and the user's figures go where they choose rather than where the app decides. Whatever comes back is checked by exactly the same arithmetic that rejected the draft, so the repair path is no more trusted than the parser.
- **A grant's vesting is stored rows, not a formula.** `grant_vestings` holds one dated row per vesting; `core.py` emits one event per row. `vest_start`/`periods` on a grant are its summary (first date, count). A first date and count become equal yearly parts, each rounded down with the rest on the last date — how Epic's agreements word it. Grants written before rows existed were backfilled on boot with the formula they were shown with (`services/vesting.py:backfill_schedules`), so no number moved. A leave of absence is an edit to one row; nothing recomputes it.
- **Company templates are a starting point.** The file parser fills vest dates, periods and exercise dates from the content tables because the share summary does not supply them. Whatever a draft or a person states instead is kept; `C10` notes the difference.
- **Unreliable grant details block an import.** Mismatched statement totals and malformed grants or sales stop it. An unfamiliar file category is only a hint: historic conversion rows look like grant types and are not grants. Disagreement between files and unusual loan rates remain visible for review because Epic's paperwork can disagree with itself.
- **Shares reported sold are reconciled, not assumed sold.** Epic reports a down-payment share exchange and a sale in the same column. Calling every one a sale invented taxable disposals; the down payment implied by each purchase loan is checkable arithmetic, and only an exact, unique match against the shares reported gone is acted on. Rule `G8`, checked back by `C11`.
- **Unexplained shares are unclassified, not necessarily sold.** The import lists them and asks for each real sale's date and price; a blank one is never saved. `C12` keeps them visible. Re-import matches saved sales one-for-one rather than appending copies.
- **Two documents disagreeing is staleness, not a misread.** Epic regenerates the loan statement on demand and refreshes the stock workbook on a slower cycle, so the workbook routinely predates a payoff the statement already shows. `C3` and `C4` warn and name that cause rather than erroring: a user whose paperwork is merely out of step was being told their import had failed, twice in one evening, which is what prompted this.
- **A loan statement is the current state, not a history to reconstruct.** Each statement row updates its loan in place; a stored loan under a covered grant that the statement no longer lists is offered for removal. Past refinance chains are not rebuilt from rates — the statement already says what is owed.
- **There is one way to change several rows: preview, then apply.** `app/changes.py` runs a change set through the same router functions the forms use, inside one transaction. A preview rolls it back and returns a `confirm` token over the changes and the account's row versions; an apply must carry it, so nothing is saved that the person was not shown, and one refused edit saves none. The web import, the `/try` signup and the AI connector all use it; there is no separate review wizard.
- **Every derived field records the rule that produced it.** Tagging each field with a rule id turns "the import is wrong" into "rule G3 reads the cost basis wrong", which is what the diagnostics report is for. The ids are documented in `backend/app/epic_import/RULES.md`, and a test pins that reference to the code: a rule the importer can report but the reference cannot explain fails the suite, which is the only way a document like that stays true.
- **An import adds and updates; it never removes what a document leaves out.** Grants are matched by year + type, prices by effective date, loans by loan number then (type, year). Only a loan statement proposes removals, and only for loans under a grant it covers. Deleting a loan removes its own generated payoff sale and unlinks any refinance pointing at it; a sale the user owns is kept.
- **core.py changes only with discussion.** The event generation logic is tested against known-good values: 89 events, cum_shares=558,500, cum_income=$144,325, cum_cap_gains=$1,224,195. Its one change since was reading stored vesting rows instead of computing equal parts.
- **Excel import is per-sheet.** Only sheets present in the uploaded file are replaced. A backup snapshot is saved automatically before each import (last 3 kept per user). Restore via `GET /api/import/backups` + `POST /api/import/backups/{id}/restore`.
- **Payoff sale share counts are stored, not recomputed.** Auto-generated share counts do not automatically update when you change lot selection or add prices. Use "Regen payoff sales" on the Loans page to refresh all future payoff sales at once — it skips any the user owns (`sales.is_generated` false, which includes every row written before that column existed) and reports how many it skipped.
- **Down payment via stock exchange is non-taxable.** The `dp_shares` field on a grant records vested shares exchanged at exercise. They reduce the loan principal and generate no income or capital gains event. The app consumes Bonus lots first and then other lots, oldest first within each group.
- **Cost basis for purchase grants is the purchase price.** For grants with `grant_price > 0`, vesting only lifts the sale restriction — no new tax event. Capital gains = `sale price − purchase price`. For RSU/Bonus grants (`grant_price = 0`), FMV at vesting is recognized as ordinary income and becomes the cost basis.
- **83(b) election changes income timing for zero-basis grants.** A paid-basis grant does not generate ordinary income at vest. A zero-basis grant with an election generates ordinary income at exercise; without an election it generates ordinary income separately at each saved vest date. The Events view and the exit income-tax estimate use those computed events, and the sale engine uses their corresponding lot basis. Preserve this calculation behavior when changing grant screens or guides.
- **Push state is device truth; only the wish is stored on the account.** A push subscription can only be created by the device it belongs to, after that device grants permission, so nothing on the account can say whether push works somewhere — a stored "enabled" is unenforceable. The UI therefore derives its toggle from `Notification.permission` plus this device's own `getSubscription()`, and uses the account only for context ("also on N other devices") and for `notify_push_intent`, which decides whether to *offer* push on a device that has not been asked. Deriving the toggle from the account's subscription count was the bug this replaces: enabling push on a laptop made an iPhone that had never been asked render as "Enabled", so it never prompted and no notification ever arrived.
- **A push is never allowed to follow a redirect.** `validate_push_endpoint` checks the URL that gets stored — it cannot see where a `302` would send the request next, and `requests` follows redirects by default, so a push service answering `Location: http://169.254.169.254/` would walk the request past every SSRF check from inside the network. `scaffold/push_transport.py` hands pywebpush a session that refuses to follow one and re-validates each URL on its way out. A stored endpoint must also be one of the browser push services (`PUSH_ALLOWED_HOSTS`): "somewhere public" is not the same as "a push service".
- **The request body is capped above the application.** A multipart POST is fully spooled by the parser before any dependency runs — before authentication, before the rate limit, before the handler's own 5 MB per-file check — and parts an endpoint never declared are spooled just the same. `scaffold/body_limit.py` refuses an oversized body in the ASGI layer: a declared `Content-Length` over the ceiling is rejected without reading a byte, and a chunked body (which declares no length at all) is counted as it arrives and abandoned the moment it goes over. Caddy carries the same ceiling in front of the app; the app's copy is the one that survives something reaching the container directly, and the one that can differ per path.
- **An upload's size on the wire is not its size once opened.** An `.xlsx` is a zip of XML, and deflate reaches roughly 1000:1 on repetitive markup, so a 5 MB upload inside the body limit can carry several gigabytes of sheet data — and `openpyxl.load_workbook` builds all of it in memory before the endpoint sees a cell. Against a 512 MB container that is one request that ends the process for everyone. `read_only=True` does not save it either: worksheet rows stream, but `sharedStrings.xml` is still loaded whole. `scaffold/safe_workbook.py` measures the archive before any parser touches it — member count, declared sizes, and then the bytes actually counted on the way out — and every endpoint that opens a caller-supplied workbook goes through it. A new one must too.
- **The audience shares one address, so anonymous budgets are sized for an office, not a person.** Everyone browsing from one company network leaves through a handful of addresses — IPv4 NAT does this regardless of the IPv6 grouping below — so every anonymous limit is shared by all of them. A budget tuned for one person per address locks out colleagues who have done nothing. `/api/auth/callback` was the sharp edge: it is hit once per sign-in, so at 20 per 15 minutes the twenty-first person on a shared network could not log in at all, which on a campus is the morning after the app gets passed around. The budgets are now sized so an office of ~60 active people fits in one window, and each is justified by what it actually protects rather than by a round number — sign-in costs one token exchange and is protected by single-use PKCE codes, not by this; the trial parser is bounded by `MAX_TEXT_CHARS` and `PDF_PARSE_SLOTS`, so its limit is a courtesy layer. A test pins a floor under all of them. The 429 says so too: it names the network rather than the caller and carries `Retry-After`, because the person reading it has usually made exactly one request.
- **An anonymous rate limit is only as good as its key and its store, and Redis fixes only the store.** The endpoints a stranger can reach (`/api/trial/*`, `/api/report`, `/api/unsubscribe`, `/api/sharing/invite-info`, `/api/auth/callback`) have no user id to count against, so the caller's address is all there is. Those now use `check_rate_ip_shared`, which counts in Redis: a per-process counter is multiplied by worker count and starts empty after every deploy, which is a reset an attacker can simply wait for. The key matters at least as much. IPv6 callers are handed a whole **/64** — 18 quintillion addresses — so counting per address let one caller rotate through unlimited buckets while an IPv4 caller got exactly one: measured against the old code, 50 requests from a single /64 all passed a limit of 5. `_ip_bucket` collapses IPv6 to its /64 (and an IPv4-mapped address to the IPv4 it is) before counting. Redis unreachable falls back to the per-process counter — a limiter that stops limiting when its store blips is worse than a leaky one.
- **PDF cost is measured before the page is interpreted, and pages are not the measure.** `POST /api/trial/analyze` takes no account at all, so statement extraction is the most expensive thing an anonymous caller can reach. Measured against this parser: 64 sparse pages cost 0.2 s and 8 MB, while 64 dense pages — a **36 KB** upload — cost 24 s and ~980 MB, and one page carrying 400k text operators exhausted a 1.5 GB ceiling outright. Against a 512 MB container that is a single small request ending the process for everyone, and a page limit does not touch it. Characters are the driver, at roughly 2 KB of resident memory each, so `_measure` in `pdf_statement.py` decompresses the content streams and counts the bytes inside text-show operators — 1–80 ms against the seconds it guards — and refuses anything past `MAX_TEXT_CHARS`. A real statement measures 1.4k characters and a 200-row one 13.6k, so the 25k budget has room; the worst request that now gets through costs 0.8 s and 69 MB, and `PDF_PARSE_SLOTS` bounds how many of those run at once.
- **A malformed upload is a finding, not an exception.** A bad figure in a statement row, an impossible date, a CSV field past the `csv` module's 128 KB limit, or a grant year outside 1900–2100 all come back as findings. That matters beyond tidiness: an unhandled exception is a 500, every 500 writes an `error_logs` row, and the nightly job trims that table to 500 rows — so cheap 500s flush real tracebacks out of the window an admin debugs from.
- **A cell is text unless the server wrote the formula.** The Events sheet is built from formulas that reference the other sheets, so the writer in `app/excel_io.py` has to emit real formulas — but a grant type is free text a user typed, and one starting with `=` used to reach the workbook as a formula, which the shared-account export then delivers to somebody else's spreadsheet. `w()` now escapes every value that opens with `=`, `+`, `-`, `@`, tab or carriage return; the server's own formulas go through `wf()`, which is the only way to write one. Anything reading user data into a workbook takes the same route.
- **Cache invalidation is coalesced, never one thread per write.** Each write used to start its own daemon thread, and every price change started an all-user fan-out with a ten-worker pool of its own — so a loop of ordinary mutations could exhaust threads, connections and CPU. `app/event_cache.py` keeps one dispatcher draining a set of pending user ids into a fixed pool (`EVENT_CACHE_WORKERS`): repeats for the same user collapse into one recompute and concurrent fan-outs into one. Price rows belong to a single user, so price writes recompute that user only; the all-user fan-out is left to the internal invalidation webhook, which authenticates with a shared secret.
- **What a write may store is bounded three ways.** The body limit caps one request, but not a run of them. Free-text fields carry explicit lengths in `schemas.py` (`MAX_LABEL_LEN`, `MAX_NOTES_LEN`) — an encrypted note stores several times the bytes it is given, so an unbounded one is a disk-exhaustion path against every user on the box. Bulk bodies cap their item count, `scaffold/quota.py` caps rows per user per table, and `MUTATION_RATE_LIMIT` caps writes per account per minute. A new user-writable field or list needs all three considered.
- **Invitation verification follows the signed session.** Sign-in binds a keyed tag of the verified email and account ID to the session. Refresh preserves a valid tag without granting one to older sessions. A missing or stale tag requires sender approval, even if the current profile email matches. To verify reset behavior after staging deployment, use the [isolated admin check](administration.md).
- **The invitation limit counts sends, not rows.** It used to count rows in `invitations`, and inviting an address that had been revoked *deletes* the earlier row — the unique constraint on (inviter, email) requires it. Deleting the row deleted the record of the email already sent, so invite → revoke → invite spent the same slot forever. The counter is now its own append-only table (`invite_send_events`), covering new invitations and resends alike, reserved before anything is written so a refusal leaves no pending invitation for an email that never went out.
- **Only the push service may retire a subscription.** `send_push` distinguishes a dead subscription (404/410) from a transient failure, and just the former is deleted. Deleting on any failure meant one timeout or one 500 silently unsubscribed a device for good — and with `VAPID_PRIVATE_KEY` unset, every send "failed", which would have wiped every subscription of every user in a single nightly pass. A device whose subscription was lost that way now re-registers itself silently on next load, since permission is already granted and no prompt is needed.

- **The API accepts two credentials, and the safer one wins where it works.** The web app uses an HttpOnly cookie, which script on the page cannot read; a native shell cannot use a cookie at all, because its WebView origin is not the server's, so it presents a Bearer token instead. `_token_from_request` reads the cookie first, so no existing browser request changed behaviour. The token is only ever handed out to a client that just completed a full PKCE exchange and explicitly asked for it.
- **CORS is native-only, and credential-free.** The middleware wraps the ASGI stack outermost so preflights are answered and CORS headers reach even the maintenance and epic-mode guards — without that a native client sees an opaque network error instead of a 503 it can explain. The allowed origins are constants from `capacitor.config.ts`, not env vars, because they are decided by a file in this repo rather than by the deployment. `allow_credentials` is off: native clients authenticate by Bearer, so there is no reason to let a cross-origin caller send or receive cookies. Were the API ever split onto its own subdomain, the PWA would become cross-origin and both of those choices would have to be revisited.

- **The frontend never assumes it is same-origin with the API.** Every request resolves through `apiUrl()` in `frontend/src/config.ts`, and `apiFetchRaw` in `api.ts` is the only place `fetch` is called. `API_BASE` is empty by default, so the PWA keeps issuing relative `/api` requests exactly as before — a PWA deploy neither sets nor needs an API origin, and baking one in would tie the built image to one domain. The `VITE_API_BASE` build arg it reads is an internal detail of a future native-shell build, whose WebView origin is not the server; its value is always `https://$DOMAIN`, so it should be derived from the `DOMAIN` already set at deploy time rather than configured separately.
- **Anything a native shell would have to do differently lives behind `frontend/src/platform/`.** Four capabilities — how a session is authenticated and stored, key-value storage, handing the user a file, and push registration — are interfaces with a browser implementation. Feature code calls `platform.files.saveBlob(...)` rather than building an `<a download>`, and `platform.auth.openAuthorizationUrl(...)` rather than assigning `window.location`. These are the exact points where a WebView behaves differently from a browser (blob downloads are inert, `PushManager` does not exist, OAuth in an embedded WebView is refused by identity providers), so isolating them keeps one codebase serving both targets.

- **Schema migrations use Alembic.** Migrations live in `backend/alembic/versions/`. Railway's dedicated staging and production pre-deploy commands run Alembic before serving; local PostgreSQL defaults to running it on startup. Independent VPS deployments use an isolated migration step. SQLite test environments use `create_all`. Create a new migration with `alembic revision --autogenerate -m "description"`.
- **Personal event delivery** uses the UTC job date for `last_notified_at`. If no channel accepts a reminder, the job queues only temporary failures and commits other recipients’ successes. The next timer run rechecks current preferences and pending events for those accounts. Permanent rejections leave delivery markers unset and do not trigger retries. Shared summaries stay best effort and run once across personal retries. See [notification recovery](../OPERATIONS.md#notification-recovery).

- **Daily jobs run outside the web process.** `python -m scheduled_jobs` checks whether UTC maintenance (03:00), notifications (07:00), and the admin digest (07:00) are due. A newly installed timer catches up later on the current UTC day, even when the due hour passed before deployment. It stores a runner start/finish heartbeat and the last result of each check, plus the last successful UTC date and timestamp separately for each job in `system_settings`. Admin → Deployment shows the build and these records, warning after 35 minutes without a completed check. Failed jobs retry on the next invocation, and PostgreSQL advisory locks avoid overlap. The scheduler holds one digest lock across all recipient commits. If a provider rejects one address or times out, the digest still attempts the remaining admins. Each success gets a hashed-address completion marker. The job reports failure until every pending recipient succeeds, and subsequent runs that UTC day skip recorded successes. Railway staging and production invoke the command every 15 minutes from dedicated cron services; production uses the enrolled `railway_production_jobs` wrapper. The legacy VPS systemd timer stays disabled on the held origins. Cache prewarming after writes is best effort: a stopped web instance cannot make reads stale because the cache key includes the current inputs.

**MCP Apps UI code (ChatGPT and Claude):** `backend/app/mcp/ui_tools.py` and `retirement_ui.py` register scoped, versioned MCP Apps resources; `portfolio.html`, `retirement.html` and `retirement_compare.html` are the self-contained components. `retirement_tools.py` exposes the Monte Carlo runner and named-field edits. `plugins/epic-stocks/` holds the portable package source and `scripts/build-chatgpt-plugin.py` builds it for a deployment. Component host tests and synthetic screenshots live in `frontend/e2e/plugin-ui.spec.ts` and `plugin-host.ts`.


Price entry and tentative announcement on mobile:

![Share prices](../screenshots/prices-light-mobile.png)
![Tentative price entry](../screenshots/prices-tentative-light-mobile.png)

An estimated price change as the next dashboard event, viewed the day before it applies:

| Mobile | Desktop |
|--------|---------|
| ![Estimated next price change, mobile](../screenshots/dashboard-estimated-price-light-mobile.png) | ![Estimated next price change, desktop](../screenshots/dashboard-estimated-price-light-desktop.png) |

Legacy VPS diagnostic implementation (Railway uses the worker telemetry below): `backend/services/diagnostics.py` defines safe event envelopes and bounded host/scheduler reads; `backend/services/diagnostic_sources.py` reads fixed GitHub/Cloudflare endpoints; `ops/collect_diagnostics.py` and `ops/systemd/epic-stocks-diagnostics.*` collect host metadata outside the app. The deploy workflow installs the collector under `/usr/local/lib/epic-stocks/` and mounts its output directory read-only. Diagnostics installation failures warn without blocking the app release, and first collection is asynchronous. `vars.APP_ENV` overrides the branch default (`main` → production; other refs, including manual feature-branch dispatches → staging); the collector reads that same resolved environment. Container images carry `org.opencontainers.image.revision` for correlation.

Current Railway off-site backups run at 02:20 UTC in dedicated private workers, with encrypted PostgreSQL 18 archives, separate locked manifest anchors and bounded database status/inventory receipts. No R2 credentials are shared with the web or scheduler. See [current backup and recovery](../OPERATIONS.md#6-backups). Legacy VPS backup implementation: `ops/backup_database.py` streams `pg_dump` through `age` to Cloudflare R2 nightly, with the KEK included only inside the age-encrypted `.secrets/` archive; older archives lack this key. `ops/install_backup.sh` installs the timer, settings watcher, `age` and stdlib-only `services/backup_protocol.py`. `services/backup_admin.py` and `scaffold/routers/backups.py` implement the Admin status/settings API; `Backups.tsx` renders the controls. The app can write only the non-secret handoff directory, while the collector snapshot is mounted read-only and R2 credentials remain host-only. Saving settings or requesting a run triggers a fixed systemd service via a path unit, without exposing Docker, systemd, credentials or arbitrary commands to the web container. Admin settings survive redeploys and override deployment defaults. The same script lists and fetches runs for a restore. Fetch publishes a verified pair of encrypted files and their manifest together into a new or empty directory (default `./restore`). Use a fresh destination to retain an earlier restore. See [OPERATIONS.md §6](../OPERATIONS.md#6-backups); tests in `test_backup.py`, `test_backup_admin.py`, `Backups.test.tsx` and `admin-backups.spec.ts`.

The planning presentation uses `frontend/src/app/pages/BeforeRetirement.tsx`
(yearly working-life funding schedule) and `PurchaseResults.tsx` (purchase odds,
counts and timing), alongside the shared `Retirement.math.ts` simulator and
category-specific `LifeEventsPlanner.tsx` editor. The implementation scope and
validation checklist are recorded in [the planning workflow plan](planning-workflow-plan.md).

## Publication packages

Open the [submission control center](../submissions/README.md) for separate ChatGPT
and Claude instructions, paste-ready answers, listing assets, official sources,
reviewer guides and release gates. Generate credential-free ZIPs with
`python scripts/package_submissions.py`; validate only with `--check`.

`backend/directory_reviewer_smoke.py` is the staging-only deployment acceptance
runner. The Deploy workflow runs it after staging starts: it provisions temporary
fictional OpenAI/Anthropic identities, tests public HTTPS login/OAuth, reads and
confirmed persistent writes, verifies admin refusal/revocation, then removes only
its own identities and registrations. It refuses production before touching the
database/network and never prints credentials. No new secrets or environment
settings are required. Narrow staging edge exemptions must allow the reviewer
login and consent flow; a failure blocks promotion rather than claiming success.

Directory metadata links the [server-readable privacy policy](https://epic-stocks.com/privacy-policy) · [Support](https://epic-stocks.com/support)
(with a [plain-text alternative](https://epic-stocks.com/privacy.md)). These public endpoints render the
same repository `PRIVACY.md` without requiring JavaScript or sign-in;
`scaffold/routers/public_privacy.py` handles them and the Docker image includes
the public policy source. The ordinary website privacy screen remains available.

The ChatGPT connector listing uses [Terms of Use](https://epic-stocks.com/terms).
The sign-in page, site footer, and public setup guide link to the page, which renders `TERMS.md` through the
same router without requiring JavaScript or sign-in.

Terms screenshots: [light mobile](../screenshots/public-terms-light-mobile.png), [dark mobile](../screenshots/public-terms-dark-mobile.png).

![Public privacy policy on mobile](../screenshots/public-privacy-light-mobile.png)


### Railway service metrics

The existing private scheduled jobs worker collects the allowlisted Railway RailQL CPU, memory, volume and replica-reporting signals every 15 minutes. It stores bounded, environment-tagged snapshots for 24h, 72h, 7d and 30d in `system_settings`; no provider request runs in FastAPI or MCP. The web server and admin MCP read the same source. It never uses imported VPS samples on Railway. The UI marks available history stale immediately when a collection records a failure, or after 35 minutes without a good collection; previous history remains visible but current readings are suppressed. Missing credentials or provider failures do not block the scheduled jobs.

Use a separate Railway native/public OAuth app with Device Authorization Grant enabled for each environment. Only the enrolled scheduler receives `RAILWAY_METRICS_OAUTH_CLIENT_ID` (public client ID), a random 32-byte hex `RAILWAY_METRICS_STATE_KEY` (sealed scheduler-only variable), and `RAILWAY_METRICS_PAIRING_ATTEMPT` (a unique operator-chosen label for each enrollment attempt). Create the state key securely; never put it in shared variables, source code, logs, GitHub, or the web service. The worker initiates one device grant per attempt, waits at most eight minutes after normal daily jobs, and publishes only the expiring human-readable pairing code to the admin screen. In Railway, select **only** the corresponding Epic Stocks project (not All projects) and authorize `project:viewer`, `offline_access`, and `openid`. The worker validates the exact scopes and single granted project before querying telemetry. It renews access and atomically persists the rotated refresh token as AES-GCM ciphertext in `system_settings`, bound to the enrolled client, project and environment. The web app has no key or tokens; only a fixed verification link and expiring user code are exposed in the admin HTTP response (not MCP); never expose the OAuth device code. If the grant is revoked or the worker key changes after disaster recovery, issue a fresh pairing attempt. Do not copy production credentials to staging or use deployment/account tokens. Production releases remain owner-gated. See [Railway OAuth scopes](https://docs.railway.com/integrations/oauth/scopes-and-user-consent) and [Railway API observability queries](https://docs.railway.com/integrations/api/query-observability-data).
