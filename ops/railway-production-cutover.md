# Production Railway cutover

> Historical migration runbook: production cut over on December 27, 2026. The Railway database is now authoritative. Do not repeat this procedure, reopen the retained Hetzner writer, or use its old database as a routine rollback. See [current operations](../OPERATIONS.md).

Refs #1171 and #1136. Each phase runs through the owner-approved production
environment in the Deploy workflow on main. Deploy the reviewed main commit
normally to Hetzner before using the cutover phases.

## Intended sequence

1. Record the current proxied Cloudflare apex record and confirm the intended
   production tunnel and both connectors. Keep the original record available
   for rollback. `preflight` checks the serving Hetzner route, the held Railway
   web service, and the private worker's access to Postgres and the transfer
   mailbox while the site continues serving. `prepare` repeats these checks
   before starting downtime, so a separate dispatch of `preflight` is optional.
2. Run `prepare` to persist a source hold that survives
   reboots and deployments; stop scheduled jobs and app writers, drain DB
   clients, record the final deletion coverage and normal encrypted backup.
3. Stream a full PostgreSQL snapshot through a separately scoped, one-use age
   encrypted transfer; restore only into a new private candidate database.
   Verify all-table fingerprint, schema, keys, deletion coverage and exact SHA.
4. Deploy held web against the verified candidate and verify a Railway backup.
5. Switch the canonical DNS route once, while both web services are held.
   Read back the Cloudflare record and run `activate`. The command checks the
   reviewed build, the expected imported database and the hold on the canonical
   route before it changes writer authority. If the held check fails, restore
   the original Hetzner DNS record and run `abort`. The abort command requires
   a positive Hetzner response and refuses once activation begins. If activation
   fails after it records the boundary, retain the Hetzner hold and use the
   journal to retry `activate` on the same reviewed build.
6. Test canonical Google sign-in and existing MCP sessions, then run `finish`
   to enable Railway schedules. Keep the original source frozen for retirement.

If the app has already accepted writes on Railway, put it in maintenance again,
drain writes, and restore a fresh Railway backup into a compatible private
PostgreSQL instance on Hetzner. Verify the database and sign-in before moving DNS.
Keep the original Hetzner database available separately until the move settles.
This fallback uses the existing backup and restore process; there is no automatic
reverse migration. Confirm PostgreSQL compatibility before using that fallback.

The GitHub workflow, dry-run authority checks and fictional PostgreSQL restore
are exercised in CI. The canonical route and identity checks run as part of the
approved move. Enabling recurring production deploys on Railway is separate
from this one-time move.
