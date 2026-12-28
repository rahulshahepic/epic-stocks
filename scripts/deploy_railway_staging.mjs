import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const repository = 'rahulshahepic/epic-stocks';
const projectId = '75826cc1-c4ec-48d6-823a-328195cdd422';
const environmentId = '63ab966c-ebbd-4d19-b695-c76642c7059b';
const webServiceId = '636871ae-f36d-48b4-8475-fcc1f498a227';
const ledgerServiceId = '0520571c-41ed-4340-ac3c-10e9b328b111';
const cronServiceId = '03f57be4-e895-4d6d-bb8e-c62863638e75';
const backupServiceId = '856b8676-f81a-4ea6-b665-2e2bb48ab4e4';
const api = 'https://backboard.railway.com/graphql/v2';
const canonicalHealth = 'https://staging.epic-stocks.com/api/health';
const preDeployCommand = 'python -m railway_staging_migrate';
const pending = new Set(['QUEUED', 'INITIALIZING', 'WAITING', 'BUILDING', 'DEPLOYING']);

export class DeploymentError extends Error {}

export function target(env) {
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== 'refs/heads/staging') {
    throw new DeploymentError('Wrong repository or branch for staging deployment.');
  }
  const configured = env.STAGING_DEPLOY_TARGET || 'hetzner';
  if (!['hetzner', 'both', 'railway'].includes(configured)) {
    throw new DeploymentError('Invalid staging deployment target.');
  }
  if (env.RAILWAY_CANDIDATE === 'true') {
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_ACTOR !== 'rahulshahepic' ||
        env.GITHUB_TRIGGERING_ACTOR !== 'rahulshahepic' || env.REMOVE_STAGING_REDIS_LEGACY === 'true') {
      throw new DeploymentError('Invalid Railway candidate deployment request.');
    }
    return 'candidate';
  }
  if (configured !== 'hetzner' && env.REMOVE_STAGING_REDIS_LEGACY === 'true') {
    throw new DeploymentError('Hetzner maintenance requires the Hetzner staging target.');
  }
  return configured;
}

export async function json(fetcher, url, options, step) {
  try {
    const res = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error();
    return await res.json();
  } catch {
    throw new DeploymentError(`${step} failed.`);
  }
}

export async function deploy(env, fetcher = fetch, pause = wait) {
  const selected = target(env);
  const sha = env.GITHUB_SHA || '';
  const token = env.RAILWAY_STAGING_DEPLOY_TOKEN || '';
  if (!["candidate", "both", "railway"].includes(selected) || !/^[0-9a-f]{40}$/.test(sha) ||
      !/^[\x21-\x7e]+$/.test(token) || !env.GH_TOKEN) {
    throw new DeploymentError('Missing or invalid staging deployment inputs.');
  }

  const graphql = async (query, variables, step) => {
    const result = await json(fetcher, api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Project-Access-Token': token },
      body: JSON.stringify({ query, variables }),
    }, step);
    if (!result?.data || result.errors?.length) throw new DeploymentError(`${step} failed.`);
    return result.data;
  };

  const scope = await graphql('query { projectToken { projectId environmentId } }', {}, 'Railway token scope check');
  if (scope.projectToken?.projectId !== projectId || scope.projectToken.environmentId !== environmentId) {
    throw new DeploymentError('Railway token does not belong to the staging environment.');
  }

  const ref = await json(fetcher, `https://api.github.com/repos/${repository}/git/ref/heads/staging`, {
    headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
  }, 'GitHub staging tip check');
  if (ref?.object?.sha !== sha) throw new DeploymentError('Staging advanced past this tested commit.');

  const config = await graphql(
    'query ($serviceId: String!, $environmentId: String!) { serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { healthcheckPath preDeployCommand } }',
    { serviceId: webServiceId, environmentId }, 'Railway readiness configuration');
  if (config.serviceInstance?.healthcheckPath !== '/api/health' ||
      JSON.stringify(config.serviceInstance?.preDeployCommand) !== JSON.stringify([preDeployCommand])) {
    throw new DeploymentError('Railway web requires the private readiness probe and dedicated migration command.');
  }

  const deployment = await deployInstance(graphql, webServiceId, sha, async () => {
    // Railway's exact pinned deployment must pass its private readiness probe
    // before SUCCESS. No public candidate hostname or copied secret is needed.
    // Once Railway owns the canonical hostname, also verify the live exact SHA.
    if (selected !== 'railway') return true;
    try {
      const response = await fetcher(`${canonicalHealth}?railway_commit=${sha}`, {
        headers: { 'Cache-Control': 'no-cache' }, redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok || !response.headers.get('cache-control')?.split(',').map(v => v.trim()).includes('no-store') ||
          response.headers.get('x-frame-options') !== 'DENY' ||
          response.headers.get('x-content-type-options') !== 'nosniff' ||
          !response.headers.get('content-security-policy')?.includes("frame-ancestors 'none'")) return false;
      const health = await response.json();
      return health?.status === 'ok' && health?.commit === sha;
    } catch {
      return false;
    }
  }, pause);
  if (selected !== 'candidate') await syncActiveAuxiliaries(graphql, sha, pause);
  return deployment;
}

async function syncActiveAuxiliaries(graphql, sha, pause) {
  const query = 'query ($id: String!, $environmentId: String!) { service(id: $id) { id name } '
    + 'serviceInstance(serviceId: $id, environmentId: $environmentId) { cronSchedule source { repo } } }';
  const cron = await graphql(query, { id: cronServiceId, environmentId }, 'Staging scheduler state');
  if (!cron.serviceInstance?.cronSchedule) return;
  if (cron.service?.id !== cronServiceId || cron.service.name !== 'staging-scheduled-jobs'
      || cron.serviceInstance.source?.repo !== repository || cron.serviceInstance.cronSchedule !== '*/15 * * * *') {
    throw new DeploymentError('The active Railway scheduler does not match Epic Stocks staging.');
  }
  const ledger = await graphql(query, { id: ledgerServiceId, environmentId }, 'Staging deletion ledger state');
  if (ledger.service?.id !== ledgerServiceId || ledger.service.name !== 'staging-deletion-ledger'
      || ledger.serviceInstance?.source?.repo !== repository) {
    throw new DeploymentError('The Railway deletion ledger does not match Epic Stocks staging.');
  }
  const backup = await graphql(query, { id: backupServiceId, environmentId }, 'Staging off-site backup state');
  if (backup.service?.id !== backupServiceId || backup.service.name !== 'staging-r2-backups'
      || backup.serviceInstance?.source?.repo !== repository || backup.serviceInstance.cronSchedule !== '20 2 * * *') {
    throw new DeploymentError('The active Railway R2 backup does not match Epic Stocks staging.');
  }
  await deployInstance(graphql, ledgerServiceId, sha, () => true, pause);
  await deployInstance(graphql, backupServiceId, sha, () => true, pause);
  await deployInstance(graphql, cronServiceId, sha, () => true, pause);
}

export async function deployInstance(graphql, serviceId, sha, ready, pause,
    target = { environmentId, webServiceId, label: 'Staging' }) {
  const instance = { serviceId, environmentId: target.environmentId };
  const started = await graphql(
    'mutation ($serviceId: String!, $environmentId: String!, $commitSha: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }',
    { ...instance, commitSha: sha }, 'Railway deploy request',
  );
  const id = started.serviceInstanceDeployV2;
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) {
    throw new DeploymentError('Railway did not return a deployment identifier.');
  }

  let observed = false;
  let statusErrors = 0;
  let readinessAttempts = 0;
  for (let i = 0; i < 40; i++) {
    let result;
    try {
      result = await graphql(
        'query ($serviceId: String!, $environmentId: String!) { serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { latestDeployment { id status } } }',
        instance, 'Railway deployment status check',
      );
      statusErrors = 0;
    } catch (error) {
      if (++statusErrors >= 3) throw error;
      await pause(15000);
      continue;
    }
    const latest = result.serviceInstance?.latestDeployment;
    if (latest?.id === id) {
      observed = true;
      if (latest.status === 'SUCCESS' || (serviceId !== target.webServiceId && latest.status === 'COMPLETED')) {
        if (await ready()) return id;
        if (++readinessAttempts >= 5) {
          throw new DeploymentError(`${target.label} readiness did not confirm the tested commit.`);
        }
        await pause(10000);
        continue;
      }
      if (!pending.has(latest.status)) throw new DeploymentError('Railway did not complete the requested deployment.');
    } else if (observed || i >= 5) {
      throw new DeploymentError('Another Railway deployment replaced the requested deployment.');
    }
    await pause(15000);
  }
  throw new DeploymentError('Timed out waiting for the Railway deployment.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'target') {
      appendFileSync(process.env.GITHUB_OUTPUT, `target=${target(process.env)}\n`);
    } else if (process.argv[2] === 'deploy') {
      const id = await deploy(process.env);
      console.log(`Railway staging deployment ${id} passed its health check.`);
    } else {
      throw new DeploymentError('Unknown staging deployment operation.');
    }
  } catch (error) {
    console.error(error instanceof DeploymentError ? error.message : 'Unexpected staging deployment error.');
    process.exitCode = 1;
  }
}
