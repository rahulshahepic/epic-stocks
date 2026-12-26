# Railway migration baseline

Tracking issue [#1136](https://github.com/rahulshahepic/epic-stocks/issues/1136). Inventory observed on December 22, 2026, at approximately 8:05 a.m. Central. Repository configuration was read from staging at `e7d321abb710ef84c5e0b72fe0faabe3d7e4b686`. This document records the first milestone's evidence and what remains to measure.

## Live baseline

| Measure | Hetzner staging | Hetzner production |
| --- | --- | --- |
| Deployed API build | `e7d321abb710ef84c5e0b72fe0faabe3d7e4b686` | `ae00b0a52d184db47d0857fce11f1b8d26fc970b` |
| CPU, 24-hour sample p95 / max | 7.1% / 45.5% | 23.2% / 62.2% |
| RAM, 24-hour sample p95 / max | 1,409 / 1,436 MiB | 1,278 / 1,415 MiB |
| RAM capacity / maximum sampled database size | 1.87 GiB / 15.0 MiB | 7.57 GiB / 14.3 MiB |
| Latest off-site backup reported by Site Admin | 7:07 a.m. Central, about 58 minutes old, with deletion-ledger anchor | Reported unconfigured and disabled on two reads. No last success returned. |
| Scheduler evidence | History collector current. No completion records returned. | History collector current. No completion records returned. |

CPU and RAM are host readings from 96 samples per environment. Use them to choose what to measure during the staging trial. Railway usage and the bill require service-level measurements.

Hetzner billed **$28.18 each month** for October and November 2026. Each invoice lists one CPX11 server ($6.99), one CCX13 server ($19.99), and two primary IPv4 addresses ($1.20 total). Neither invoice charges for add-on traffic or separate volumes. These invoices establish the billed total. Actual traffic, attached storage and services sharing either host still need provider evidence.

**Production cutover gate.** Verify the production backup settings and the presence of a current, usable off-site archive with a deletion-ledger anchor before approving cutover. Site Admin's status shows what the application can see. Confirm against the authorized backup operator view. Perform induced failures and restore rehearsals with fictional data in staging.

## Dependencies and the first Railway instance

| Current dependency | Railway staging checklist |
| --- | --- |
| App image and provenance | Start with the existing [Dockerfile](../Dockerfile). It listens on port 8000 and builds the frontend with commit and environment metadata. Verify both the frontend and API report the deployed commit. Configure Railway's target port or set `PORT=8000`. |
| PostgreSQL 16 and Redis 7 | [Compose](../docker-compose.yml) declares PostgreSQL 16 Alpine with `pg_data` and Redis 7 Alpine. Use private services. Verify live PostgreSQL minor version and installed extensions before selecting the image. Verify Redis configuration and how the application behaves after losing its cache. |
| Migrations | Run `alembic upgrade head` once in a Railway pre-deploy command with private database access. Keep `RUN_MIGRATIONS_ON_STARTUP=0`. Demonstrate that a failed migration halts the release and verify compatibility with the currently serving build. |
| Startup and traffic health | Current `/api/health` verifies app liveness. Prove database-backed readiness and use a separate external check for the canonical public route. Verify failure behavior on staging before using the signal to route among replicas. |
| Shared Caddy edge | Port the [Caddy snippet](../caddy/app.caddy)'s body ceiling, asset and PWA cache rules, per-issuer OAuth CSP, security headers and maintenance response. Verify streaming, proxy trust, origin authentication and resolved client IP in staging. Confirm which other services, if any, share each VPS or the Caddy network before retirement. |
| Cloudflare | Live DNS shows one proxied A record each for apex, staging and www, with automatic TTL. Zone TLS is Full and Always Use HTTPS is on. The zone has custom firewall and rate-limit phases. The [private rollback capture is recorded on #1136](https://github.com/rahulshahepic/epic-stocks/issues/1136#issuecomment-7971202241). Verify www behavior and review host-specific WAF, bot, cache and TLS rules before switching staging. |
| Sign-in and MCP | Confirm the OIDC redirect at `/auth/callback`, both issuers at `/oauth` and `/admin-oauth`, and both MCP paths at `/mcp` and `/admin-mcp` for the temporary and canonical staging hosts. Confirm the canonical production redirect and issuers during the migration rehearsal. |
| Email, push and account continuity | Verify sender and push configuration from a fictional staging account, using test destinations. Inventory the GitHub secret names and VPS-generated secret files listed in the [operations guide](../OPERATIONS.md). Preserve the production data key, signing and VAPID keys via the authorized secret handoff during the later migration. |
| Scheduled work | The [systemd timer](../ops/systemd/epic-stocks-jobs.timer) invokes the existing jobs service every 15 minutes. Map it to one Railway scheduler running the same job CLI. Verify cadence, completion markers, advisory locking and delivery ownership. |
| Backup, deletion ledger and recovery | Move host publication, status and recovery support to separately scoped workloads. Preserve the encrypted R2 archive, independently anchored deletion ledger, masked recovery entry and ability to recover without Hetzner. See the [recovery acceptance plan](backup-recovery-acceptance.md). |
| Deploy control and rollback | Keep the [Deploy workflow](../.github/workflows/deploy.yml) and [Recover backup workflow](../.github/workflows/recover-backup.yml) through validation. Use an environment-scoped Railway deployment identity in GitHub Actions. Verify that production cannot deploy from a Railway source event and that GitHub retains the owner approval. Rehearse selecting the last healthy build from a phone and confirm the corresponding rollback tag resolves. |

## Deployment, recovery and scheduler evidence

Verified on December 22, 2026, at approximately 4 p.m. Central. The resource measurements above remain the earlier snapshot.

| Environment | Successful GitHub Deploy | Rollback tag | Live Admin MCP build |
| --- | --- | --- | --- |
| Staging | [51091993545](https://github.com/rahulshahepic/epic-stocks/actions/runs/51091993545) | `deployed/staging/51091993545` | `414edbc2df7acb6dd5ef66bf8640c6d1326caad0` |
| Production | [51096923630](https://github.com/rahulshahepic/epic-stocks/actions/runs/51096923630) | `deployed/production/51096923630` | `8859af58a8fcfe6e8c4160f1ebfc763c20f05fe8` |

The rollback tags resolve to the listed builds. The live GitHub [production environment](https://github.com/rahulshahepic/epic-stocks/settings/environments) requires `rahulshahepic` to approve and accepts only the `main` branch. GitHub's prevent-self-review setting is off. Staging accepts protected branches and has no required reviewer.

Both schedulers reported healthy. Maintenance completed at about 9 p.m. Central on December 21. Notifications and the admin digest completed at about 1 a.m. Central on December 22. On both current builds the host collector verified that Redis uses tmpfs, persistence is disabled and the active cache has zero persistent volume bytes. PostgreSQL version, extensions and filesystem volume measurements still need provider evidence.

Staging recorded a successful December 22 backup with a deletion-ledger anchor. Production's host status still reports backups as unconfigured. The [read-only bucket check](https://github.com/rahulshahepic/epic-stocks/issues/1136#issuecomment-7967454058) found zero objects in the named production bucket, which was created after the last production deploy. A read-only inspection on December 22 found no `BACKUP_*` entries among the GitHub production environment's secrets or variables. The deploy workflow expects `BACKUP_ACCESS_KEY_ID` and `BACKUP_SECRET_ACCESS_KEY` and reads `BACKUP_R2_ACCOUNT_ID`, `BACKUP_BUCKET`, `BACKUP_AGE_RECIPIENT` and optional `BACKUP_RETENTION_DAYS`. Confirm the scoped R2 writer and supply the deployment inputs through the authorized configuration path, then verify a fresh ordinary archive and its ledger anchor in both the operator view and R2 after the owner-approved deploy and before cutover.

## Fictional staging connector timing

On December 22, the staging User MCP used the isolated `established` scenario, fixture version 3, on the Hetzner staging build listed above. Timings are elapsed connector-call times from the same Work session, including transport and connector overhead. Calls within each read series were sequential. The two series ran concurrently. With eight samples per operation the nearest-rank p95 is the maximum, so repeat with a larger sample before treating the p95 as a cutover gate.

| Operation | Successful samples | Median | p95 |
| --- | ---: | ---: | ---: |
| Dashboard read, signed-in fixture | 8/8 | 608 ms | 2,116 ms |
| Retirement simulation, 10,000 paths, seed 1136 | 8/8 | 2,413 ms | 2,781 ms |
| Confirmed retirement setting save plus read-back | 1/1 | 5,493 ms | Pending more samples |

The save changed the fictional annual spending setting from 65 to 66, then a second preview and confirmation restored 65. A fresh read verified the restoration on the same fixture. Browser sign-in and page rendering still need their own timings.

A second read-only sample at approximately 7:08 p.m. Central used the same scenario, fixture generation and staging build (`414edbc2df7acb6dd5ef66bf8640c6d1326caad0`). Within each operation the calls ran sequentially, with the two series running concurrently. The p95 is the 23rd of 24 sorted observations. The measurements include connector and transport overhead.

| Operation | Successful samples | Median | p95 |
| --- | ---: | ---: | ---: |
| Dashboard read | 24/24 | 820 ms | 1,480 ms |
| Retirement simulation, 10,000 paths, seed 1136 | 24/24 | 2,625 ms | 3,372 ms |

The production rollback tag `deployed/production/51044768548` resolves to `ae00b0a52d184db47d0857fce11f1b8d26fc970b`. GitHub Actions showed the production deploy job in the next run waiting while its staging evidence job had passed. The current environment gate and rollback tags are recorded above.

## Fictional staging browser timing

On December 22 at approximately 8:13 p.m. Central, staging Admin MCP paired a fresh Chromium 158 profile with fictional review account 5 (established scenario) for #1139 at head `5ae9f7b273883357d23ff05e25c3725f1940866e`. The deployed API build was `414edbc2df7acb6dd5ef66bf8640c6d1326caad0`. The browser used a 375 × 812 mobile viewport with service workers disabled. The first attempt reached the populated dashboard but hit a transport error during save read-back. Its cleanup check verified the original parameters. The table uses the second, complete run.

| Browser operation | Successful samples | Median | Maximum |
| --- | ---: | ---: | ---: |
| Paired sign-in to populated dashboard | 1/1 | 1,458 ms | 1,458 ms |
| Signed-in dashboard reload to populated summary | 8/8 | 830 ms | 866 ms |
| Retirement spending edit through autosave and a fresh read-back | 8/8 | 767 ms | 925 ms |

Dashboard timing starts at reload and ends when the dated dashboard response succeeds and the populated summary appears. Saves start with a field edit and include the UI debounce and an independent same-origin read. The fixture alternated between its original and temporary fictional values. A fresh read verified the full retirement parameter set matched the original after the run. Repeat the same workload against Railway staging. These are small samples from one runner; use larger samples before enforcing p95 cutover thresholds.

## Remaining milestone 1 measurements

- Map the billed server plans to staging and production. Verify volume sizes, disk utilization, network traffic, PostgreSQL extensions, other Caddy sites and which resources each VPS owns. Prefer provider dashboards or existing read-only diagnostics.
- Finish verifying the deployment identities and staging environment-scoped secret names using authorized access. The private DNS rollback record includes the staging backup reference.
- Repeat the browser and connector workloads from the same client against Railway staging as part of milestone 2. Use larger samples for the cutover thresholds.
- Verify where operational alerts are delivered. Resolve the production backup status. Verify a current, ledger-anchored backup before any production cutover.
- For the first Railway rehearsal, start with these proposed thresholds: staging dashboard, save and fixed simulation p95 at most 20% over Hetzner; zero lost acknowledged saves or duplicate job deliveries in the rehearsal; a ledger-anchored backup no more than 26 hours old and a fresh migration backup before production cutover; and write pause of at most five minutes in a timed staging cutover rehearsal. Revisit timing and the acceptable user-visible error rate after measuring the baseline.

## Provider references

- [Railway pre-deploy commands](https://docs.railway.com/deployments/pre-deploy-command)
- [Railway health checks](https://docs.railway.com/deployments/healthchecks)
- [Railway private networking](https://docs.railway.com/networking/private-networking/how-it-works)
