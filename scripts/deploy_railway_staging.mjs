import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const repository = 'rahulshahepic/epic-stocks';
const projectId = '75826cc1-c4ec-48d6-823a-328195cdd422';
const environmentId = '63ab966c-ebbd-4d19-b695-c76642c7059b';
const serviceId = '636871ae-f36d-48b4-8475-fcc1f498a227';
const api = 'https://backboard.railway.com/graphql/v2';
const healthUrls = {
  candidate: 'https://web-staging-74ab2b68.up.railway.app/api/health',
  both: 'https://web-staging-74ab2b68.up.railway.app/api/health',
  railway: 'https://staging.epic-stocks.com/api/health',
};
const pending = new Set(['QUEUED', 'INITIALIZING', 'WAITING', 'BUILDING', 'DEPLOYING']);

class DeploymentError extends Error {}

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

async function json(fetcher, url, options, step) {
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
  if (!healthUrls[selected] || !/^[0-9a-f]{40}$/.test(sha) ||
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

  const instance = { serviceId, environmentId };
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
      if (latest.status === 'SUCCESS') {
        const health = await json(fetcher, `${healthUrls[selected]}?railway_commit=${sha}`, {
          headers: { 'Cache-Control': 'no-cache' },
        }, 'Staging HTTP readiness check').catch(() => null);
        if (health?.status === 'ok' && health?.commit === sha) return id;
        if (++readinessAttempts >= 5) {
          throw new DeploymentError('Staging readiness did not confirm the tested commit.');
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
