"""Protected production move: prepare, abort, activate and resume without stale writers."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from functools import partial
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, build_opener

import backup_database as backup
import recovery_cutover as source
from railway_backup_handoff import assert_deletions_covered, new_transport_identity
from railway_production_final_import import coordinates, FIELDS
from railway_production_settings import (
    PROJECT, ENVIRONMENT, WEB, JOBS, BACKUP, TOKEN_NAME, BACKUP_ENV_FILE,
    HOLD as WEB_HOLD, source_settings, service_check, transfer, upsert,
)
from railway_restore_mailbox import Mailbox
from railway_staging_rehearsal import FINGERPRINT_SQL, MAX_DUMP_BYTES, NoRedirect, api_request, railway
from recovery_ledger import Ledger
from recovery_worker import STATE_DIR, atomic_json, command, storage
from services.backup_protocol import CONFIG_DIR, destination_id, read_json, run_timestamp

RESTORE = "9d9904fd-e47c-44dc-9b66-925e56b9bbaf"
DATABASE = "af214bae-9f8b-4614-befa-2162be689261"
LEDGER = "19cd8530-e09e-4c6e-a582-fa7610e5b5a7"
TUNNELS = {"c6baa02d-2aaa-4be6-a12f-ca4cbccd2a94": "production-cloudflared",
           "8649c524-9eca-4c4f-a6fb-51a8e8b64210": "production-cloudflared-west"}
JOURNAL = "railway-production-cutover.json"
SOURCE_HOLD = backup.PRODUCTION_SOURCE_HOLD.name
CANONICAL = "https://epic-stocks.com"
RESTORE_COMMAND = "/usr/local/bin/epic-restore-entrypoint serve"
IMPORT_COMMAND = "/usr/local/bin/epic-restore-entrypoint final-import"
PREFLIGHT_COMMAND = "/usr/local/bin/epic-restore-entrypoint final-preflight"
DB_URL = "postgresql://${{Postgres.PGUSER}}:${{Postgres.PGPASSWORD}}@postgres.railway.internal:5432/"
TIMERS = (source.TIMER, *source.BACKUP_TRIGGERS)


class MoveError(Exception):
    pass


def require(ok, message):
    if not ok:
        raise MoveError(message)


def now():
    return datetime.now(timezone.utc)


def host_env():
    require(stat.S_IMODE(BACKUP_ENV_FILE.stat().st_mode) & 0o077 == 0, "Unsafe backup environment permissions.")
    result = {}
    for line in BACKUP_ENV_FILE.read_text().splitlines():
        name, sep, value = line.partition("=")
        if sep and name.startswith(("BACKUP_", "RECOVERY_LEDGER_", "RAILWAY_RESTORE_MAILBOX_",
                                    "RAILWAY_PRODUCTION_RESTORE_")):
            require(name not in result, "Duplicate host backup setting.")
            result[name] = value
    return result


def instance(graphql, service, name):
    result = graphql(
        "query ($id: String!, $environmentId: String!) { service(id: $id) { id name } "
        "serviceInstance(serviceId: $id, environmentId: $environmentId) { cronSchedule startCommand "
        "source { repo image } latestDeployment { id status } healthcheckPath preDeployCommand } }",
        {"id": service, "environmentId": ENVIRONMENT}, "production service identity")
    require(result.get("service") == {"id": service, "name": name}
            and isinstance(result.get("serviceInstance"), dict), "Production service identity mismatch.")
    return result["serviceInstance"]


def no_autodeploy(graphql, service):
    data = graphql(
        "query ($projectId: String!, $environmentId: String!, $serviceId: String!) { "
        "serviceInstanceAutoDeployStatus(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) { enabled } }",
        {"projectId": PROJECT, "environmentId": ENVIRONMENT, "serviceId": service}, "production auto-deploy check")
    require((data.get("serviceInstanceAutoDeployStatus") or {}).get("enabled") is False,
            "Disable automatic deployment on the production candidate.")


def variables(graphql, service):
    # The token is scoped to this project/environment; values never leave this process.
    result = graphql("query ($projectId: String!, $environmentId: String!, $serviceId: String!) { "
                     "variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) }",
                     {"projectId": PROJECT, "environmentId": ENVIRONMENT, "serviceId": service},
                     "production hold switches")
    values = result.get("variables")
    require(isinstance(values, dict), "Cannot verify production service switches.")
    return values


def scope(graphql):
    require(graphql("query { projectToken { projectId environmentId } }", {},
                    "production token scope").get("projectToken") == {"projectId": PROJECT, "environmentId": ENVIRONMENT},
            "Wrong Railway project or environment.")


def config(graphql, service, **settings):
    result = graphql(
        "mutation ($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) { "
        "serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }",
        {"serviceId": service, "environmentId": ENVIRONMENT, "input": settings}, "production service settings")
    require(result.get("serviceInstanceUpdate") is True, "Railway did not confirm production service settings.")


def deploy(graphql, service, name, sha, *, receipt=None, pause=time.sleep):
    result = graphql(
        "mutation ($serviceId: String!, $environmentId: String!, $commitSha: String!) { "
        "serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }",
        {"serviceId": service, "environmentId": ENVIRONMENT, "commitSha": sha}, "production exact deploy")
    deployment = result.get("serviceInstanceDeployV2")
    require(isinstance(deployment, str) and re.fullmatch(r"[a-f0-9-]{36}", deployment),
            "Missing exact deployment ID.")
    for _ in range(60):
        latest = instance(graphql, service, name).get("latestDeployment") or {}
        if latest.get("id") == deployment:
            status = latest.get("status")
            if status in {"SUCCESS", "COMPLETED"}:
                if receipt is None or receipt(deployment):
                    return deployment
            elif status not in {"QUEUED", "INITIALIZING", "WAITING", "BUILDING", "DEPLOYING"}:
                raise MoveError("Production candidate deployment failed.")
        pause(10)
    raise MoveError("Production candidate deployment did not verify.")


def log_matches(graphql, deployment, expected):
    result = graphql("query ($id: String!) { deploymentLogs(deploymentId: $id, limit: 100) { message } }",
                     {"id": deployment}, "production worker receipt")
    return any(expected.fullmatch(x.get("message", "").strip()) for x in result.get("deploymentLogs") or [])


def source_route(*, held):
    request = Request(f"{CANONICAL}/api/health?cutover_probe={secrets.token_hex(8)}",
                      headers={"Cache-Control": "no-cache"})
    try:
        with build_opener(NoRedirect).open(request, timeout=15) as response:
            return not held and response.status == 200 and response.headers.get("X-Epic-Cutover-Origin") == "hetzner"
    except HTTPError as exc:
        with exc:
            return held and exc.code == 503 and exc.headers.get("X-Epic-Cutover-Origin") == "hetzner"
    except OSError:
        return False


def health(sha, database, *phases):
    match = re.fullmatch(r"epic_move_([a-f0-9]{32})", database)
    if not match:
        return False
    move = match[1]
    url = f"{CANONICAL}/api/health?railway_commit={sha}&production_move={move}&probe={secrets.token_hex(8)}"
    try:
        reply = api_request(url, {"Cache-Control": "no-cache"}, step="canonical production health")
        return any(reply == {"status": "ok", "commit": sha, "production_move": move, "phase": phase}
                   for phase in phases)
    except Exception:
        return False


def preflight(graphql, sha, deploy_path, env):
    scope(graphql)
    require(re.fullmatch(r"[a-f0-9]{40}", sha) and backup._commit(deploy_path) == sha,
            "Deploy the reviewed main commit on Hetzner before the final move.")
    require(source_route(held=False), "Canonical health did not confirm the serving Hetzner source.")
    source.require_open_site()
    runtime = source_settings(deploy_path)
    settings, cfg = storage("production", CONFIG_DIR, env)
    epoch = runtime["RECOVERY_LEDGER_EPOCH"]
    require(epoch == env.get("RECOVERY_LEDGER_EPOCH"), "Source deletion ledger epoch mismatch.")
    Ledger.configured("production", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                     "BACKUP_BUCKET": settings["bucket"]})
    mailbox = Mailbox.configured(cfg, env)
    status = mailbox.status()
    require(isinstance(status, dict) and status.get("environment") == "production"
            and status.get("destination_id") == destination_id(settings)
            and (status.get("job") or {}).get("state") == "railway_verified",
            "The prior production private restore was not verified.")
    for target, name in ((WEB, "web"), (JOBS, "production-scheduled-jobs"),
                         (BACKUP, "production-r2-backups"), (RESTORE, "production-db-rehearsal"),
                         (LEDGER, "production-deletion-ledger")):
        service_check(graphql, target, name)
    require(all(variables(graphql, WEB).get(k) == v for k, v in WEB_HOLD.items()),
            "Railway production web is not held.")
    require(variables(graphql, JOBS).get("RAILWAY_PRODUCTION_JOBS_ENABLED") == "0"
            and variables(graphql, BACKUP).get("RAILWAY_PRODUCTION_BACKUP_ENABLED") == "0",
            "Railway scheduled writers must be disabled.")
    require(instance(graphql, DATABASE, "Postgres")["latestDeployment"]["status"] == "SUCCESS",
            "Railway production Postgres is not healthy.")
    for service, name in TUNNELS.items():
        require(instance(graphql, service, name)["latestDeployment"]["status"] == "SUCCESS",
                "Production tunnel connector is not healthy.")
    # Re-transfer the current effective runtime settings before any source outage.
    transfer(graphql, runtime, {"BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                "BACKUP_BUCKET": settings["bucket"], "BACKUP_AGE_RECIPIENT": settings["recipient"],
                                "BACKUP_RETENTION_DAYS": str(settings["retention_days"])})
    deploy(graphql, WEB, "web", sha)
    return runtime, settings, cfg, mailbox


def source_digest(deploy_path):
    out = command(["docker", "compose", "--project-directory", str(deploy_path), "exec", "-T", "db",
                   "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "vesting",
                   "-c", FINGERPRINT_SQL], capture=True)
    require(bool(out.strip()), "No production database fingerprint.")
    return hashlib.sha256(out).hexdigest()


def drain_source():
    command(["systemctl", "stop", *TIMERS, source.JOBS, source.BACKUP])
    source.compose("stop", "app")
    # The database is private; verify there are no other application clients or
    # prepared transactions. Do not terminate an unknown workload.
    query = ("SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname='vesting' "
             "AND backend_type='client backend' AND pid<>pg_backend_pid()) + "
             "(SELECT count(*) FROM pg_prepared_xacts WHERE database='vesting')")
    for _ in range(15):
        if source.sql(query, capture=True).strip() == b"0":
            return
        time.sleep(2)
    raise MoveError("Production source still has database clients or prepared writes.")


def resume_source(hold):
    source.compose("up", "-d", "--no-deps", "--wait", "--wait-timeout", "120", "app", timeout=150)
    source.maintenance(False)
    hold.unlink(missing_ok=True)
    command(["systemctl", "start", *TIMERS])


def worker_setup(graphql):
    upsert(graphql, RESTORE, {"RAILWAY_PRODUCTION_RESTORE_ENABLED": "0",
                             "FINAL_MOVE_DB_USER": "${{Postgres.PGUSER}}",
                             "FINAL_MOVE_DB_PASSWORD": "${{Postgres.PGPASSWORD}}",
                             "FINAL_MOVE_KEK": "${{web.KEY_ENCRYPTION_KEY}}"})
    config(graphql, RESTORE, startCommand=PREFLIGHT_COMMAND, restartPolicyType="NEVER")


def worker_cleanup(graphql, sha):
    upsert(graphql, RESTORE, {**dict.fromkeys(FIELDS, ""), "RAILWAY_PRODUCTION_RESTORE_ENABLED": "1"})
    config(graphql, RESTORE, startCommand=RESTORE_COMMAND, restartPolicyType="ON_FAILURE")
    deploy(graphql, RESTORE, "production-db-rehearsal", sha)


def verify_transfer_worker(graphql, sha):
    try:
        worker_setup(graphql)
        deploy(graphql, RESTORE, "production-db-rehearsal", sha,
               receipt=lambda d: log_matches(graphql, d, re.compile(r"Production final-copy preflight verified\.")))
    except Exception:
        worker_cleanup(graphql, sha)
        raise


def snapshot(graphql, sha, deploy_path, env, runtime, settings, cfg, mailbox):
    digest = source_digest(deploy_path)
    created = now()
    run = created.strftime(backup.STAMP_FORMAT)
    backup.run("production", deploy_path, env=env, now=created, settings_path=CONFIG_DIR / "settings.json",
               frozen_production_epoch=runtime["RECOVERY_LEDGER_EPOCH"])
    store = backup.Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    _, stream, connection = store._request("GET", f"production/{run}/manifest.json")
    try:
        manifest = stream.read(16385)
    finally:
        connection.close()
    require(len(manifest) <= 16384, "Invalid frozen production backup manifest.")
    target = destination_id(settings)
    ledger = Ledger.configured("production", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                               "BACKUP_BUCKET": settings["bucket"]})
    assert_deletions_covered(ledger, run, target, manifest, created)
    move = secrets.token_hex(16)
    database, object_key, request_key, receipt_key = coordinates(move)
    with tempfile.TemporaryDirectory(prefix="production-final-copy-", dir=STATE_DIR) as tmp:
        path = Path(tmp)
        identity, recipient = new_transport_identity(path)
        encrypted = path / "snapshot.age"
        # Unlike disaster-recovery archives this short-lived, separately scoped
        # encrypted transport contains every table, so the move loses no records.
        dump = ["docker", "compose", "--project-directory", str(deploy_path), "exec", "-T", "db",
                "pg_dump", "-U", "postgres", "-Fc", "vesting"]
        backup.encrypted_dump(dump, recipient, encrypted)
        require(0 < encrypted.stat().st_size <= MAX_DUMP_BYTES, "Final copy exceeds established size limit.")
        require(source_digest(deploy_path) == digest, "Production changed during the frozen snapshot.")
        assert_deletions_covered(ledger, run, target, manifest, created)
        doc = {"version": 1, "environment": "production", "move": move, "commit": sha,
               "source_run": run, "destination": target, "manifest_sha256": hashlib.sha256(manifest).hexdigest(),
               "database_sha256": digest, "object_sha256": backup.sha256_file(encrypted),
               "bytes": encrypted.stat().st_size, "expires": (now() + timedelta(minutes=20)).isoformat()}
        try:
            mailbox.store.put_file(object_key, encrypted, doc["object_sha256"])
            mailbox.write(request_key, doc, once=True)
            upsert(graphql, RESTORE, {"FINAL_MOVE_ID": move, "FINAL_MOVE_AGE_IDENTITY": identity.read_text()})
            config(graphql, RESTORE, startCommand=IMPORT_COMMAND)
            expected = {"version": 1, "environment": "production", "move": move, "commit": sha,
                        "database": database, "database_sha256": digest, "source_run": run}
            deploy(graphql, RESTORE, "production-db-rehearsal", sha,
                   receipt=lambda _: mailbox.read(receipt_key) == expected)
        finally:
            # Even on failure, remove encrypted transit material and its one-use key.
            try:
                upsert(graphql, RESTORE, {"FINAL_MOVE_AGE_IDENTITY": "", "FINAL_MOVE_ID": ""})
            finally:
                for key in (object_key, request_key, receipt_key):
                    mailbox.store.delete(key)
    require(source_digest(deploy_path) == digest, "Frozen production source changed.")
    assert_deletions_covered(ledger, run, target, manifest, created)
    return database, run, digest


def candidate_backup(graphql, sha, env, settings, cfg):
    pattern = re.compile(r"Railway production R2 backup anchored: ([0-9]{8}T[0-9]{6}Z)\.")
    found = []
    def receipt(deployment):
        logs = graphql("query ($id: String!) { deploymentLogs(deploymentId: $id, limit: 100) { message } }",
                       {"id": deployment}, "production backup receipt")
        for entry in logs.get("deploymentLogs") or []:
            match = pattern.fullmatch(entry.get("message", "").strip())
            if match and run_timestamp(match[1]):
                found.append(match[1])
                return True
        return False
    upsert(graphql, BACKUP, {"RAILWAY_PRODUCTION_BACKUP_ENABLED": "1"})
    try:
        deploy(graphql, BACKUP, "production-r2-backups", sha, receipt=receipt)
    finally:
        upsert(graphql, BACKUP, {"RAILWAY_PRODUCTION_BACKUP_ENABLED": "0"})
    run = found[-1]
    store = backup.Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    require(run in backup.complete_runs(store, "production", source="railway"), "Railway archive missing.")
    _, stream, connection = store._request("GET", f"production/railway/{run}/manifest.json")
    try:
        manifest = stream.read(16385)
    finally:
        connection.close()
    doc = json.loads(manifest)
    require(len(manifest) <= 16384 and doc.get("commit") == sha and doc.get("environment") == "production"
            and doc.get("source") == "railway" and doc.get("postgres_major") == 18,
            "Railway backup did not match the exact production deployment.")
    ledger = Ledger.configured("production", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                               "BACKUP_BUCKET": settings["bucket"]})
    ledger.verified_entries(run, destination_id(settings), manifest)
    return run


def prepare(graphql, sha, deploy_path, env, journal, hold):
    require(not journal.exists() and not hold.exists(), "An existing production move needs resolution.")
    runtime, settings, cfg, mailbox = preflight(graphql, sha, deploy_path, env)
    verify_transfer_worker(graphql, sha)
    atomic_json(journal, {"phase": "preparing", "commit": sha})
    try:
        hold.touch(mode=0o600, exist_ok=False)
        source.maintenance(True)
        require(source_route(held=True), "Canonical traffic did not confirm Hetzner maintenance.")
        drain_source()
        database, run, digest = snapshot(graphql, sha, deploy_path, env, runtime, settings, cfg, mailbox)
        url = DB_URL + database
        upsert(graphql, WEB, {**WEB_HOLD, "DATABASE_URL": url,
                             "RAILWAY_PRODUCTION_MOVE": database.removeprefix("epic_move_")})
        upsert(graphql, JOBS, {**WEB_HOLD, "DATABASE_URL": url, "RAILWAY_PRODUCTION_JOBS_ENABLED": "0"})
        upsert(graphql, BACKUP, {"PGDATABASE": database})
        deploy(graphql, WEB, "web", sha)
        receipt = candidate_backup(graphql, sha, env, settings, cfg)
        require(source_digest(deploy_path) == digest, "Source changed before traffic transition.")
        worker_cleanup(graphql, sha)
        atomic_json(journal, {"phase": "prepared", "commit": sha, "database": database,
                              "source_backup": run, "railway_backup": receipt})
    except Exception:
        # Neither DNS nor activation could have occurred yet. Resume source
        # first, even if cleanup needs a later retry.
        resume_source(hold)
        atomic_json(journal, {"phase": "aborted", "commit": sha})
        try:
            worker_cleanup(graphql, sha)
        except Exception:
            raise MoveError("Hetzner reopened; private transfer worker cleanup still required.") from None
        journal.unlink()
        raise MoveError("Final copy failed; Hetzner reopened with the original database.") from None


def abort(graphql, state, journal, hold):
    require(state.get("phase") in {"preparing", "prepared", "aborted"},
            "Cannot resume old production after activation may have accepted writes.")
    require(source_route(held=True) or source_route(held=False),
            "Restore the original Hetzner DNS route before aborting.")
    resume_source(hold)
    worker_cleanup(graphql, state["commit"])
    journal.unlink()


def activate(graphql, state, journal, hold):
    require(hold.exists() and state.get("phase") in {"prepared", "activating"}
            and run_timestamp(state.get("railway_backup", "")), "No verified production candidate is prepared.")
    sha, database = state["commit"], state["database"]
    require(re.fullmatch(r"epic_move_[a-f0-9]{32}", database), "Wrong final database name.")
    phases = ("held", "live") if state["phase"] == "activating" else ("held",)
    require(health(sha, database, *phases), "The canonical route does not confirm the expected Railway database.")
    # Record the irrevocable boundary *before* changing a writer switch.
    atomic_json(journal, {**state, "phase": "activating"})
    upsert(graphql, WEB, {"RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "0", "RAILWAY_PRODUCTION_WRITES_ENABLED": "1"})
    deploy(graphql, WEB, "web", sha)
    require(health(sha, database, "live"), "The activated Railway build is not healthy; source remains held.")
    # Leave both schedules off until the operator verifies Google/MCP access.
    atomic_json(journal, {**state, "phase": "verifying"})


def finish(graphql, state, journal, hold):
    require(hold.exists() and state.get("phase") in {"verifying", "finishing"}
            and health(state["commit"], state["database"], "live"),
            "Verify canonical Railway access before enabling writers.")
    sha = state["commit"]
    atomic_json(journal, {**state, "phase": "finishing"})
    command(["systemctl", "disable", *TIMERS])
    upsert(graphql, BACKUP, {"RAILWAY_PRODUCTION_BACKUP_ENABLED": "1"})
    config(graphql, BACKUP, cronSchedule="20 2 * * *")
    deploy(graphql, BACKUP, "production-r2-backups", sha)
    upsert(graphql, JOBS, {"RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "0",
                         "RAILWAY_PRODUCTION_WRITES_ENABLED": "1", "RAILWAY_PRODUCTION_JOBS_ENABLED": "1"})
    config(graphql, JOBS, cronSchedule="*/15 * * * *")
    deploy(graphql, JOBS, "production-scheduled-jobs", sha)
    atomic_json(journal, {**state, "phase": "live"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("preflight", "prepare", "abort", "activate", "finish"))
    parser.add_argument("commit")
    args = parser.parse_args()
    require(os.environ.get("EPIC_PRODUCTION_CUTOVER") == "1", "Use the protected production Deploy workflow.")
    require(bool(re.fullmatch(r"[a-f0-9]{40}", args.commit)), "Invalid reviewed commit.")
    token = os.environ.get(TOKEN_NAME, "")
    require(bool(re.fullmatch(r"[!-~]+", token)), "Missing production-only Railway project token.")
    graphql = partial(railway, token)
    deploy_path = Path.cwd()
    require(str(deploy_path).startswith("/opt/"), "Wrong production deployment path.")
    env = host_env()
    # The checked-in Workflow holds the deploy lock. Recovery holds its own lock;
    # both are necessary to prevent another operation from changing the source.
    with (STATE_DIR / "worker.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(not (STATE_DIR / "cutover").exists(), "Resolve the active recovery first.")
        journal, hold = STATE_DIR / JOURNAL, STATE_DIR / SOURCE_HOLD
        scope(graphql)
        if args.operation == "preflight":
            require(not journal.exists() and not hold.exists(), "Existing production move.")
            preflight(graphql, args.commit, deploy_path, env)
            verify_transfer_worker(graphql, args.commit)
            worker_cleanup(graphql, args.commit)
            print("Production candidate preflight passed; source still serving.")
        elif args.operation == "prepare":
            prepare(graphql, args.commit, deploy_path, env, journal, hold)
            print("Final production snapshot and Railway backup verified; ready for the approved route switch.")
        else:
            state = read_json(journal)
            require(state.get("commit") == args.commit, "The prepared cutover commit differs.")
            if args.operation == "abort":
                abort(graphql, state, journal, hold)
            elif args.operation == "activate":
                activate(graphql, state, journal, hold)
            else:
                finish(graphql, state, journal, hold)
            print("Production cutover phase completed:", args.operation)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except MoveError as exc:
        sys.exit(str(exc))
    except Exception:
        sys.exit("Production move stopped; inspect its journal and do not resume a stale source.")
