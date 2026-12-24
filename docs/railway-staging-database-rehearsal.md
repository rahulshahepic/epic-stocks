# Railway staging database rehearsal

This GitHub Actions job copies the Hetzner staging database into a new, uniquely named database on the private Railway staging PostgreSQL service. The existing Railway app database and Hetzner stay in service during the rehearsal. The workflow does not route traffic, copy application keys, enable jobs, or change production.

## Set up the SSH routes

- Check both host keys through the providers' authenticated administrative interfaces. Put the pinned `known_hosts` entries in GitHub's staging `STAGING_VPS_KNOWN_HOSTS` and `RAILWAY_SSH_KNOWN_HOSTS` variables. The latter is for `ssh.railway.com`. Do not trust an unauthenticated scan as the source of either pin.
- Confirm the Hetzner staging deploy account and directory. The workflow uses the existing staging `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`, and `DEPLOY_PATH` configuration.
- Register a short-lived SSH identity with permission to connect to the Railway staging **Postgres** service. Store the private identity in the GitHub staging environment secret `RAILWAY_STAGING_DB_SSH_KEY`. Set `RAILWAY_STAGING_DB_SSH_USER` to the Postgres service instance SSH username reported by Railway. The database does not need a public TCP proxy.

## Run and interpret the rehearsal

**Rehearse the staging database copy to Railway** runs when the owner merges a change to the workflow or transfer script into `staging`. If it fails before SSH due to missing configuration, configure the staged credentials and rerun the failed job as the owner. The workflow also accepts manual dispatch on `staging` when GitHub makes the workflow available for dispatch. It checks both endpoints, generates a read-only PostgreSQL dump on Hetzner, and streams it into a fresh Railway database over the pinned SSH connections. The dump is not uploaded as an artifact or written to a runner file. The SSH routes and destination environment, project and service are explicitly checked before import. A failed restore rolls back its transaction and may leave an empty scratch database. Do not reuse that database on a retry.

The run passes only when the source fingerprints before and after the snapshot match the destination. It covers table contents and sequence definitions and values in application schemas, including OAuth tables, without publishing row data or fingerprints. A changed source invalidates the comparison. A successful restore leaves a complete scratch copy even if a later parity check fails. Record its database name from the workflow run ID and attempt number and remove that copy as soon as the rehearsal evidence is recorded and its use has ended. Verify the exact database is a rehearsal database and that no service points at it before removing it. Hetzner account deletions are not replayed into rehearsal databases.

The Railway application still points to its original database, even when the rehearsal passes.

## Before the live cutover

1. Verify a fresh encrypted staging backup and its deletion-ledger anchor. Inventory active staging OAuth User and Admin connections without exposing tokens.
2. Rehearse and verify a fresh, isolated database with the workflow. Transfer the authoritative Hetzner signing, encryption, push and unsubscribe keys directly into the matching Railway staging application configuration through an approved secret path. Keep the canonical app and OAuth issuer URLs. Keep outbound notifications and all periodic jobs paused on Railway while Hetzner owns them.
3. Quiesce Hetzner application writes and scheduled writers. Keep the original database for rollback. Take and verify the final consistent snapshot in a new destination database while the source remains quiesced. Verify schema parity separately, including the migration revision, constraints, indexes, and required extensions. Point only the Railway staging web service at that verified database. Check decryption of existing data and the canonical-domain certificate before accepting traffic.
4. Switch only the staging DNS record. Verify the Google callback, an existing session where available, an authenticated read of existing staging data, and a read and token refresh through each existing User and Admin MCP connection. Keep the source quiesced so a fallback cannot split writes. If these checks fail before writes resume, restore the prior staging DNS record and resume the source. After Railway accepts writes, preserve the new authoritative database before any rollback.
5. Verify one scheduler owner, the Railway staging backup and ledger path, and the next normal deploy. Revoke the temporary identity and remove unused rehearsal resources after checking that neither environment uses them.
