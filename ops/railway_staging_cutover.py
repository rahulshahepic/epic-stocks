"""Move staging after a masked R2 rehearsal, using the existing deploy grant."""
import argparse
import fcntl
import json
import os
import re
import secrets
import tempfile
import time
from datetime import datetime, timedelta, timezone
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
from services.backup_protocol import CONFIG_DIR, destination_id, read_json, run_timestamp
from services.recovery_protocol import Refusal
from staging_backup_migration import KEY_FILES, backup_snapshot, source_snapshot


WEB = "636871ae-f36d-48b4-8475-fcc1f498a227"
CRON = "03f57be4-e895-4d6d-bb8e-c62863638e75"
LEDGER = "0520571c-41ed-4340-ac3c-10e9b328b111"
BACKUP = "856b8676-f81a-4ea6-b665-2e2bb48ab4e4"
BACKUP_SCHEDULE = "20 2 * * *"
PREVIEW = "https://web-staging-74ab2b68.up.railway.app"
CANONICAL = "https://staging.epic-stocks.com"
JOURNAL = "railway-cutover.json"
HOLD = Path("/var/lib/epic-stocks-recovery/railway-source-hold")
# The masked rehearsal runs independently of the cutover coordinator.
REHEARSAL_REUSE_PATHS = frozenset({
    b"ops/railway_staging_cutover.py",
    b"ops/test_recovery_railway_cutover.py",
    b"docs/railway-staging-database-rehearsal.md",
})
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
            if status in {"SUCCESS", "COMPLETED"} and ready(deployment):
                return deployment
            if status not in {"QUEUED", "INITIALIZING", "WAITING", "BUILDING", "DEPLOYING", "SUCCESS", "COMPLETED"}:
                break
        pause(10)
    raise RehearsalError("The Railway staging service did not pass its exact-deployment check.")


def deploy_web(graphql, sha):
    deploy_service(graphql, WEB, sha, lambda _deployment: health(PREVIEW, sha))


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
        "serviceInstance(serviceId: $id, environmentId: $environmentId) { cronSchedule source { repo image } "
        "latestDeployment { id status deploymentStopped } } }",
        {"id": service, "environmentId": ENVIRONMENT_ID}, "Railway staging service check",
    )
    if (result.get("service") != {"id": service, "name": name} or result.get("serviceInstance") is None
            or (idle_cron and result["serviceInstance"].get("cronSchedule"))):
        raise RehearsalError("A dedicated Railway staging service is missing or already active.")
    return result["serviceInstance"]


def validate_source(instance):
    source_config = instance.get("source") or {}
    connected = source_config.get("repo") == REPOSITORY and not source_config.get("image")
    if not connected and any(source_config.values()):
        raise RehearsalError("The dedicated staging service already has an unexpected source.")
    return connected


def connect_service(graphql, service, instance):
    if not validate_source(instance):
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


def prepare_auxiliaries(graphql, sha, settings, environ, database):
    current_backup, credentials = storage("staging", CONFIG_DIR, environ)
    ledger_service = require_service(graphql, LEDGER, "staging-deletion-ledger")
    cron_service = require_service(graphql, CRON, "staging-scheduled-jobs", idle_cron=True)
    backup_service = require_service(graphql, BACKUP, "staging-r2-backups", idle_cron=True)
    for instance in (ledger_service, cron_service, backup_service):
        validate_source(instance)
    ledger_names = ("EPOCH", "ACCOUNT_ID", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY")
    ledger = {f"RECOVERY_LEDGER_{name}": environ.get(f"RECOVERY_LEDGER_{name}", "") for name in ledger_names}
    backup_account = {"BACKUP_R2_ACCOUNT_ID": current_backup["account_id"], "BACKUP_BUCKET": current_backup["bucket"]}
    Ledger.configured("staging", {**environ, **backup_account, "BACKUP_ACCESS_KEY_ID": credentials["access_key"]})
    ledger_token = secrets.token_urlsafe(32)
    backup_token = secrets.token_urlsafe(32)
    configure_service(graphql, LEDGER, dockerfilePath="ops/railway-staging-deletion-ledger.Dockerfile",
                      healthcheckPath="/health")
    set_worker_variables(graphql, LEDGER, {
        **ledger, **backup_account, "APP_ENV": "staging", "PORT": "8080", "RAILWAY_STAGING_LEDGER_TOKEN": ledger_token,
        "RAILWAY_STAGING_BACKUP_TOKEN": backup_token, "BACKUP_DESTINATION_ID": destination_id(current_backup),
    })
    connect_service(graphql, LEDGER, ledger_service)
    deploy_service(graphql, LEDGER, sha, lambda _deployment: True)
    configure_service(graphql, CRON, dockerfilePath="Dockerfile", startCommand=CRON_COMMAND, restartPolicyType="NEVER")
    set_worker_variables(graphql, CRON, {**{k: v for k, v in settings.items() if k not in {
        "OIDC_PROVIDERS", "STAGING_RAILWAY_PAUSED",
    }}, "APP_ENV": "staging", "RAILWAY_STAGING_JOBS_ENABLED": "0"})
    connect_service(graphql, CRON, cron_service)
    configure_service(graphql, BACKUP, dockerfilePath="ops/railway-staging-r2-backup.Dockerfile", restartPolicyType="NEVER")
    set_worker_variables(graphql, BACKUP, {
        **backup_account, "APP_ENV": "staging", "PGHOST": "postgres.railway.internal", "PGPORT": "5432",
        "PGDATABASE": database, "PGUSER": "${{Postgres.PGUSER}}", "PGPASSWORD": "${{Postgres.PGPASSWORD}}",
        "JWT_SECRET": settings["JWT_SECRET"], "KEY_ENCRYPTION_KEY": settings["KEY_ENCRYPTION_KEY"],
        **{name: settings[name] for name in ("UNSUBSCRIBE_SECRET", "LEGACY_MASTER_KEY") if name in settings},
        "BACKUP_ACCESS_KEY_ID": credentials["access_key"], "BACKUP_SECRET_ACCESS_KEY": credentials["secret_key"],
        "BACKUP_AGE_RECIPIENT": current_backup["recipient"], "BACKUP_RETENTION_DAYS": str(current_backup["retention_days"]),
        "RAILWAY_STAGING_BACKUP_TOKEN": backup_token, "RAILWAY_STAGING_BACKUP_ENABLED": "0",
    })
    connect_service(graphql, BACKUP, backup_service)
    return {"RECOVERY_LEDGER_EPOCH": ledger["RECOVERY_LEDGER_EPOCH"], "RAILWAY_STAGING_LEDGER_TOKEN": ledger_token}


def staging_backup_receipt(graphql, deployment):
    result = graphql("query ($id: String!) { deploymentLogs(deploymentId: $id, limit: 100) { message } }",
                     {"id": deployment}, "staging R2 backup receipt")
    for log in result.get("deploymentLogs") or []:
        match = re.fullmatch(r"Railway staging R2 backup anchored: ([0-9]{8}T[0-9]{6}Z)\.", log.get("message", "").strip())
        if match and run_timestamp(match[1]):
            return match[1]
    return None


def verify_railway_backup(graphql, sha):
    receipt = None

    def ready(deployment):
        nonlocal receipt
        receipt = staging_backup_receipt(graphql, deployment)
        return receipt is not None

    set_worker_variables(graphql, BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "1"})
    deploy_service(graphql, BACKUP, sha, ready)
    if not receipt:
        raise RehearsalError("The Railway R2 backup finished without a verified anchor receipt.")
    set_worker_variables(graphql, BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "0"})
    return receipt


def verify_railway_archive(run, sha, env):
    settings, cfg = storage("staging", CONFIG_DIR, env)
    store = backup.Store(cfg["endpoint"], cfg["bucket"], cfg["access_key"], cfg["secret_key"])
    prefix = backup.archive_directory("staging", "railway")
    try:
        if run not in backup.complete_runs(store, "staging", source="railway"):
            raise ValueError("incomplete archive")
        _, reply, connection = store._request("GET", f"{prefix}/{run}/manifest.json")
        try:
            manifest = reply.read(16385)
        finally:
            connection.close()
        if len(manifest) > 16384:
            raise ValueError("oversize manifest")
        document = json.loads(manifest)
        expected = {"format": 1, "environment": "staging", "source": "railway", "postgres_major": 18, "commit": sha}
        if (not isinstance(document, dict) or any(document.get(key) != value for key, value in expected.items())
                or not isinstance(document["secret_files"], list)
                or not all(re.fullmatch(r"[0-9a-f]{64}", document[field]) for field in (
                    "database_encrypted_sha256", "secrets_encrypted_sha256",
                ))
                or not set(KEY_FILES).issubset(document["secret_files"])):
            raise ValueError("wrong archive manifest")
        created = datetime.fromisoformat(document["created_at_utc"])
        if created.utcoffset() != timedelta(0) or created.strftime(backup.STAMP_FORMAT) != run:
            raise ValueError("wrong archive date")
        ledger = Ledger.configured("staging", {**env, "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
                                               "BACKUP_BUCKET": settings["bucket"]})
        ledger.verified_entries(run, destination_id(settings), manifest)
    except (backup.BackupError, OSError, ValueError, KeyError, TypeError, RecursionError):
        raise RehearsalError("The exact Railway backup and its independent anchor could not be verified in R2.") from None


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
    try:
        assert_deletions_covered(ledger, stamp, destination, manifest, date)
    except Refusal:
        raise RehearsalError("The final backup could not verify its independent deletion records before transfer.") from None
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
    try:
        assert_deletions_covered(ledger, stamp, destination, manifest, date)
    except Refusal:
        raise RehearsalError("The final backup could not recheck its independent deletion records after transfer.") from None
    return database, before


def web_settings(deploy):
    # Compose resolves quoting and multiline values before giving them to the app.
    # Read a fixed list of settings from the running staging app, before stopping it.
    names = ("APP_ENV", "DOMAIN", "OIDC_PROVIDERS", "ADMIN_EMAIL", "UNSUBSCRIBE_SECRET",
             "EMAIL_PROVIDER", "RESEND_API_KEY", "RESEND_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_USER",
             "SMTP_PASSWORD", "SMTP_FROM", "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY", "EPIC_MODE",
             "CHATGPT_UI_ORIGIN", "LEGACY_MASTER_KEY")
    read_env = ("import json, os, sys; "
                "print(json.dumps({name: os.environ[name] for name in sys.argv[1:] if name in os.environ}))")
    source_env = json.loads(source.compose("exec", "-T", "app", "python", "-c", read_env, *names, capture=True))
    try:
        providers = json.loads(source_env.get("OIDC_PROVIDERS", "[]"))
    except ValueError:
        raise RehearsalError("The running staging app has invalid Google sign-in configuration.") from None
    # Older Compose definitions do not pass the generated unsubscribe key into
    # the container. Keep carrying the original deployment value in that case.
    unsubscribe = source_env.get("UNSUBSCRIBE_SECRET")
    if not unsubscribe:
        unsubscribe = next((line.removeprefix("UNSUBSCRIBE_SECRET=") for line in (deploy / ".env").read_text().splitlines()
                            if line.startswith("UNSUBSCRIBE_SECRET=")), "")
    if (source_env.get("APP_ENV") != "staging" or source_env.get("DOMAIN") != "staging.epic-stocks.com"
            or not source_env.get("ADMIN_EMAIL") or not unsubscribe
            or not isinstance(providers, list)
            or not any(isinstance(p, dict) and p.get("name") == "google" and p.get("client_secret") for p in providers)):
        raise RehearsalError("The source is missing staging sign-in or unsubscribe configuration.")
    settings = {name: source_env[name] for name in names if name in source_env and name not in {"APP_ENV", "DOMAIN"}}
    return {**settings, "UNSUBSCRIBE_SECRET": unsubscribe, "APP_URL": CANONICAL, "DOMAIN": "staging.epic-stocks.com",
            "RUN_MIGRATIONS_ON_STARTUP": "0", "STAGING_RAILWAY_PAUSED": "1"}


def reopen_source(hold, *, resume_backups=True):
    source.compose("up", "-d", "--no-deps", "--wait", "--wait-timeout", "120", "app", timeout=150)
    source.maintenance(False)
    timers = (source.TIMER, *source.BACKUP_TRIGGERS) if resume_backups else (source.TIMER,)
    command(["systemctl", "enable", "--now", *timers])
    hold.unlink(missing_ok=True)


def stop_prepared_backup(graphql, pause=time.sleep):
    service = require_service(graphql, BACKUP, "staging-r2-backups")
    validate_source(service)
    configure_service(graphql, BACKUP, cronSchedule=None)
    set_worker_variables(graphql, BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "0"})
    stopped = {"REMOVED", "FAILED", "CRASHED", "SKIPPED", "COMPLETED"}
    cancelled = set()
    for _ in range(12):
        instance = require_service(graphql, BACKUP, "staging-r2-backups", idle_cron=True)
        active = instance.get("latestDeployment")
        if active is None or active.get("status") in stopped:
            return
        deployment, status = active.get("id"), active.get("status")
        if not isinstance(deployment, str) or not re.fullmatch(r"[0-9a-f-]{36}", deployment):
            break
        if status == "SUCCESS" and (active.get("deploymentStopped") is True or staging_backup_receipt(graphql, deployment)):
            # Railway can retain SUCCESS after all instances stop. A worker
            # receipt also confirms that no more R2 actions remain.
            return
        if deployment not in cancelled and status != "REMOVING":
            mutation = "deploymentCancel" if status in {"QUEUED", "INITIALIZING", "WAITING", "BUILDING", "NEEDS_APPROVAL"} else "deploymentStop"
            response = graphql(f"mutation ($id: String!) {{ {mutation}(id: $id) }}", {"id": deployment},
                               "stop preactivation staging backup")
            if response.get(mutation) is not True:
                break
            cancelled.add(deployment)
        pause(5)
    raise RehearsalError("The preactivation Railway backup could not be stopped.")


def abort_move(graphql, path, hold):
    if read_json(path).get("backup_armed"):
        try:
            stop_prepared_backup(graphql)
        except RehearsalError:
            # Restore app availability while preserving single-writer backup
            # ownership. The journal makes this cleanup retryable through Deploy.
            reopen_source(hold, resume_backups=False)
            raise RehearsalError("Hetzner is serving. Retry abort to disable Railway backups and restore Hetzner backup timers.") from None
    reopen_source(hold)
    command(["systemctl", "start", "--no-block", source.BACKUP])
    path.unlink()


def verified_rehearsal(path, app_sha):
    required = "Staging requires a verified masked backup rehearsal for this build."
    try:
        rehearsal = read_json(path)
    except (OSError, ValueError):
        raise RehearsalError(required) from None
    job_id = rehearsal.get("job_id")
    if (rehearsal.get("version") != 1 or rehearsal.get("environment") != "staging"
            or not isinstance(job_id, str) or not re.fullmatch(r"[a-f0-9]{32}", job_id)):
        raise RehearsalError(required)
    verified_sha = rehearsal.get("commit")
    if not isinstance(verified_sha, str) or not re.fullmatch(r"[a-f0-9]{40}", verified_sha):
        raise RehearsalError(required)
    if verified_sha == app_sha:
        return verified_sha

    try:
        command(["git", "merge-base", "--is-ancestor", verified_sha, app_sha])
        changed = command(["git", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                           "--name-only", "-z", verified_sha, app_sha, "--"], capture=True)
    except Refusal:
        raise RehearsalError(required) from None
    if set(changed.split(b"\0")) - {b""} - REHEARSAL_REUSE_PATHS:
        raise RehearsalError(required)
    return verified_sha


def cutover(app_sha, operation, environ=os.environ, state_dir=STATE_DIR, hold=HOLD):
    if operation not in {"prepare", "activate", "repair", "abort"}:
        raise RehearsalError("Invalid staging move phase.")
    worker, token, deploy = railway_config(environ)
    if operation == "prepare" and (not re.fullmatch(r"[0-9a-f]{40}", app_sha) or backup._commit(deploy) != app_sha):
        raise RehearsalError("Deploy the exact trusted staging head before moving the database.")
    os.chdir(deploy)
    path = state_dir / JOURNAL

    def graphql(query, variables, step):
        return railway(token, query, variables, step)

    if operation != "prepare":
        state = read_json(path)
        phases = {"abort": {"preparing", "prepared"}, "activate": {"prepared", "activating"}, "repair": {"activating"}}[operation]
        if state.get("phase") not in phases or not re.fullmatch(r"[0-9a-f]{40}", state.get("commit", "")):
            raise RehearsalError("No prepared staging move matches this action.")
        if operation == "abort":
            if health(CANONICAL, state["commit"]):
                raise RehearsalError("Return the staging hostname to Hetzner before aborting the prepared move.")
            abort_move(graphql, path, hold)
            return "The staging source is serving again."
        if not hold.exists():
            raise RehearsalError("The staging source hold is missing. Abort before restarting the move.")
        if not run_timestamp(state.get("railway_backup_run", "")):
            raise RehearsalError("The prepared Railway source has no verified off-site backup.")
        if operation == "activate":
            # Ordinary resume uses the journal's verified commit even when
            # a newer staging merge arrives while the source is held.
            app_sha = state["commit"]
        elif not re.fullmatch(r"[0-9a-f]{40}", app_sha):
            raise RehearsalError("Repair requires the trusted staging commit checked by the workflow.")

    verify_worker(graphql, worker)
    require_service(graphql, WEB, "web")
    if operation == "prepare":
        if hold.exists() or path.exists() or health(CANONICAL, app_sha):
            raise RehearsalError("A staging move is already active or the hostname already serves Railway.")
        require_service(graphql, CRON, "staging-scheduled-jobs", idle_cron=True)
        require_service(graphql, LEDGER, "staging-deletion-ledger")
        require_service(graphql, BACKUP, "staging-r2-backups", idle_cron=True)
        rehearsal_sha = verified_rehearsal(state_dir / "railway-verified.json", app_sha)
        if rehearsal_sha != app_sha:
            print(f"Reusing staging backup rehearsal from {rehearsal_sha}.", flush=True)
        epoch = source.compose("exec", "-T", "app", "printenv", "RECOVERY_LEDGER_EPOCH", capture=True).decode().strip()
        if not re.fullmatch(r"[0-9a-f]{32}", epoch) or epoch != environ.get("RECOVERY_LEDGER_EPOCH"):
            raise RehearsalError("The staging source does not confirm its independent recovery records.")
        source.require_open_site()
        try:
            settings = web_settings(deploy)
        except RehearsalError:
            raise
        except (OSError, ValueError, Refusal):
            raise RehearsalError("Could not read the running staging app's configuration.") from None
        atomic_json(path, {"phase": "preparing", "commit": app_sha})
        step = "pause writes and scheduled jobs on Hetzner"
        try:
            hold.touch(mode=0o600, exist_ok=False)
            source.maintenance(True)
            command(["systemctl", "stop", source.TIMER, source.JOBS, *source.BACKUP_TRIGGERS, source.BACKUP])
            source.compose("stop", "app")
            step = "copy the frozen database and verify its deletion records"
            database, before = final_copy(graphql, worker, app_sha, deploy, environ, state_dir, epoch)
            step = "read the frozen source's application keys"
            settings.update({name.upper(): (deploy / ".secrets" / name).read_text().strip() for name in KEY_FILES})
            settings["DATABASE_URL"] = ("postgresql://${{Postgres.PGUSER}}:${{Postgres.PGPASSWORD}}"
                                        f"@postgres.railway.internal:5432/{database}")
            step = "configure the private Railway ledger, scheduler and backup services"
            settings.update(prepare_auxiliaries(graphql, app_sha, settings, environ, database))
            step = "deploy the paused Railway app"
            set_worker_variables(graphql, WEB, settings)
            deploy_web(graphql, app_sha)
            atomic_json(path, {"phase": "preparing", "commit": app_sha, "backup_armed": True})
            step = "verify the Railway off-site backup and its independent record"
            receipt = verify_railway_backup(graphql, app_sha)
            verify_railway_archive(receipt, app_sha, environ)
            step = "recheck the frozen source before switching the hostname"
            if source_snapshot(deploy) != before:
                raise RehearsalError("The source changed while Railway was preparing staging.")
            atomic_json(path, {"phase": "prepared", "commit": app_sha, "database": database,
                               "backup_armed": True, "railway_backup_run": receipt})
        except RehearsalError:
            abort_move(graphql, path, hold)
            raise
        except Exception:
            abort_move(graphql, path, hold)
            raise RehearsalError(f"Could not {step}. Hetzner resumed serving staging.") from None
        return "Final staging snapshot and Railway off-site backup verified. Railway is ready for the hostname switch."

    for service, name in ((CRON, "staging-scheduled-jobs"), (BACKUP, "staging-r2-backups"), (LEDGER, "staging-deletion-ledger")):
        if not validate_source(require_service(graphql, service, name)):
            raise RehearsalError("The expected staging service is not connected to the staging repository.")
    if operation == "activate" and not health(CANONICAL, app_sha):
        raise RehearsalError("The canonical staging hostname has not reached the verified Railway build.")
    # Once activation begins, never reopen the old database from an error or
    # retry. An existing connection may already have written to Railway.
    atomic_json(path, {**state, "phase": "activating", "commit": app_sha})
    if operation == "repair":
        deploy_service(graphql, LEDGER, app_sha, lambda _deployment: True)
    set_worker_variables(graphql, WEB, {"STAGING_RAILWAY_PAUSED": "0", "RUN_MIGRATIONS_ON_STARTUP": "1"})
    deploy_web(graphql, app_sha)
    if not health(CANONICAL, app_sha):
        raise RehearsalError("The canonical staging hostname did not confirm the activated Railway build.")
    configure_service(graphql, BACKUP, cronSchedule=BACKUP_SCHEDULE)
    set_worker_variables(graphql, BACKUP, {"RAILWAY_STAGING_BACKUP_ENABLED": "1"})
    deploy_service(graphql, BACKUP, app_sha, lambda _deployment: True)
    configure_service(graphql, CRON, cronSchedule="*/15 * * * *")
    set_worker_variables(graphql, CRON, {"RAILWAY_STAGING_JOBS_ENABLED": "1"})
    deploy_service(graphql, CRON, app_sha, lambda _deployment: True)
    command(["systemctl", "disable", source.TIMER, *source.BACKUP_TRIGGERS])
    atomic_json(path, {**state, "phase": "live", "commit": app_sha})
    return "Railway staging is active. The Hetzner source is held for recovery."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("prepare", "activate", "repair", "abort"))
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
