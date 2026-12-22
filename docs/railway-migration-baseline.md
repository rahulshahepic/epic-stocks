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

CPU and RAM are host readings from 96 samples per environment. Use them to choose what to measure during the staging trial. Railway usage and the bill require service-level measurements. The reported current bill is about $28 per month for both VPSes. Confirm from Hetzner billing, including attached resources and network charges.

**Production cutover gate.** Verify the production backup settings and the presence of a current, usable off-site archive with a deletion-ledger anchor before approving cutover. Site Admin's status shows what the application can see. Confirm against the authorized backup operator view. Perform induced failures and restore rehearsals with fictional data in staging.

## Dependencies and the first Railway instance

| Current dependency | Railway staging checklist |
| --- | --- |
| App image and provenance | Start with the existing [Dockerfile](../Dockerfile). It listens on port 8000 and builds the frontend with commit and environment metadata. Verify both the frontend and API report the deployed commit. Configure Railway's target port or set `PORT=8000`. |
| PostgreSQL 16 and Redis 7 | [Compose](../docker-compose.yml) declares PostgreSQL 16 Alpine with `pg_data` and Redis 7 Alpine. Use private services. Verify live PostgreSQL minor version and installed extensions before selecting the image. Verify Redis configuration and how the application behaves after losing its cache. |
| Migrations | Run `alembic upgrade head` once in a Railway pre-deploy command with private database access. Keep `RUN_MIGRATIONS_ON_STARTUP=0`. Demonstrate that a failed migration halts the release and verify compatibility with the currently serving build. |
| Startup and traffic health | Current `/api/health` verifies app liveness. Prove database-backed readiness and use a separate external check for the canonical public route. Verify failure behavior on staging before using the signal to route among replicas. |
| Shared Caddy edge | Port the [Caddy snippet](../caddy/app.caddy)'s body ceiling, asset and PWA cache rules, per-issuer OAuth CSP, security headers and maintenance response. Verify streaming, proxy trust, origin authentication and resolved client IP in staging. Confirm which other services, if any, share each VPS or the Caddy network before retirement. |
| Cloudflare | Live DNS shows one proxied A record each for apex, staging and www, with automatic TTL. Zone TLS is Full and Always Use HTTPS is on. The zone has custom firewall and rate-limit phases. Capture rollback record values privately, verify www behavior and review host-specific WAF, bot, cache and TLS rules before switching staging. |
| Sign-in and MCP | Confirm the OIDC redirect at `/auth/callback`, both issuers at `/oauth` and `/admin-oauth`, and both MCP paths at `/mcp` and `/admin-mcp` for the temporary and canonical staging hosts. Confirm the canonical production redirect and issuers during the migration rehearsal. |
| Email, push and account continuity | Verify sender and push configuration from a fictional staging account, using test destinations. Inventory the GitHub secret names and VPS-generated secret files listed in the [operations guide](../OPERATIONS.md). Preserve the production data key, signing and VAPID keys via the authorized secret handoff during the later migration. |
| Scheduled work | The [systemd timer](../ops/systemd/epic-stocks-jobs.timer) invokes the existing jobs service every 15 minutes. Map it to one Railway scheduler running the same job CLI. Verify cadence, completion markers, advisory locking and delivery ownership. |
| Backup, deletion ledger and recovery | Move host publication, status and recovery support to separately scoped workloads. Preserve the encrypted R2 archive, independently anchored deletion ledger, masked recovery entry and ability to recover without Hetzner. See the [recovery acceptance plan](backup-recovery-acceptance.md). |
| Deploy control and rollback | Keep the [Deploy workflow](../.github/workflows/deploy.yml) and [Recover backup workflow](../.github/workflows/recover-backup.yml) through validation. Use an environment-scoped Railway deployment identity in GitHub Actions. Verify that production cannot deploy from a Railway source event and that GitHub retains the owner approval. Rehearse selecting the last healthy build from a phone and confirm the corresponding rollback tag resolves. |

The production deploy feed showed [the last successful deployment](https://github.com/rahulshahepic/epic-stocks/actions/runs/51044768548) matching the live build and [a later deployment waiting](https://github.com/rahulshahepic/epic-stocks/actions/runs/51066657245). Staging's MCP deploy feed returned a provider error. GitHub showed successful Test and Branch Check runs on the branch point. Use GitHub Actions directly for the staging Deploy record and exact rollback tag.

## Remaining milestone 1 measurements

- Verify machine and volume sizes, disk utilization, network traffic, PostgreSQL extensions, other Caddy sites, metered costs and which resources each VPS owns. Prefer provider dashboards or existing read-only diagnostics.
- Verify the live GitHub environment approval and identities, environment-scoped secret names, and the rollback tag for each last healthy build. Record the private DNS rollback values and backup artifact identifiers in an approved private location.
- Establish the signed-in baseline on existing staging with a disposable fictional account. Measure dashboard after login and on a warm load, save with read-back, and the retirement simulation with fixed inputs and seed. Record sample count and median/p95. Run the same workload from the same client against the Railway staging build. Restore the fixture and verify it.
- Check actual scheduled-job completion timestamps and alert destinations. Resolve the production backup status. Verify a current, ledger-anchored backup before any production cutover.
- For the first Railway rehearsal, start with these proposed thresholds: staging dashboard, save and fixed simulation p95 at most 20% over Hetzner; zero lost acknowledged saves or duplicate job deliveries in the rehearsal; a ledger-anchored backup no more than 26 hours old and a fresh migration backup before production cutover; and write pause of at most five minutes in a timed staging cutover rehearsal. Revisit timing and the acceptable user-visible error rate after measuring the baseline.

## Provider references

- [Railway pre-deploy commands](https://docs.railway.com/deployments/pre-deploy-command)
- [Railway health checks](https://docs.railway.com/deployments/healthchecks)
- [Railway private networking](https://docs.railway.com/networking/private-networking/how-it-works)
