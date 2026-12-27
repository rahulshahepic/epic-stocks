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
5. Verify the canonical route has changed to the Railway tunnel while both
   web services are still held. Before enabling writes, durably mark authority
   as moved. After that point never reopen the old database automatically.
6. Test canonical Google sign-in and existing MCP sessions, enable Railway
   schedules and keep the original source frozen for later retirement.

## Before ready for review

- Wire the role and dependencies into the restore image and the protected
  workflow; verify actual Railway GraphQL shapes, service contracts and secrets.
- Implement and test the frozen production backup epoch guard.
- Require exact Cloudflare route/held candidate identification (same SHA alone
  is insufficient); capture source route and verify rollback before reopening.
- Persist source writer guards across reboot and normal deploy; stop candidate
  one-shot backup on abort and guard scheduler handoff against overlap.
- Add protocol, fault/retry, full PostgreSQL restore and workflow tests,
  including no-operational-record-loss and existing MCP registration evidence.
- Verify a production-free isolated rehearsal and green CI; independently review
  the exact head. Promotion and execution remain separately gated.
