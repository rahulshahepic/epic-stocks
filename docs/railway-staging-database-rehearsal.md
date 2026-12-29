# Railway staging database rehearsal

> Historical migration/rehearsal runbook: staging now serves from Railway. The old Hetzner source is held; do not reactivate it or run the cutover steps again. For normal deployments and current backup operations see [OPERATIONS.md](../OPERATIONS.md).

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

## Reusing the existing R2 backup for migration

A normal disaster recovery is **not** a transparent migration. Recovery
intentionally deletes restored OAuth authorization codes and grants and
rotates the JWT signing key so old disconnected sessions cannot become valid
again. Keep those disaster-recovery protections. For the Railway move, use a
distinct exact-source migration path and preserve the active User and Admin
MCP registrations, grants, retired refresh-token verifiers, user session
versions, redirect policy, canonical issuer URLs and actual signing key from
the encrypted secrets archive. The KEK must also match; generating either
key anew is not valid migration.

A staging backup now attempts a read-only fingerprint of its complete
database and checks the signing and encryption key files before and after
creating the encrypted archive. The manifest's `staging_migration` record
reports whether the source matched at both observations, the normal backup's
excluded tables were empty, and the required key files and ledger anchor were
present. If the hosts are still serving writes, the result may be
`source_changed`. Missing evidence, an unverified ledger, missing key files
or any excluded data must block relying on that backup alone for zero-loss
migration; the regular backup still succeeds when its normal requirements
are satisfied. The five excluded tables remain excluded: private support
material must never be added to ordinary off-site backups. Admin backup
status exposes only the bounded result and the names of nonempty excluded
tables for the last successful staging run, not row data, fingerprints or
secrets.

The dedicated Railway rehearsal worker can compare an isolated restore against
the staging backup manifest. It checks the complete fingerprint, including
OAuth rows, and stops if the copy differs. The existing owner-dispatched SSH
rehearsal continues to compare its raw source fingerprint.

## Staging migration from the masked card

Before cutover, the existing staging Admin MCP opens the dedicated card with
`admin_show_recovery({})` when the staging worker, challenge, and VPS backup
inventory are available. `railway: true` explicitly opens the migration card,
and `railway: false` opens the standard recovery card. The migration card
preselects the newest retained VPS backup. The only action for the owner is to
paste the offline decryption identity into the masked field and submit it.
The card refreshes with `admin_recovery_status({})`, which takes no arguments.

![Masked Railway staging recovery card on a phone](../screenshots/railway-staging-recovery-card.png)

The staging recovery host checks the exact backup, the independent deletion
records, and the matching source keys. It creates a separate one-use transfer
identity, restores into an isolated Railway database, verifies the database and
OAuth fingerprints, and clears the temporary transfer. The original
decryption identity stays in the recovery process. The card displays
**Railway backup restore verified** when the exact worker confirms parity.

During a staging deploy to the active Hetzner host, a read-only check uses the
installed recovery client and the host's stored token. Look for **Verified the
staging Railway token scope and private rehearsal worker** in the VPS deploy
step before opening the card for a retry. The check does not start a restore.

The release operator handles the remaining steps using the existing connected
GitHub, Railway, Cloudflare, and staging MCP accounts. All Deploy phases below
run on `staging` through the existing staging approval and deployment
credentials. The production environment is outside the migration.

1. Verify the staging deploy, the masked restore result, and the dedicated
   Railway PostgreSQL volume. Save the existing staging DNS
   record and verify the Railway custom domain configuration before freezing
   writes. With the authorized Railway account, connect the private deletion
   ledger, scheduler, and backup services to the staging repository with
   automatic deployments disabled. Prepare checks the repository and
   automatic deployment settings before pausing Hetzner.
2. Dispatch **Deploy** with `railway_cutover_phase=prepare`. The job accepts a
   verified masked rehearsal from the current staging build or an ancestor
   whose only differences are the cutover coordinator, its tests, and this
   runbook. Changes to the app, restore worker, backup code, or other files
   require a fresh rehearsal. The job reads the
   effective sign-in and email settings from the running staging app before
   pausing it. It then holds the Hetzner writer and scheduled jobs, uploads a fresh anchored
   R2 backup, and verifies the final isolated Railway restore against the frozen source,
   including every recorded OAuth table. It stages the original signing and
   encryption keys and the existing Google settings directly in the private
   Railway web configuration. Railway answers its private provider readiness probe while the public API
   and scheduler are paused; see the HTTP parity procedure below.
   The existing staging-only Railway project token is installed in the root-only
   backup environment on Hetzner. The masked path uses the installed Python R2
   client and gives Railway only an encrypted object and a short-lived GET URL.
   The staging web authenticates Cloudflare origin requests before trusting
   CF-Connecting-IP; Railway proxy forwarding headers alone are not trusted. The move transfers the original unsubscribe key, mode
   and ChatGPT UI origin along with the login configuration.
   A failed preparation reports the affected step without printing private
   configuration. Check that Hetzner is serving again before retrying.
3. Prepare requires the dedicated Railway backup worker to publish an encrypted
   R2 archive from the verified final database and record its manifest in the
   independent ledger. Prepare verifies that exact receipt, archive and anchor
   before the release operator switches the staging hostname. Where the existing Railway plan supports volume backups, take one
   as a second recovery copy. Before activation, restoring the original DNS
   record and running `railway_cutover_phase=abort` returns the source to service.
4. Dispatch **Deploy** with `railway_cutover_phase=activate`. It verifies
   canonical readiness, opens Railway, and starts the scheduler there. Verify
   existing account data, Google sign-in, and both an authenticated read and a
   token refresh through each existing User and Admin MCP connection. Record
   the new source of writes before the next dual deploy.
   The dedicated Railway cron service runs `python -m scheduled_jobs` every
   15 minutes. The web's readiness check also verifies access to the private
   deletion-ledger service at the same epoch. Only the private ledger service
   holds the independent R2 credentials for recording deletions.
   The separate R2 backup service runs nightly at 02:20 UTC. It uses the same
   public backup recipient, retention and locked manifest ledger. Confirm the
   first scheduled receipt and retain the original encrypted source archives.
   Railway archives and their retention are under `staging/railway/`. List or
   fetch them using `ops/backup_database.py list --environment staging --source railway`
   or `ops/backup_database.py fetch --environment staging --source railway --run <run> --dest <new-directory>`
   with the authorized R2 credentials. Verify the independent ledger anchor
   before restoring a Railway archive on an isolated PostgreSQL 18 server.
   A scratch CI drill validates the encrypted download, recovered app key and
   an OAuth fixture row on PostgreSQL 18. The VPS card only offers VPS archives
   and uses PostgreSQL 16. The canonical Railway Admin MCP does not yet expose a
   masked restore path for Railway-origin archives. The Hetzner standby retains
   the pre-move database.
5. Keep the Hetzner database and application as a standby. After activation
   starts, any recovery must preserve Railway writes and refreshed grants.
   The deploy guard leaves the Hetzner site's public route and scheduled
   writers paused during subsequent dual deploys.

The staging merge tip can advance while the public hostname is switching. Each
protected phase runs the cutover code from the exact current trusted `staging`
commit without changing the held Hetzner checkout. Activation and abort read
the prepared commit from the source journal. This lets the operator land a
fix to the cutover script itself through the normal staging review and CI
gates, then rerun the appropriate protected phase from the current workflow.
If activation cannot start that build with writes enabled, land a fix through
the usual staging review and CI gates. Run Deploy on the current staging head
with `railway_cutover_phase=repair`. Repair retains the journal's Railway
database and held Hetzner source, deploys the corrected build, and requires
canonical readiness before restoring the Railway schedules. A preactivation
abort that cannot confirm the backup service stopped reopens Hetzner with its
backup timers paused. Rerun abort to return backup ownership once Railway is
reachable. A successful abort disables the Railway backup schedule, stops any
unfinished backup, and queues a fresh VPS backup to refresh the host catalogue.


### After activating Railway: HTTP policy and CDN

Follow [the Railway staging HTTP and origin parity runbook](../OPERATIONS.md#railway-staging-http-and-origin-parity). The canonical proxied staging hostname is the only public route. Provider readiness is private and checks the database, ledger and schema; it needs no generated public hostname. The pre-deploy migration runs once per new web deployment, never at web startup. A paused recovery candidate does not write migrations; activation must verify the schema before serving.

For regression and smoke-test evidence, use the existing fictional staging accounts, not real records or a new restore. Record exact build, private provider readiness, canonical Google sign-in, both MCP reads and refresh, static and private cache headers, direct-origin denials, and the next normal Deploy on issue #1136. Do not deploy production or reopen the old source writer as part of this milestone.
