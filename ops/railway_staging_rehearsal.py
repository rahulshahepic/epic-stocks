"""Copy a consistent Hetzner staging snapshot to an unused Railway database."""

import hashlib
import json
import os
import re
import shlex
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from functools import partial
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
        "ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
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


def fingerprint(database, user=None):
    args = ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", database, "-c", FINGERPRINT_SQL]
    if user:
        args.extend(["-U", user])
    return shell_command(args)


def check(command, stage, capture=False, env=None):
    result = subprocess.run(
        command, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, check=False, timeout=120, env=env,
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


REPOSITORY = "rahulshahepic/epic-stocks"
STAGING_REF = "refs/heads/staging"
OWNER = "rahulshahepic"
WORKER_NAME = "staging-db-rehearsal"
MAX_DUMP_BYTES = 2 * 1024**3
MAX_MANIFEST_BYTES = 16384
R2_HOST = r"[0-9a-f]{32}\.r2\.cloudflarestorage\.com"
RAILWAY_API = "https://backboard.railway.com/graphql/v2"
REHEARSAL_FIELDS = (
    "REHEARSAL_RUN_ID", "REHEARSAL_RUN_ATTEMPT", "REHEARSAL_WORKER_ID",
    "REHEARSAL_SOURCE_DIGEST", "REHEARSAL_AGE_IDENTITY", "REHEARSAL_OBJECT_URL",
    "REHEARSAL_BACKUP_MANIFEST",
)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def api_request(url, headers, *, step, payload=None):
    request = urllib.request.Request(url, data=payload, headers=headers)
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
            return json.load(response)
    except (OSError, ValueError):
        raise RehearsalError(f"{step} failed.") from None


def railway(token, query, variables, step):
    result = api_request(
        RAILWAY_API,
        {"Content-Type": "application/json", "Project-Access-Token": token,
         "User-Agent": "EpicStocks-Staging/1.0"},
        step=step, payload=json.dumps({"query": query, "variables": variables}).encode(),
    )
    if not isinstance(result, dict) or result.get("errors") or not isinstance(result.get("data"), dict):
        raise RehearsalError(f"{step} failed.")
    return result["data"]


def database_name(run, attempt):
    if not re.fullmatch(r"[0-9]{1,20}", run) or not re.fullmatch(r"[0-9]{1,5}", attempt):
        raise RehearsalError("Invalid rehearsal run or attempt.")
    return f"epic_stocks_rehearsal_{run}_{attempt}"


def source_commands(environ):
    deploy_path = setting(environ, "STAGING_DEPLOY_PATH", r"/opt/[A-Za-z0-9_/-]+")
    keys = Path(environ["STAGING_SSH_DIRECTORY"])
    source = ssh_endpoint(
        setting(environ, "STAGING_VPS_HOST", r"[A-Za-z0-9][A-Za-z0-9.:-]*"),
        setting(environ, "STAGING_VPS_USER", r"[A-Za-z0-9_][A-Za-z0-9_-]*"),
        keys / "hetzner", keys / "hetzner.hosts",
    )
    source_prefix = source_guard(deploy_path) + "docker compose exec -T db "
    return (
        remote(source, source_prefix + fingerprint("vesting", "postgres")),
        remote(source, source_prefix + "pg_dump -Fc --no-owner --no-privileges -U postgres --dbname=vesting"),
    )


def encrypted_snapshot(environ, directory):
    identity = directory / "identity"
    snapshot = directory / "dump.age"
    check(["age-keygen", "-o", str(identity)], "one-time identity creation")
    recipient = check(["age-keygen", "-y", str(identity)], "recipient extraction", capture=True).decode().strip()
    source_fingerprint, export = source_commands(environ)
    before = check(source_fingerprint, "source identity and fingerprint", capture=True)
    restore_stream(export, ["age", "-r", recipient, "-o", str(snapshot)])
    if before != check(source_fingerprint, "source fingerprint recheck", capture=True):
        raise RehearsalError("The Hetzner database changed during the copy.")
    if not 0 < snapshot.stat().st_size <= MAX_DUMP_BYTES:
        raise RehearsalError("The encrypted snapshot is outside the rehearsal size limit.")
    return identity, snapshot, hashlib.sha256(before).hexdigest()


def verify_worker(graphql, worker):
    scope = graphql("query { projectToken { projectId environmentId } }", {}, "Railway token scope check")
    if scope.get("projectToken") != {"projectId": PROJECT_ID, "environmentId": ENVIRONMENT_ID}:
        raise RehearsalError("The Railway token does not belong to Epic Stocks staging.")
    service = graphql(
        "query ($id: String!) { service(id: $id) { id name } }",
        {"id": worker}, "Railway worker lookup",
    )
    if service.get("service") != {"id": worker, "name": WORKER_NAME}:
        raise RehearsalError("The target is not the dedicated staging rehearsal worker.")


def verify_configured_worker(environ):
    worker = setting(environ, "RAILWAY_REHEARSAL_WORKER_ID", r"[0-9a-f-]{36}")
    token = setting(environ, "RAILWAY_STAGING_DEPLOY_TOKEN", r"[!-~]+")
    verify_worker(partial(railway, token), worker)


def set_worker_variables(graphql, worker, values):
    result = graphql(
        "mutation ($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }",
        {"input": {"projectId": PROJECT_ID, "environmentId": ENVIRONMENT_ID,
                   "serviceId": worker, "variables": values, "skipDeploys": True, "replace": False}},
        "Railway worker configuration",
    )
    if result.get("variableCollectionUpsert") is not True:
        raise RehearsalError("Railway did not confirm the worker configuration.")


def rehearsal_receipt(database, *, from_backup):
    source = "R2 backup" if from_backup else "PostgreSQL"
    return f"Staging {source} rehearsal matched: {database}."


def wait_for_worker(graphql, worker, deployment, database, pause=time.sleep, *, from_backup=False):
    evidence = rehearsal_receipt(database, from_backup=from_backup)
    consecutive_errors = 0
    for _ in range(60):
        try:
            response = graphql(
                "query ($serviceId: String!, $environmentId: String!) { "
                "serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { latestDeployment { id status } } }",
                {"serviceId": worker, "environmentId": ENVIRONMENT_ID}, "Railway restore status",
            )
        except RehearsalError:
            consecutive_errors += 1
            if consecutive_errors == 3:
                raise
            pause(10)
            continue
        consecutive_errors = 0
        latest = (response.get("serviceInstance") or {}).get("latestDeployment") or {}
        if latest.get("id") == deployment:
            if latest.get("status") == "SUCCESS":
                logs = graphql(
                    "query ($deploymentId: String!, $limit: Int) { "
                    "deploymentLogs(deploymentId: $deploymentId, limit: $limit) { message } }",
                    {"deploymentId": deployment, "limit": 40}, "Railway rehearsal evidence",
                )
                if any(log.get("message", "").strip() == evidence for log in logs.get("deploymentLogs", [])):
                    return
            elif latest.get("status") not in {"QUEUED", "INITIALIZING", "WAITING", "BUILDING", "DEPLOYING"}:
                raise RehearsalError("The Railway rehearsal worker did not complete successfully.")
        pause(10)
    raise RehearsalError("Timed out verifying the requested Railway worker deployment.")


def verify_staging_tip(sha, token):
    ref = api_request(f"https://api.github.com/repos/{REPOSITORY}/git/ref/heads/staging",
                      {"Authorization": f"Bearer {token}"}, step="GitHub staging tip check")
    if ref.get("object", {}).get("sha") != sha:
        raise RehearsalError("Staging advanced beyond this rehearsal run.")


def dispatch_snapshot(graphql, worker, sha, run, attempt, identity, snapshot, *,
                      object_path, digest="", manifest="", s3=None, store=None):
    database = database_name(run, attempt)
    if manifest:
        restore_evidence({"REHEARSAL_BACKUP_MANIFEST": manifest, "REHEARSAL_SOURCE_DIGEST": digest})
    identity_text = identity.read_text()
    configured = False
    try:
        if store is None:
            check(s3 + ["cp", str(snapshot), object_path, "--only-show-errors"], "encrypted snapshot upload")
            url = check(s3 + ["presign", object_path, "--expires-in", "1200"],
                        "snapshot link creation", capture=True).decode().strip()
        else:
            from backup_database import sha256_file
            store.put_file(object_path, snapshot, sha256_file(snapshot))
            url = store.presign_rehearsal_get(object_path)
        validate_object_url(url, run, attempt)
        values = dict(zip(REHEARSAL_FIELDS, (run, attempt, worker, digest, identity_text, url, manifest), strict=True))
        configured = True
        set_worker_variables(graphql, worker, values)
        result = graphql(
            "mutation ($serviceId: String!, $environmentId: String!, $commitSha: String!) { "
            "serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }",
            {"serviceId": worker, "environmentId": ENVIRONMENT_ID, "commitSha": sha}, "Railway worker dispatch",
        )
        deployment = result.get("serviceInstanceDeployV2")
        if not isinstance(deployment, str) or not re.fullmatch(r"[0-9a-f-]{36}", deployment):
            raise RehearsalError("Railway did not return the worker deployment identifier.")
        wait_for_worker(graphql, worker, deployment, database, from_backup=bool(manifest))
    finally:
        try:
            if store is None:
                check(s3 + ["rm", object_path, "--only-show-errors"], "encrypted snapshot cleanup")
            else:
                store.delete(object_path)
        finally:
            if configured:
                set_worker_variables(graphql, worker, dict.fromkeys(REHEARSAL_FIELDS, ""))
    return database


def rehearse(environ):
    if tuple(environ.get(k) for k in (
        "GITHUB_REPOSITORY", "GITHUB_REF", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "GITHUB_EVENT_NAME",
    )) != (REPOSITORY, STAGING_REF, OWNER, OWNER, "workflow_dispatch"):
        raise RehearsalError("Run this manually as the owner on Epic Stocks staging.")
    run = setting(environ, "GITHUB_RUN_ID", r"[0-9]{1,20}")
    attempt = setting(environ, "GITHUB_RUN_ATTEMPT", r"[0-9]{1,5}")
    sha = setting(environ, "GITHUB_SHA", r"[0-9a-f]{40}")
    gh_token = setting(environ, "GH_TOKEN", r"[!-~]+")
    worker = setting(environ, "RAILWAY_REHEARSAL_WORKER_ID", r"[0-9a-f-]{36}")
    token = setting(environ, "RAILWAY_STAGING_DEPLOY_TOKEN", r"[!-~]+")
    bucket = setting(environ, "REHEARSAL_R2_BUCKET", r"[a-z0-9][a-z0-9-]{2,62}")
    endpoint = setting(environ, "REHEARSAL_R2_ENDPOINT", "https://" + R2_HOST)
    verify_staging_tip(sha, gh_token)

    def graphql(query, variables, step):
        return railway(token, query, variables, step)

    verify_worker(graphql, worker)
    s3 = ["aws", "--endpoint-url", endpoint, "--region", "auto", "s3"]
    database = database_name(run, attempt)
    object_path = f"s3://{bucket}/rehearsal/{database}.age"
    with tempfile.TemporaryDirectory(prefix="staging-rehearsal-") as temp:
        identity, snapshot, digest = encrypted_snapshot(environ, Path(temp))
        return dispatch_snapshot(
            graphql, worker, sha, run, attempt, identity, snapshot,
            s3=s3, object_path=object_path, digest=digest,
        )


def validate_object_url(url, run, attempt):
    parsed = urllib.parse.urlsplit(url)
    suffix = f"/rehearsal/{database_name(run, attempt)}.age"
    if (parsed.scheme != "https" or not re.fullmatch(R2_HOST, parsed.netloc)
            or not parsed.path.endswith(suffix) or not parsed.query or parsed.fragment):
        raise RehearsalError("The snapshot link is not a signed staging R2 object URL.")


def restore_evidence(environ):
    manifest_text = environ.get("REHEARSAL_BACKUP_MANIFEST", "")
    if not manifest_text:
        expected = setting(environ, "REHEARSAL_SOURCE_DIGEST", r"[0-9a-f]{64}")

        def verify(output):
            if hashlib.sha256(output).hexdigest() != expected:
                raise RehearsalError("The Railway database did not match the Hetzner snapshot.")

        return FINGERPRINT_SQL, verify

    # The staging backup module also imports FINGERPRINT_SQL from this file.
    from staging_backup_migration import SNAPSHOT_SQL, backup_snapshot, parse_snapshot, verify_backup_parity

    if environ.get("REHEARSAL_SOURCE_DIGEST") or len(manifest_text) > MAX_MANIFEST_BYTES:
        raise RehearsalError("Invalid staging backup restore evidence.")
    try:
        manifest = json.loads(manifest_text)
        backup_snapshot(manifest)
    except (ValueError, RecursionError):
        raise RehearsalError("Invalid staging backup restore evidence.") from None

    def verify(output):
        try:
            verify_backup_parity(manifest, parse_snapshot(output))
        except (ValueError, RecursionError):
            raise RehearsalError("The Railway database did not match the staging backup.") from None

    return SNAPSHOT_SQL, verify


def import_snapshot(environ):
    if tuple(environ.get(k) for k in ("RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID",
                                      "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_SERVICE_NAME")) != (
        PROJECT_ID, ENVIRONMENT_ID, "staging", WORKER_NAME,
    ):
        raise RehearsalError("Run the import only in the dedicated Railway staging worker.")
    worker = setting(environ, "REHEARSAL_WORKER_ID", r"[0-9a-f-]{36}")
    if environ.get("RAILWAY_SERVICE_ID") != worker or worker == DATABASE_SERVICE_ID:
        raise RehearsalError("The Railway worker identity did not match.")
    run = setting(environ, "REHEARSAL_RUN_ID", r"[0-9]{1,20}")
    attempt = setting(environ, "REHEARSAL_RUN_ATTEMPT", r"[0-9]{1,5}")
    database = database_name(run, attempt)
    query, verify = restore_evidence(environ)
    url = environ.get("REHEARSAL_OBJECT_URL", "")
    validate_object_url(url, run, attempt)
    if environ.get("PGHOST") != "postgres.railway.internal" or environ.get("PGPORT") != "5432":
        raise RehearsalError("The database must be reached through the staging Postgres private endpoint.")
    if not environ.get("PGUSER") or not environ.get("PGPASSWORD"):
        raise RehearsalError("Missing staging PostgreSQL credentials.")

    with tempfile.TemporaryDirectory(prefix="private-rehearsal-") as temp:
        identity = Path(temp, "identity")
        snapshot = Path(temp, "dump.age")
        identity.write_text(environ["REHEARSAL_AGE_IDENTITY"])
        check(["curl", "--disable", "--fail", "--silent", "--proto", "=https", "--max-time", "90",
               "--max-filesize", str(MAX_DUMP_BYTES), "--output", str(snapshot), url], "encrypted snapshot download")
        decrypt = ["age", "-d", "-i", str(identity), str(snapshot)]
        check(decrypt, "encrypted dump authentication")
        check(["createdb", "--maintenance-db=postgres", "--template=template0", "--", database],
              "isolated database creation")
        restore_stream(decrypt, ["pg_restore", "--exit-on-error", "--single-transaction",
                                 "--no-owner", "--no-privileges", f"--dbname={database}"])
        restored = check(["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", database, "-c", query],
                         "Railway fingerprint", capture=True)
        verify(restored)
    return database


def main(args, environ):
    try:
        if args == ["verify-worker"]:
            verify_configured_worker(environ)
            return "Verified the staging Railway token scope and private rehearsal worker."
        if args not in (["orchestrate"], ["import"]):
            raise SystemExit("Choose the staging rehearsal, Railway import or worker verification role.")
        operation = rehearse if args == ["orchestrate"] else import_snapshot
        candidate = operation(environ)
    except RehearsalError as exc:
        raise SystemExit(str(exc)) from None
    except (OSError, KeyError, ValueError, subprocess.TimeoutExpired):
        raise SystemExit("A staging rehearsal command could not complete.") from None
    from_backup = operation is import_snapshot and bool(environ.get("REHEARSAL_BACKUP_MANIFEST"))
    return rehearsal_receipt(candidate, from_backup=from_backup)


if __name__ == "__main__":
    import sys

    os.umask(0o077)
    print(main(sys.argv[1:], os.environ))
