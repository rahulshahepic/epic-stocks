import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { DeploymentError, deployInstance, json } from './deploy_railway_staging.mjs';

const repository = 'rahulshahepic/epic-stocks';
const projectId = '073aed40-7c2d-4dd8-808e-54735da1ac26';
const environmentId = '3598448d-b8a5-4644-b7c5-7678393cc6c9';
const webServiceId = 'bd4992ab-8711-48ae-a1ec-2b94982b9145';
const services = [
  [webServiceId, 'web', null],
  ['19cd8530-e09e-4c6e-a582-fa7610e5b5a7', 'production-deletion-ledger', null],
  ['2abb3bac-1006-4902-9299-74276cbc0854', 'production-r2-backups', '20 2 * * *'],
  ['f09fb94e-5d28-4a5f-875f-46e598479ec0', 'production-scheduled-jobs', '*/15 * * * *'],
];
const api = 'https://backboard.railway.com/graphql/v2';
const healthUrl = 'https://epic-stocks.com/api/health';
const shaPattern = /^[0-9a-f]{40}$/;

export async function deploy(env, fetcher = fetch, pause = wait) {
  const sha = env.GITHUB_SHA || '';
  const token = env.RAILWAY_PRODUCTION_DEPLOY_TOKEN || '';
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== 'refs/heads/main' ||
      env.REMOVE_PRODUCTION_REDIS_LEGACY === 'true' ||
      !shaPattern.test(sha) || !/^[\x21-\x7e]+$/.test(token) || !env.GH_TOKEN) {
    throw new DeploymentError('Wrong repository, branch, legacy operation or production deployment inputs.');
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
  const assertMain = async () => {
    const ref = await json(fetcher, `https://api.github.com/repos/${repository}/git/ref/heads/main`, {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
    }, 'GitHub main tip check');
    if (ref?.object?.sha !== sha) throw new DeploymentError('Main advanced past this approved commit.');
  };
  const health = async commit => {
    try {
      const response = await fetcher(`${healthUrl}?railway_commit=${commit}`, {
        headers: { 'Cache-Control': 'no-cache' }, redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok || !response.headers.get('cache-control')?.split(',').map(v => v.trim()).includes('no-store') ||
          response.headers.get('x-frame-options') !== 'DENY' ||
          response.headers.get('x-content-type-options') !== 'nosniff' ||
          !response.headers.get('content-security-policy')?.includes("frame-ancestors 'none'")) return false;
      const result = await response.json();
      return result?.status === 'ok' && result?.commit === commit;
    } catch {
      return false;
    }
  };
  const scope = await graphql('query { projectToken { projectId environmentId } }', {}, 'Railway token scope check');
  if (scope.projectToken?.projectId !== projectId || scope.projectToken.environmentId !== environmentId) {
    throw new DeploymentError('Railway token does not belong to the production environment.');
  }
  await assertMain();
  // Verify the active web, ledger and both schedules before changing any service.
  // Normal releases are permitted only after the one-time migration is live.
  const query = 'query ($id: String!, $environmentId: String!) { service(id: $id) { id name } '
    + 'serviceInstance(serviceId: $id, environmentId: $environmentId) { cronSchedule source { repo branch } '
    + 'healthcheckPath preDeployCommand latestDeployment { id status meta } } }';
  for (const [id, name, cron] of services) {
    const result = await graphql(query, { id, environmentId }, 'Production service identity check');
    const config = result.serviceInstance;
    if (result.service?.id !== id || result.service.name !== name ||
        config?.source?.repo !== repository || config.source.branch !== 'main' ||
        (config.cronSchedule || null) !== cron ||
        !(['SUCCESS', ...(cron ? ['COMPLETED'] : [])].includes(config.latestDeployment?.status))) {
      throw new DeploymentError('Production service identity, health or schedule does not match the active cutover.');
    }
    if (id === webServiceId) {
      if (config.healthcheckPath !== '/api/health' ||
          JSON.stringify(config.preDeployCommand) !== JSON.stringify(['python -m railway_production_migrate'])) {
        throw new DeploymentError('Production web requires private readiness and dedicated Alembic migrations.');
      }
      let meta = config.latestDeployment.meta;
      try { if (typeof meta === 'string') meta = JSON.parse(meta); } catch { meta = null; }
      const current = meta?.commitHash || '';
      if (!shaPattern.test(current) || !(await health(current))) {
        throw new DeploymentError('Canonical production has not confirmed the currently active Railway commit.');
      }
    }
  }
  await assertMain();
  const target = { environmentId, webServiceId, label: 'Production' };
  const webDeployment = await deployInstance(graphql, webServiceId, sha, () => health(sha), pause, target);
  for (const [id] of services.slice(1)) {
    await deployInstance(graphql, id, sha, () => true, pause, target);
  }
  return webDeployment;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const id = await deploy(process.env);
    console.log(`Railway production deployment ${id} passed canonical readiness; auxiliary deployments succeeded.`);
  } catch (error) {
    console.error(error instanceof DeploymentError ? error.message : 'Unexpected production deployment error.');
    process.exitCode = 1;
  }
}
