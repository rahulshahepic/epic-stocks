# Production Railway cutover (draft, not executable)

Refs #1171 and #1136. Neither entry point is enabled. No production state changes
are authorized by this draft. The live Hetzner source remains authoritative.

## Intended sequence

1. On the reviewed main SHA, confirm Railway web is held, private Postgres,
   Redis, backup/ledger and both tunnel connectors are available, and prove
   a private worker can reach the transfer mailbox.
2. Through the protected Deploy workflow, persist a source hold that survives
   reboots and deployments; stop scheduled jobs and app writers, drain DB
   clients, record the final deletion coverage and normal encrypted backup.
3. Stream a full PostgreSQL snapshot through a separately scoped, one-use age
   encrypted transfer; restore only into a new private candidate database.
   Verify all-table fingerprint, schema, keys, deletion coverage and exact SHA.
4. Deploy held web against the verified candidate and verify a Railway backup.
5. Switch the canonical DNS route once, while both web services are held. Check
   that requests reach the intended held Railway instance before allowing writes.
   If that check fails, restore the recorded Hetzner DNS record, verify the old
   route, and lift the source hold. Railway has accepted no writes at this point.
   Record the point at which Railway becomes the writer before enabling writes.
6. Test canonical Google sign-in and existing MCP sessions, enable Railway
   schedules and keep the original source frozen for later retirement.

If the app has already accepted writes on Railway, put it in maintenance again,
drain writes, and restore a fresh Railway backup into a compatible private
PostgreSQL instance on Hetzner. Verify the database and sign-in before moving DNS.
Keep the original Hetzner database available separately until the move settles.
This fallback uses the existing backup and restore process; there is no automatic
reverse migration. Confirm PostgreSQL compatibility before using that fallback.

## Before ready for review

- Use the existing private restore image for the final copy. Its draft commands
  are packaged but remain disabled. Wire the protected workflow and verify the
  Railway service contracts before enabling the commands.
- The frozen production backup guard and the ordinary VPS deployment and
  systemd holds have focused tests. Verify them together in the isolated drill.
- Require exact Cloudflare route/held candidate identification (same SHA alone
  is insufficient); capture source route and verify rollback before reopening.
- Persist source writer guards across reboot and normal deploy; stop candidate
  one-shot backup on abort and guard scheduler handoff against overlap.
- Add protocol, fault/retry, full PostgreSQL restore and workflow tests,
  including no-operational-record-loss and existing MCP registration evidence.
- Verify a production-free isolated rehearsal and green CI; independently review
  the exact head. Promotion and execution remain separately gated.
