"""Copy the running production runtime settings to the held Railway services.

Never touches the source database, service state, DNS or Railway database URLs.
Run only through the main-branch, production-environment Deploy grant.
"""
import json
import os
import re
import stat
import subprocess
import sys
from functools import partial
from pathlib import Path


PROJECT = "073aed40-7c2d-4dd8-808e-54735da1ac26"
ENVIRONMENT = "3598448d-b8a5-4644-b7c5-7678393cc6c9"
WEB = "bd4992ab-8711-48ae-a1ec-2b94982b9145"
JOBS = "f09fb94e-5d28-4a5f-875f-46e598479ec0"
BACKUP = "2abb3bac-1006-4902-9299-74276cbc0854"
REPOSITORY = "rahulshahepic/epic-stocks"
DOMAIN = "epic-stocks.com"
TOKEN_NAME = "RAILWAY_PRODUCTION_TRANSFER_TOKEN"
BACKUP_ENV_FILE = Path("/etc/epic-stocks/backup.env")
RUNTIME = (
    "OIDC_PROVIDERS", "ADMIN_EMAIL", "EMAIL_PROVIDER", "RESEND_API_KEY",
    "RESEND_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD",
    "SMTP_FROM", "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY", "EPIC_MODE",
    "CHATGPT_UI_ORIGIN", "LEGACY_MASTER_KEY", "CACHE_INVALIDATE_SECRET",
    "JWT_SECRET", "KEY_ENCRYPTION_KEY", "RECOVERY_LEDGER_EPOCH", "UNSUBSCRIBE_SECRET",
)
BACKUP_CONFIGURATION = ("BACKUP_R2_ACCOUNT_ID", "BACKUP_BUCKET",
                        "BACKUP_AGE_RECIPIENT", "BACKUP_RETENTION_DAYS")
BACKUP_KEYS = ("JWT_SECRET", "KEY_ENCRYPTION_KEY", "UNSUBSCRIBE_SECRET",
               "LEGACY_MASTER_KEY", "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY",
               "RECOVERY_LEDGER_EPOCH")
HOLD = {"RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "1",
        "RAILWAY_PRODUCTION_WRITES_ENABLED": "0"}


class TransferError(Exception):
    pass


def require(condition):
    if not condition:
        raise TransferError("Production runtime handoff refused; configuration or identity check failed.")


def source_settings(deploy):
    names = ("APP_ENV", "DOMAIN", "APP_URL", *RUNTIME)
    read = ("import json, os, sys; print(json.dumps("
            "{name: os.environ[name] for name in sys.argv[1:] if name in os.environ}))")
    clean_env = {k: v for k, v in os.environ.items() if k != TOKEN_NAME}
    result = subprocess.run(
        ["docker", "compose", "exec", "-T", "app", "python", "-c", read, *names],
        cwd=deploy, env=clean_env, check=True, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, timeout=30,
    )
    env = json.loads(result.stdout)
    require(env.get("APP_ENV") == "production" and env.get("DOMAIN") == DOMAIN)
    require(env.get("APP_URL") in ("", None, "https://" + DOMAIN))
    providers = json.loads(env.get("OIDC_PROVIDERS", "[]"))
    require(isinstance(providers, list) and any(
        isinstance(p, dict) and p.get("name") == "google" and p.get("client_id")
        and p.get("client_secret") for p in providers))
    require(bool(env.get("ADMIN_EMAIL")))
    require(bool(re.fullmatch(r"[a-fA-F0-9]{64}", env.get("KEY_ENCRYPTION_KEY", ""))))
    require(len(env.get("JWT_SECRET", "")) >= 32)
    require(bool(re.fullmatch(r"[a-f0-9]{32}", env.get("RECOVERY_LEDGER_EPOCH", ""))))
    require(bool(env.get("VAPID_PRIVATE_KEY")) == bool(env.get("VAPID_PUBLIC_KEY")))
    for name in ("JWT_SECRET", "KEY_ENCRYPTION_KEY"):
        require((deploy / ".secrets" / name.lower()).read_text().strip() == env[name])
    # An empty value preserves the source app's JWT-derived signing key and
    # clears any dedicated unsubscribe key left by the Railway rehearsal.
    return {**{k: env.get(k, "") for k in RUNTIME}, "DOMAIN": DOMAIN, "APP_URL": "https://" + DOMAIN}


def backup_settings():
    from recovery_worker import storage
    from services.backup_protocol import CONFIG_DIR

    require(stat.S_IMODE(BACKUP_ENV_FILE.stat().st_mode) & 0o077 == 0)
    # install_backup.sh writes literal one-line NAME=value records, not shell code.
    allow = {*BACKUP_CONFIGURATION, "BACKUP_ACCESS_KEY_ID", "BACKUP_SECRET_ACCESS_KEY"}
    env = {}
    for line in BACKUP_ENV_FILE.read_text().splitlines():
        name, sep, value = line.partition("=")
        if sep and name in allow:
            require(name not in env)
            env[name] = value
    settings, _ = storage("production", CONFIG_DIR, env)
    return {
        "BACKUP_R2_ACCOUNT_ID": settings["account_id"],
        "BACKUP_BUCKET": settings["bucket"],
        "BACKUP_AGE_RECIPIENT": settings["recipient"],
        "BACKUP_RETENTION_DAYS": str(settings["retention_days"]),
    }


def service_check(graphql, service, name):
    result = graphql(
        "query ($id: String!, $environmentId: String!) { service(id: $id) { id name } "
        "serviceInstance(serviceId: $id, environmentId: $environmentId) { "
        "cronSchedule source { repo image } healthcheckPath preDeployCommand } }",
        {"id": service, "environmentId": ENVIRONMENT}, "production target identity",
    )
    instance = result.get("serviceInstance") or {}
    require(result.get("service") == {"id": service, "name": name}
            and instance.get("source") == {"repo": REPOSITORY, "image": None}
            and not instance.get("cronSchedule"))
    if service == WEB:
        require(instance.get("healthcheckPath") == "/api/health"
                and instance.get("preDeployCommand") == ["python -m railway_production_migrate"])
    result = graphql(
        "query ($projectId: String!, $environmentId: String!, $serviceId: String!) { "
        "serviceInstanceAutoDeployStatus(projectId: $projectId, environmentId: $environmentId, "
        "serviceId: $serviceId) { enabled } }",
        {"projectId": PROJECT, "environmentId": ENVIRONMENT, "serviceId": service},
        "production automatic deploy check",
    )
    require((result.get("serviceInstanceAutoDeployStatus") or {}).get("enabled") is False)


def upsert(graphql, service, values):
    result = graphql(
        "mutation ($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }",
        {"input": {"projectId": PROJECT, "environmentId": ENVIRONMENT,
                   "serviceId": service, "variables": values,
                   "skipDeploys": True, "replace": False}}, "production runtime configuration",
    )
    require(result.get("variableCollectionUpsert") is True)


def transfer(graphql, runtime, backup):
    scope = graphql("query { projectToken { projectId environmentId } }", {},
                    "production project-token scope")
    require(scope.get("projectToken") == {"projectId": PROJECT, "environmentId": ENVIRONMENT})
    for service, name in ((WEB, "web"), (JOBS, "production-scheduled-jobs"),
                          (BACKUP, "production-r2-backups")):
        service_check(graphql, service, name)
    # Only existing target-specific services and a fixed list of variables.
    # Never replace unrelated variables, database references or origin/ledger tokens.
    upsert(graphql, WEB, {**runtime, **HOLD, "RUN_MIGRATIONS_ON_STARTUP": "0"})
    print("Held Railway production web settings updated.")
    upsert(graphql, JOBS, {**{k: v for k, v in runtime.items() if k != "OIDC_PROVIDERS"},
                           "RAILWAY_PRODUCTION_JOBS_ENABLED": "0"})
    print("Disabled Railway production scheduler settings updated.")
    # Railway uses its own bucket-scoped credential. Preserve it and keep the
    # Hetzner credential on Hetzner.
    upsert(graphql, BACKUP, {**{k: backup[k] for k in BACKUP_CONFIGURATION}, **{k: runtime[k] for k in BACKUP_KEYS},
                             "RAILWAY_PRODUCTION_BACKUP_ENABLED": "0"})
    print("Disabled Railway production backup settings updated.")


def main():
    from railway_staging_rehearsal import railway

    token = os.environ.get(TOKEN_NAME, "")
    require(bool(re.fullmatch(r"[!-~]+", token)))
    deploy = Path.cwd()
    require(str(deploy).startswith("/opt/"))
    transfer(partial(railway, token), source_settings(deploy), backup_settings())
    print("Held Railway production runtime configuration transferred; no services deployed or activated.")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # No exception repr, HTTP body, command output, settings or token in logs.
        sys.exit("Production runtime handoff failed; no source or DNS changes were requested.")
