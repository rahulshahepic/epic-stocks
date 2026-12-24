"""Copy a consistent Hetzner staging snapshot to an unused Railway database."""

import os
import re
import shlex
import subprocess
from pathlib import Path


PROJECT_ID = "75826cc1-c4ec-48d6-823a-328195cdd422"
ENVIRONMENT_ID = "63ab966c-ebbd-4d19-b695-c76642c7059b"
DATABASE_SERVICE_ID = "27bd94b6-30f5-4bdd-8de5-afd32724cc6e"
FINGERPRINT_SQL = """
SET TIME ZONE 'UTC';
SET DateStyle = 'ISO, YMD';
SET bytea_output = 'hex';
WITH table_contents AS (
    SELECT schemaname, tablename, query_to_xml(format(
        'SELECT encode(sha256(convert_to(coalesce(string_agg(h, '''' ORDER BY h COLLATE "C"), ''''), ''UTF8'')), ''hex'') AS digest '
        'FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text, ''UTF8'')), ''hex'') AS h FROM %I.%I AS t) AS row_digests',
        schemaname, tablename), false, false, '') AS contents
    FROM pg_tables WHERE schemaname NOT IN ('information_schema', 'pg_catalog')
        AND schemaname !~ '^pg_'
), fingerprints AS (
    SELECT 'table' AS kind, schemaname, tablename AS object_name,
        json_build_array(schemaname, tablename,
            (xpath('string(/table/row/digest)', contents))[1]::text)::text AS summary
    FROM table_contents
    UNION ALL
    SELECT 'sequence', schemaname, sequencename,
        json_build_array(schemaname, sequencename, start_value,
            increment_by, min_value, max_value, cache_size, cycle, last_value)::text
    FROM pg_sequences WHERE schemaname NOT IN ('information_schema', 'pg_catalog')
        AND schemaname !~ '^pg_'
)
SELECT summary FROM fingerprints
ORDER BY kind, schemaname COLLATE "C", object_name COLLATE "C";
"""


class RehearsalError(Exception):
    pass


def setting(environ, name, pattern):
    value = environ.get(name, "")
    if re.fullmatch(pattern, value) is None:
        raise RehearsalError(f"Missing or invalid staging setting: {name}")
    return value


def ssh_endpoint(host, user, identity, known_hosts):
    return [
        "ssh", "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=yes", "-o", "GlobalKnownHostsFile=/dev/null",
        "-o", f"UserKnownHostsFile={known_hosts}", "-o", "ConnectTimeout=15",
        "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2",
        "-i", str(identity), f"{user}@{host}",
    ]


def shell_command(arguments):
    return shlex.join(arguments)


def remote(endpoint, script):
    return [*endpoint, shell_command(["sh", "-ec", script])]


def source_guard(deploy_path):
    return (
        f"cd {shlex.quote(deploy_path)}\n"
        "grep -qFx 'APP_ENV=staging' .env\n"
        "grep -qFx 'DOMAIN=staging.epic-stocks.com' .env\n"
        "test -s .secrets/jwt_secret\n"
        "test -s .secrets/key_encryption_key\n"
    )


def destination_guard():
    return (
        f'test "${{RAILWAY_PROJECT_ID:-}}" = {PROJECT_ID}\n'
        f'test "${{RAILWAY_ENVIRONMENT_ID:-}}" = {ENVIRONMENT_ID}\n'
        f'test "${{RAILWAY_SERVICE_ID:-}}" = {DATABASE_SERVICE_ID}\n'
        'test "${RAILWAY_ENVIRONMENT_NAME:-}" = staging\n'
        'export PGUSER="${POSTGRES_USER:?}" PGPASSWORD="${POSTGRES_PASSWORD:?}"\n'
        'export PGHOST=/var/run/postgresql\n'
    )


def fingerprint(database, user=None):
    args = ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", database, "-c", FINGERPRINT_SQL]
    if user:
        args.extend(["-U", user])
    return shell_command(args)


def check(command, stage, capture=False):
    result = subprocess.run(
        command, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, check=False, timeout=120,
    )
    if result.returncode or (capture and not result.stdout.strip()):
        raise RehearsalError(f"Staging rehearsal stopped at {stage}.")
    return result.stdout


def restore_stream(export, restore):
    with subprocess.Popen(export, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          stdin=subprocess.DEVNULL) as source:
        try:
            outcome = subprocess.run(restore, stdin=source.stdout, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, timeout=240, check=False)
            source.stdout.close()
            if source.wait(timeout=15) or outcome.returncode:
                raise RehearsalError("The staging dump or transactional restore failed.")
        finally:
            if source.poll() is None:
                source.kill()


def rehearse(environ):
    if (environ.get("GITHUB_REPOSITORY"), environ.get("GITHUB_REF"), environ.get("GITHUB_ACTOR")) != (
        "rahulshahepic/epic-stocks", "refs/heads/staging", "rahulshahepic",
    ):
        raise RehearsalError("Run this only as the owner on Epic Stocks staging.")
    run_id = setting(environ, "GITHUB_RUN_ID", r"[0-9]{1,20}")
    attempt = setting(environ, "GITHUB_RUN_ATTEMPT", r"[0-9]{1,5}")
    database = f"epic_stocks_rehearsal_{run_id}_{attempt}"
    deploy_path = setting(environ, "STAGING_DEPLOY_PATH", r"/opt/[A-Za-z0-9_/-]+")
    keys = Path(environ["STAGING_SSH_DIRECTORY"])
    source = ssh_endpoint(
        setting(environ, "STAGING_VPS_HOST", r"[A-Za-z0-9][A-Za-z0-9.:-]*"),
        setting(environ, "STAGING_VPS_USER", r"[A-Za-z0-9_][A-Za-z0-9_-]*"),
        keys / "hetzner", keys / "hetzner.hosts",
    )
    target = ssh_endpoint(
        "ssh.railway.com", setting(environ, "RAILWAY_STAGING_DB_SSH_USER", r"[A-Za-z0-9][A-Za-z0-9.-]*"),
        keys / "railway", keys / "railway.hosts",
    )
    src = source_guard(deploy_path)
    dst = destination_guard()
    compose = "docker compose exec -T db "
    source_fingerprint = remote(source, src + compose + fingerprint("vesting", "postgres"))
    check(remote(target, dst + 'psql -XqAt -v ON_ERROR_STOP=1 -d postgres -c "SELECT 1"'), "Railway SSH verification")
    before = check(source_fingerprint, "source identity and fingerprint", capture=True)
    check(remote(target, dst + f"createdb --template=template0 -- {database}"), "isolated database creation")
    restore_stream(
        remote(source, src + compose + "pg_dump -Fc --no-owner --no-privileges -U postgres --dbname=vesting"),
        remote(target, dst + f"pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --dbname={database}"),
    )
    after = check(source_fingerprint, "source fingerprint recheck", capture=True)
    restored = check(remote(target, dst + fingerprint(database)), "Railway fingerprint", capture=True)
    if before != after:
        raise RehearsalError("The Hetzner database changed during the copy. Rehearsal parity could not be established.")
    if before != restored:
        raise RehearsalError("The Railway database did not match the Hetzner snapshot.")
    return database


if __name__ == "__main__":
    try:
        candidate = rehearse(os.environ)
    except (RehearsalError, OSError, KeyError, subprocess.TimeoutExpired) as exc:
        message = str(exc) if isinstance(exc, RehearsalError) else "A staging SSH or PostgreSQL command could not complete."
        raise SystemExit(message) from None
    print(f"Staging PostgreSQL rehearsal matched: {candidate}.")
