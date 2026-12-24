"""Move staging after a masked R2 rehearsal, using the existing deploy grant."""
import argparse
import fcntl
import json
import os
import re
import secrets
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

import backup_database as backup
import recovery_cutover as source
from railway_backup_handoff import assert_deletions_covered, new_transport_identity, railway_config, snapshot_transport
from railway_staging_rehearsal import (
    ENVIRONMENT_ID, PROJECT_ID, REPOSITORY, RehearsalError, api_request, database_name, dispatch_snapshot, railway,
    restore_stream, set_worker_variables, verify_worker,
)
from recovery_worker import STATE_DIR, atomic_json, command, storage
from recovery_ledger import Ledger
from services.backup_protocol import CONFIG_DIR, destination_id, read_json
from staging_backup_migration import KEY_FILES, backup_snapshot, source_snapshot


WEB = "636871ae-f36d-48b4-8475-fcc1f498a227"
CRON = "03f57be4-e895-4d6d-bb8e-c62863638e75"
LEDGER = "0520571c-41ed-4340-ac3c-10e9b328b111"
PREVIEW = "https://web-staging-74ab2b68.up.railway.app"
CANONICAL = "https://staging.epic-stocks.com"
JOURNAL = "railway-cutover.json"
HOLD = Path("/var/lib/epic-stocks-recovery/railway-source-hold")
CRON_COMMAND = (
    "sh -ec 'test \"$RAILWAY_STAGING_JOBS_ENABLED\" = 1 "
    f"&& test \"$RAILWAY_ENVIRONMENT_ID\" = {ENVIRONMENT_ID} "
    f"&& test \"$RAILWAY_SERVICE_ID\" = {CRON} "
    "&& test \"$APP_ENV\" = staging && exec python -m scheduled_jobs; exit 0'"
)


def health(url, sha):
    try:
        return api_request(f"{url}/api/health?railway_commit={sha}", {"Cache-Control": "no-cache"},
                           step="Railway web readiness") == {"status": "ok", "commit": sha}
    except RehearsalError:
        return False


def deploy_service(graphql, service, sha, ready, pause=time.sleep):
    instance = {"serviceId": service, "environmentId": ENVIRONMENT_ID}
    started = graphql(
        "mutation ($serviceId: String!, $environmentId: String!, $commitSha: String!) { "
        "serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }",
        {**instance, "commitSha": sha}, "Railway staging service deploy",
    )
    deployment = started.get("serviceInstanceDeployV2")
    if not isinstance(deployment, str) or not re.fullmatch(r"[0-9a-f-]{36}", deployment):
        raise RehearsalError("Railway returned no staging deployment.")
    for _ in range(60):
        result = graphql(
            "query ($serviceId: String!, $environmentId: String!) { "
            "serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { latestDeployment { id status } } }",
            instance, "staging deployment status",
        )
        latest = (result.get("serviceInstance") or {}).get("latestDeployment") or {}
        if latest.get("id") == deployment:
            status = latest.get("status")
            if status in {"SUCCESS", "COMPLETED"} and ready():
                return
            if status not in {"QUEUED", "INITIALIZING", "WAITING", "BUILDING", "DEPLOYING", "SUCCESS", "COMPLETED"}:
                break
        pause(10)
    raise RehearsalError("The Railway staging service did not pass its exact-deployment check.")


def deploy_web(graphql, sha):
    deploy_service(graphql, WEB, sha, lambda: health(PREVIEW, sha))


def configure_service(graphql, service, **settings):
    response = graphql(
        "mutation ($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) { "
        "serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }",
        {"serviceId": service, "environmentId": ENVIRONMENT_ID, "input": settings}, "staging service settings",
    )
    if response.get("serviceInstanceUpdate") is not True:
        raise RehearsalError("Railway did not confirm staging service settings.")


def require_service(graphql, service, name, *, idle_cron=False):
    result = graphql(
        "query ($id: String!, $environmentId: String!) { service(id: $id) { id name } "
        "serviceInstance(serviceId: $id, environmentId: $environmentId) { cronSchedule source { repo image } } }",
        {"id": service, "environmentId": ENVIRONMENT_ID}, "Railway staging service check",
    )
    if (result.get("service") != {"id": service, "name": name} or result.get("serviceInstance") is None
            or (idle_cron and result["serviceInstance"].get("cronSchedule"))):
        raise RehearsalError("A dedicated Railway staging service is missing or already active.")
    return result["serviceInstance"]


def connect_service(graphql, service, instance):
    source_config = instance.get("source") or {}
    if source_config.get("repo") != REPOSITORY:
        if any(source_config.values()):
            raise RehearsalError("The dedicated staging service already has an unexpected source.")
        result = graphql(
            "mutation ($id: String!, $input: ServiceConnectInput!) { serviceConnect(id: $id, input: $input) { id } }",
            {"id": service, "input": {"repo": REPOSITORY, "branch": "staging"}}, "connect staging service source",
        )
        if result.get("serviceConnect") != {"id": service}:
            raise RehearsalError("Railway refused the dedicated staging service source.")
    result = graphql(
        "mutation ($input: ServiceInstanceAutoDeployUpdateInput!) { serviceInstanceAutoDeployUpdate(input: $input) { enabled } }",
        {"input": {"projectId": PROJECT_ID, "environmentId": ENVIRONMENT_ID, "serviceId": service, "enabled": False}},
        "pin staging service deployments",
    )
    if result.get("serviceInstanceAutoDeployUpdate") != {"enabled": False}:
        raise RehearsalError("Could not pin staging service deployments to reviewed commits.")


def prepare_auxiliaries(graphql, sha, settings, environ):
    ledger_service = require_service(graphql, LEDGER, "staging-deletion-ledger")
    cron_service = require_service(graphql, CRON, "staging-scheduled-jobs", idle_cron=True)
    ledger_names = ("EPOCH", "ACCOUNT_ID", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY")
    ledger = {f"RECOVERY_LEDGER_{name}": environ.get(f"RECOVERY_LEDGER_{name}", "") for name in ledger_names}
    backup_account = {name: environ.get(name, "") for name in ("BACKUP_R2_ACCOUNT_ID", "BACKUP_BUCKET")}
    Ledger.configured("staging", environ)
    ledger_token = secrets.token_urlsafe(32)
    configure_service(graphql, LEDGER, dockerfilePath="ops/railway-staging-deletion-ledger.Dockerfile",
                      healthcheckPath="/health")
    set_worker_variables(graphql, LEDGER, {**ledger, **backup_account, "APP_ENV": "staging",
                                         "RAILWAY_STAGING_LEDGER_TOKEN": ledger_token})
    connect_service(graphql, LEDGER, ledger_service)
    deploy_service(graphql, LEDGER, sha, lambda: True)
    configure_service(graphql, CRON, dockerfilePath="Dockerfile", startCommand=CRON_COMMAND, restartPolicyType="NEVER")
    set_worker_variables(graphql, CRON, {**{k: v for k, v in settings.items() if k not in {
        "OIDC_PROVIDERS", "STAGING_RAILWAY_PAUSED",
    }}, "APP_ENV": "staging", "RAILWAY_STAGING_JOBS_ENABLED": "0"})
    connect_service(graphql, CRON, cron_service)
    return {"RECOVERY_LEDGER_EPOCH": ledger["RECOVERY_LEDGER_EPOCH"], "RAILWAY_STAGING_LEDGER_TOKEN": ledger_token}


def final_copy(graphql, worker, sha, deploy, env, state_dir, source_epoch):
    settings, cfg = storage("staging", CONFIG_DIR, env)
    before = source_snapshot(deploy)
    if not before or not before["keys"] or any(before["excluded_rows"].values()):
        raise RehearsalError("The staging source cannot be copied without excluding data.")
    date = datetime.now(timezone.utc)
    backup.run("staging", deploy, env=env, now=date, settings_path=CONFIG_DIR / "settings.json",
               frozen_staging_epoch=source_epoch)
    stamp = date.strftime(backup.STAMP_FORMAT)
    ledger = Ledger.configured("staging", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                           "BACKUP_BUCKET": settings["bucket"]})
    store = backup.Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    _, reply, connection = store._request("GET", f"staging/{stamp}/manifest.json")
    try:
        manifest = reply.read(16385)
    finally:
        connection.close()
    document = json.loads(manifest)
    if len(manifest) > 16384 or backup_snapshot(document) != {name: before[name] for name in (
        "database_sha256", "excluded_rows", "oauth_rows",
    )}:
        raise RehearsalError("The frozen staging backup does not match the final source.")
    destination = destination_id(settings)
    assert_deletions_covered(ledger, stamp, destination, manifest, date)
    run = str(secrets.randbits(64))
    attempt = "2"
    database = database_name(run, attempt)
    with tempfile.TemporaryDirectory(dir=state_dir, prefix="railway-final-") as temp:
        scratch = Path(temp)
        identity, recipient = new_transport_identity(scratch)
        snapshot = scratch / "snapshot.age"
        restore_stream(backup.dump_command(deploy), ["age", "-r", recipient, "-o", str(snapshot)])
        if not 0 < snapshot.stat().st_size <= 2 * 1024**3 or source_snapshot(deploy) != before:
            raise RehearsalError("The frozen staging source changed or the final copy exceeded its limit.")
        dispatch_snapshot(graphql, worker, sha, run, attempt, identity, snapshot,
                          manifest=manifest.decode(), **snapshot_transport(cfg, database))
    assert_deletions_covered(ledger, stamp, destination, manifest, date)
    return database, before


def web_settings(deploy, database):
    source_env = dict(line.split("=", 1) for line in (deploy / ".env").read_text().splitlines() if "=" in line)
    providers = json.loads(source_env.get("OIDC_PROVIDERS", "[]"))
    if (source_env.get("APP_ENV") != "staging" or source_env.get("DOMAIN") != "staging.epic-stocks.com"
            or not source_env.get("ADMIN_EMAIL") or not source_env.get("UNSUBSCRIBE_SECRET")
            or not isinstance(providers, list)
            or not any(isinstance(p, dict) and p.get("name") == "google" and p.get("client_secret") for p in providers)):
        raise RehearsalError("The source is missing staging sign-in or unsubscribe configuration.")
    settings = {name: source_env[name] for name in ("OIDC_PROVIDERS", "ADMIN_EMAIL", "UNSUBSCRIBE_SECRET")}
    for name in KEY_FILES:
        settings[name.upper()] = (deploy / ".secrets" / name).read_text().strip()
    for name in ("EMAIL_PROVIDER", "RESEND_API_KEY", "RESEND_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_USER",
                 "SMTP_PASSWORD", "SMTP_FROM", "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY", "EPIC_MODE", "CHATGPT_UI_ORIGIN"):
        if name in source_env:
            settings[name] = source_env[name]
    return {**settings, "DATABASE_URL": "postgresql://${{Postgres.PGUSER}}:${{Postgres.PGPASSWORD}}"
            f"@postgres.railway.internal:5432/{database}", "APP_URL": CANONICAL, "DOMAIN": "staging.epic-stocks.com",
            "RUN_MIGRATIONS_ON_STARTUP": "0", "STAGING_RAILWAY_PAUSED": "1"}


def reopen_source(hold):
    source.compose("up", "-d", "--no-deps", "--wait", "--wait-timeout", "120", "app", timeout=150)
    source.maintenance(False)
    command(["systemctl", "enable", "--now", source.TIMER, *source.BACKUP_TRIGGERS])
    hold.unlink(missing_ok=True)


def cutover(app_sha, operation, environ=os.environ, state_dir=STATE_DIR, hold=HOLD):
    if operation not in {"prepare", "activate", "abort"}:
        raise RehearsalError("Invalid staging move phase.")
    worker, token, deploy = railway_config(environ)
    if operation == "prepare" and (not re.fullmatch(r"[0-9a-f]{40}", app_sha) or backup._commit(deploy) != app_sha):
        raise RehearsalError("Deploy the exact trusted staging head before moving the database.")
    os.chdir(deploy)
    path = state_dir / JOURNAL
    if operation != "prepare":
        state = read_json(path)
        phases = {"prepared", "activating"} if operation == "activate" else {"preparing", "prepared"}
        if state.get("phase") not in phases or not re.fullmatch(r"[0-9a-f]{40}", state.get("commit", "")):
            raise RehearsalError("No prepared staging move matches this action.")
        # Prepare is pinned to trusted staging. Resume is pinned to that journal,
        # even when a newer staging merge arrives while the source is held.
        app_sha = state["commit"]
        if operation == "abort":
            if health(CANONICAL, app_sha):
                raise RehearsalError("Return the staging hostname to Hetzner before aborting the prepared move.")
            reopen_source(hold)
            path.unlink()
            return "The staging source is serving again."
        if not hold.exists():
            raise RehearsalError("The staging source hold is missing. Abort before restarting the move.")

    def graphql(query, variables, step):
        return railway(token, query, variables, step)

    verify_worker(graphql, worker)
    require_service(graphql, WEB, "web")
    if operation == "prepare":
        if hold.exists() or path.exists() or health(CANONICAL, app_sha):
            raise RehearsalError("A staging move is already active or the hostname already serves Railway.")
        require_service(graphql, CRON, "staging-scheduled-jobs", idle_cron=True)
        require_service(graphql, LEDGER, "staging-deletion-ledger")
        rehearsal = read_json(state_dir / "railway-verified.json")
        if (rehearsal.get("version") != 1 or rehearsal.get("environment") != "staging"
                or rehearsal.get("commit") != app_sha or not re.fullmatch(r"[a-f0-9]{32}", rehearsal.get("job_id", ""))):
            raise RehearsalError("The exact staging build requires a verified masked backup rehearsal.")
        epoch = source.compose("exec", "-T", "app", "printenv", "RECOVERY_LEDGER_EPOCH", capture=True).decode().strip()
        if not re.fullmatch(r"[0-9a-f]{32}", epoch) or epoch != environ.get("RECOVERY_LEDGER_EPOCH"):
            raise RehearsalError("The staging source does not confirm its independent recovery records.")
        source.require_open_site()
        atomic_json(path, {"phase": "preparing", "commit": app_sha})
        try:
            hold.touch(mode=0o600, exist_ok=False)
            source.maintenance(True)
            command(["systemctl", "stop", source.TIMER, source.JOBS, *source.BACKUP_TRIGGERS, source.BACKUP])
            source.compose("stop", "app")
            database, before = final_copy(graphql, worker, app_sha, deploy, environ, state_dir, epoch)
            settings = web_settings(deploy, database)
            settings.update(prepare_auxiliaries(graphql, app_sha, settings, environ))
            set_worker_variables(graphql, WEB, settings)
            deploy_web(graphql, app_sha)
            if source_snapshot(deploy) != before:
                raise RehearsalError("The source changed while Railway was preparing staging.")
            atomic_json(path, {"phase": "prepared", "commit": app_sha, "database": database})
        except Exception:
            reopen_source(hold)
            path.unlink()
            raise
        return "Final staging snapshot verified. Railway is ready for the hostname switch."

    require_service(graphql, CRON, "staging-scheduled-jobs")
    if not health(CANONICAL, app_sha):
        raise RehearsalError("The canonical staging hostname has not reached the verified Railway build.")
    # Once activation begins, never reopen the old database from an error or
    # retry. An existing connection may already have written to Railway.
    atomic_json(path, {**state, "phase": "activating"})
    set_worker_variables(graphql, WEB, {"STAGING_RAILWAY_PAUSED": "0", "RUN_MIGRATIONS_ON_STARTUP": "1"})
    deploy_web(graphql, app_sha)
    set_worker_variables(graphql, CRON, {"RAILWAY_STAGING_JOBS_ENABLED": "1"})
    deploy_service(graphql, CRON, app_sha, lambda: True)
    configure_service(graphql, CRON, cronSchedule="*/15 * * * *")
    command(["systemctl", "disable", source.TIMER, *source.BACKUP_TRIGGERS])
    atomic_json(path, {**state, "phase": "live"})
    return "Railway staging is active. The Hetzner source is held for recovery."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("prepare", "activate", "abort"))
    parser.add_argument("commit")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        with (STATE_DIR / "worker.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            message = cutover(args.commit, args.operation)
    except RehearsalError as error:
        raise SystemExit(str(error)) from None
    except Exception:
        raise SystemExit("The staging database move stopped. Inspect its recorded phase before retrying.") from None
    print(message)


if __name__ == "__main__":
    main()
