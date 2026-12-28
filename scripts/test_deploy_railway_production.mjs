import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deploy } from './deploy_railway_production.mjs';

const sha = 'a'.repeat(40), old = 'b'.repeat(40);
const projectId = '073aed40-7c2d-4dd8-808e-54735da1ac26';
const environmentId = '3598448d-b8a5-4644-b7c5-7678393cc6c9';
const services = [
  ['bd4992ab-8711-48ae-a1ec-2b94982b9145', 'web', null],
  ['19cd8530-e09e-4c6e-a582-fa7610e5b5a7', 'production-deletion-ledger', null],
  ['2abb3bac-1006-4902-9299-74276cbc0854', 'production-r2-backups', '20 2 * * *'],
  ['f09fb94e-5d28-4a5f-875f-46e598479ec0', 'production-scheduled-jobs', '*/15 * * * *'],
];
const env = { GITHUB_REPOSITORY: 'rahulshahepic/epic-stocks', GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: sha, GH_TOKEN: 'synthetic-github', RAILWAY_PRODUCTION_DEPLOY_TOKEN: 'synthetic-railway' };
const id = '69e84b5c-37eb-4725-91b5-c6b2d6934c55';
const ok = value => ({ ok: true, json: async () => value, headers: new Headers({
  'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
}) });
const pause = async () => {};
function fixture(fault) {
  const writes = [], health = [];
  let tips = 0;
  const fetcher = async (url, options) => {
    if (url.startsWith('https://api.github.com/')) {
      tips++;
      return ok({ object: { sha: fault === 'stale' || (fault === 'advanced' && tips === 2) ? old : sha } });
    }
    if (url.startsWith('https://epic-stocks.com/')) {
      const commit = new URL(url).searchParams.get('railway_commit');
      health.push(commit);
      assert.equal(options.redirect, 'error');
      if (fault === 'unhealthy-old-web' && commit === old) return { ok: false };
      return ok({ status: 'ok', commit: fault === 'old-web' ? old : commit });
    }
    assert.equal(url, 'https://backboard.railway.com/graphql/v2');
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('projectToken')) return ok({ data: { projectToken: { projectId, environmentId: fault === 'scope' ? 'wrong' : environmentId } } });
    assert.equal(variables.environmentId, environmentId);
    if (query.includes('healthcheckPath')) {
      assert.match(query, /source\s*\{\s*repo\s*\}/);
      const [serviceId, name, cronSchedule] = services.find(s => s[0] === variables.id);
      return ok({ data: { service: { id: serviceId, name }, serviceInstance: {
        cronSchedule: fault === 'schedule' && cronSchedule ? null : cronSchedule,
        source: { repo: fault === 'wrong-repo' ? 'owner/unrelated' : env.GITHUB_REPOSITORY },
        healthcheckPath: '/api/health', preDeployCommand: [fault === 'migration' ? 'wrong' : 'python -m railway_production_migrate'],
        latestDeployment: { id, status: (fault === 'failed-web' && name === 'web') ||
          (fault === 'failed-worker' && cronSchedule) ? 'FAILED' : 'SUCCESS', meta: { commitHash: old } },
      } } });
    }
    if (query.startsWith('mutation')) {
      assert.equal(variables.commitSha, sha);
      writes.push(variables.serviceId);
      return ok({ data: { serviceInstanceDeployV2: id } });
    }
    return ok({ data: { serviceInstance: { latestDeployment: { id, status: fault === 'failed' ? 'FAILED' : 'SUCCESS' } } } });
  };
  return { fetcher, writes, health };
}

test('production releases migrate web first then deploy exact commit to each enrolled worker', async () => {
  const f = fixture();
  assert.equal(await deploy(env, f.fetcher, pause), id);
  assert.deepEqual(f.writes, services.map(s => s[0]));
  assert.deepEqual(f.health, [sha]);
});
for (const [fault, reason] of [
  ['scope', /production environment/], ['stale', /Main advanced/], ['advanced', /Main advanced/],
  ['schedule', /identity/], ['migration', /Alembic/], ['wrong-repo', /identity/],
]) {
  test(fault + ' refuses every deployment mutation', async () => {
    const f = fixture(fault);
    await assert.rejects(deploy(env, f.fetcher, pause), reason);
    assert.deepEqual(f.writes, []);
  });
}
for (const fault of ['failed-web', 'failed-worker', 'unhealthy-old-web']) {
  test('corrective release can proceed after ' + fault, async () => {
    const f = fixture(fault);
    assert.equal(await deploy(env, f.fetcher, pause), id);
    assert.deepEqual(f.writes, services.map(s => s[0]));
    assert.deepEqual(f.health, [sha]);
  });
}
test('rerun succeeds after a partial release', async () => {
  const failedWorker = services.at(-1)[0];
  const first = fixture();
  const fetcher = async (url, options) => {
    const request = options.body ? JSON.parse(options.body) : null;
    if (request?.query.startsWith('query') && request.variables.serviceId === failedWorker) {
      return ok({ data: { serviceInstance: { latestDeployment: { id, status: 'FAILED' } } } });
    }
    return first.fetcher(url, options);
  };
  await assert.rejects(deploy(env, fetcher, pause), /did not complete/);
  assert.deepEqual(first.writes, services.map(s => s[0]));
  const retry = fixture('failed-worker');
  assert.equal(await deploy(env, retry.fetcher, pause), id);
  assert.deepEqual(retry.writes, services.map(s => s[0]));
});
for (const fault of ['old-web', 'failed']) {
  test(fault + ' does not release auxiliary services', async () => {
    const f = fixture(fault);
    await assert.rejects(deploy(env, f.fetcher, pause), /readiness|complete/);
    assert.deepEqual(f.writes, [services[0][0]]);
  });
}
test('reject staging and legacy Redis maintenance before any request', async () => {
  for (const override of [{ GITHUB_REF: 'refs/heads/staging' }, { REMOVE_PRODUCTION_REDIS_LEGACY: 'true' }]) {
    await assert.rejects(deploy({ ...env, ...override }, () => assert.fail('unexpected network request'), pause), /Wrong repository/);
  }
});
