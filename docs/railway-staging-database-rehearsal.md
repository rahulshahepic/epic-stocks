# Railway staging database rehearsal

This GitHub Actions workflow makes an isolated copy of the Hetzner staging database in Railway. The staging app and PostgreSQL service keep their current configuration during the rehearsal.

## Configure staging

- Verify the Hetzner host key using an authenticated console or an existing trusted record. Set GitHub’s staging variable `STAGING_VPS_KNOWN_HOSTS` to the corresponding OpenSSH entry for `VPS_HOST`. The workflow uses the existing staging `VPS_USER`, `VPS_SSH_KEY` and `DEPLOY_PATH`.
- Provide a private R2 bucket dedicated to short-lived migration snapshots with an expiry rule for `rehearsal/`. GitHub’s staging variables `REHEARSAL_R2_ENDPOINT` and `REHEARSAL_R2_BUCKET` specify its HTTPS account endpoint and bucket. Store the bucket-scoped Object Read & Write key in the staging secrets `REHEARSAL_R2_ACCESS_KEY_ID` and `REHEARSAL_R2_SECRET_ACCESS_KEY`.
- Create a dedicated Railway service named `staging-db-rehearsal` in the Epic Stocks staging project, with no public domain, TCP proxy or persistent volume. Use `ops/railway-staging-db-rehearsal.Dockerfile`, a single replica and restart policy **Never**. Connect it to the repository’s staging branch with automatic deploys disabled. Set `PGHOST` to `postgres.railway.internal`, `PGPORT` to `5432`, and `PGUSER` and `PGPASSWORD` to references to the staging Postgres service. Set GitHub’s staging variable `RAILWAY_REHEARSAL_WORKER_ID` to the dedicated service ID. Use the existing staging Railway project token; the workflow verifies the token scope and worker name before taking a snapshot.
- Confirm the Railway PostgreSQL server is version 17 or later before dispatching. The worker uses PostgreSQL 18 client tools. The restore stream includes `transaction_timeout`, which PostgreSQL 16 and earlier reject.

Railway does not publish stable SSH gateway fingerprints. The worker uses the private PostgreSQL address, and the snapshot crosses between providers as age-encrypted ciphertext in R2.

## Run and interpret the rehearsal

Dispatch **Rehearse the staging database copy to Railway** on `staging` as the repository owner. The workflow checks the requested commit is still the staging tip and shares the staging deploy lock. For each attempt it creates a one-time age key and streams the source dump into age. The encrypted object has a 20-minute signed download link. The worker verifies the complete encrypted archive before creating a uniquely named scratch database, restores in one transaction, and compares fingerprints of its tables and sequences with the source. The workflow checks the exact worker deployment for the current run and attempt’s success message. It removes the encrypted object and blanks the worker’s per-run inputs on exit. The R2 expiry rule covers interrupted runs.

A failed restore or parity check can leave a scratch database. Record its name from the run ID and attempt number, verify that no service points at it, and remove it once its evidence is captured. Hetzner account deletions do not propagate into a scratch copy. The Railway app continues to use its original database after a passing rehearsal.

## Before the live cutover

1. Verify a fresh encrypted staging backup and its deletion-ledger anchor. Inventory active staging OAuth User and Admin connections without exposing tokens.
2. Rehearse and verify a fresh, isolated database with the workflow. Transfer the authoritative Hetzner signing, encryption, push and unsubscribe keys directly into the matching Railway staging application configuration through an approved secret path. Keep the canonical app and OAuth issuer URLs. Keep outbound notifications and all periodic jobs paused on Railway while Hetzner owns them.
3. Quiesce Hetzner application writes and scheduled writers. Keep the original database for rollback. Take and verify the final consistent snapshot in a new destination database while the source remains quiesced. Verify schema parity separately, including the migration revision, constraints, indexes, and required extensions. Point only the Railway staging web service at that verified database. Check decryption of existing data and the canonical-domain certificate before accepting traffic.
4. Switch only the staging DNS record. Verify the Google callback, an existing session where available, an authenticated read of existing staging data, and a read and token refresh through each existing User and Admin MCP connection. Keep the source quiesced so a fallback cannot split writes. If these checks fail before writes resume, restore the prior staging DNS record and resume the source. After Railway accepts writes, preserve the new authoritative database before any rollback.
5. Verify one scheduler owner, the Railway staging backup and ledger path, and the next normal deploy. Revoke the temporary identity and remove unused rehearsal resources after checking that neither environment uses them.
