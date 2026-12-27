import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deploy, target } from './deploy_railway_staging.mjs';

const sha = 'a'.repeat(40);
const id = '69e84b5c-37eb-4725-91b5-c6b2d6934c55';
const projectId = '75826cc1-c4ec-48d6-823a-328195cdd422';
const environmentId = '63ab966c-ebbd-4d19-b695-c76642c7059b';
const env = {
  GITHUB_REPOSITORY: 'rahulshahepic/epic-stocks', GITHUB_REF: 'refs/heads/staging',
  GITHUB_SHA: sha, GH_TOKEN: 'synthetic-github', RAILWAY_STAGING_DEPLOY_TOKEN: 'synthetic-railway',
};
const ok = value => ({ ok: true, json: async () => value, headers: new Headers({
  'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
}) });
const sleep = async () => {};
const readyConfig = { data: { serviceInstance: { healthcheckPath: '/api/health', preDeployCommand: ['python -m railway_staging_migrate'] } } };

test('staging target defaults to VPS and supports both providers', () => {
  assert.equal(target(env), 'hetzner');
  assert.equal(target({ ...env, STAGING_DEPLOY_TARGET: 'both' }), 'both');
  assert.equal(target({ ...env, STAGING_DEPLOY_TARGET: 'railway' }), 'railway');
  assert.throws(() => target({ ...env, STAGING_DEPLOY_TARGET: 'candidate' }), /Invalid staging/);
  assert.throws(() => target({ ...env, GITHUB_REF: 'refs/heads/main' }), /Wrong repository or branch/);
  assert.throws(() => target({ ...env, STAGING_DEPLOY_TARGET: 'both', REMOVE_STAGING_REDIS_LEGACY: 'true' }), /maintenance/);
});

test('candidate dispatch needs the owner, including on rerun', () => {
  const candidate = { ...env, RAILWAY_CANDIDATE: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_ACTOR: 'rahulshahepic', GITHUB_TRIGGERING_ACTOR: 'rahulshahepic' };
  assert.equal(target(candidate), 'candidate');
  assert.throws(() => target({ ...candidate, GITHUB_TRIGGERING_ACTOR: 'other' }), /Invalid Railway candidate/);
  assert.throws(() => target({ ...candidate, GITHUB_EVENT_NAME: 'push' }), /Invalid Railway candidate/);
});

test('wrong scope and stale staging tip both stop before deployment', async () => {
  const both = { ...env, STAGING_DEPLOY_TARGET: 'both' };
  let calls = 0;
  await assert.rejects(deploy(both, async () => {
    calls++;
    return ok({ data: { projectToken: { projectId, environmentId: 'other' } } });
  }, sleep), /staging environment/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(deploy(both, async () => ++calls === 1
    ? ok({ data: { projectToken: { projectId, environmentId } } })
    : ok({ object: { sha: 'b'.repeat(40) } }), sleep), /Staging advanced/);
  assert.equal(calls, 2);
});

for (const selected of ['both', 'railway']) {
  test(`${selected} waits for the requested deployment and verifies the correct endpoint`, async () => {
    let polls = 0;
    const result = await deploy({ ...env, STAGING_DEPLOY_TARGET: selected }, async (url, options) => {
      if (url.startsWith('https://api.github.com/')) return ok({ object: { sha } });
      if (url.startsWith('https://backboard.railway.com/')) {
        const { query, variables } = JSON.parse(options.body);
        if (query.includes('projectToken')) return ok({ data: { projectToken: { projectId, environmentId } } });
        if (query.includes('healthcheckPath')) return ok(readyConfig);
        if (query.includes('cronSchedule')) return ok({ data: { serviceInstance: { cronSchedule: null } } });
        if (query.startsWith('mutation')) {
          assert.equal(variables.commitSha, sha);
          assert.equal(variables.environmentId, environmentId);
          return ok({ data: { serviceInstanceDeployV2: id } });
        }
        return ok({ data: { serviceInstance: { latestDeployment: { id, status: ++polls === 1 ? 'BUILDING' : 'SUCCESS' } } } });
      }
      const health = new URL(url);
      assert.equal(selected, 'railway', 'candidate/both must not call any public readiness URL');
      assert.equal(health.hostname, 'staging.epic-stocks.com');
      assert.equal(health.searchParams.get('railway_commit'), sha);
      return ok({ status: 'ok', commit: sha });
    }, sleep);
    assert.equal(result, id);
    assert.equal(polls, 2);
  });
}

test('a different deployment or an old responding host cannot pass', async () => {
  for (const mode of ['superseded', 'wrong-origin', 'failed']) {
    const responses = [
      { data: { projectToken: { projectId, environmentId } } }, { object: { sha } },
      readyConfig, { data: { serviceInstanceDeployV2: id } },
      { data: { serviceInstance: { latestDeployment: { id, status: mode === 'failed' ? 'FAILED' : 'BUILDING' } } } },
      { data: { serviceInstance: { latestDeployment: { id: mode === 'superseded' ? 'other' : id, status: 'SUCCESS' } } } },
      { status: 'ok' },
    ];
    if (mode === 'wrong-origin') {
      for (let i = 0; i < 4; i++) responses.push(responses[4], responses[5]);
    }
    await assert.rejects(deploy({ ...env, STAGING_DEPLOY_TARGET: 'railway' }, async () => ok(responses.shift()), sleep),
      /replaced|did not confirm|did not complete/);
  }
});

test('transient status and old-instance readiness responses get bounded retries', async () => {
  const pending = { data: { serviceInstance: { latestDeployment: { id, status: 'SUCCESS' } } } };
  const responses = [
    ok({ data: { projectToken: { projectId, environmentId } } }), ok({ object: { sha } }),
    ok(readyConfig), ok({ data: { serviceInstanceDeployV2: id } }), { ok: false },
    ok(pending), { ok: false }, ok(pending), ok({ status: 'ok', commit: sha }),
    ok({ data: { serviceInstance: { cronSchedule: null } } }),
  ];
  const result = await deploy({ ...env, STAGING_DEPLOY_TARGET: 'railway' }, async () => responses.shift(), sleep);
  assert.equal(result, id);
  assert.equal(responses.length, 0);
});

async function deployWithBackupConfiguration(backupService) {
  const cron = '03f57be4-e895-4d6d-bb8e-c62863638e75';
  const ledger = '0520571c-41ed-4340-ac3c-10e9b328b111';
  const backup = '856b8676-f81a-4ea6-b665-2e2bb48ab4e4';
  const deployed = [];
  const result = deploy({ ...env, STAGING_DEPLOY_TARGET: 'both' }, async (url, options) => {
    if (url.startsWith('https://api.github.com/')) return ok({ object: { sha } });
    if (!url.startsWith('https://backboard.railway.com/')) throw Error('No public candidate probe');
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('projectToken')) return ok({ data: { projectToken: { projectId, environmentId } } });
        if (query.includes('healthcheckPath')) return ok(readyConfig);
    assert.equal(variables.environmentId, environmentId);
    if (query.includes('cronSchedule')) {
      const service = {
        [cron]: ['staging-scheduled-jobs', '*/15 * * * *'],
        [ledger]: ['staging-deletion-ledger', null],
        [backup]: backupService,
      }[variables.id];
      assert.ok(service);
      return ok({ data: {
        service: { id: variables.id, name: service[0] },
        serviceInstance: { cronSchedule: service[1],
          source: { repo: env.GITHUB_REPOSITORY } },
      } });
    }
    if (query.startsWith('mutation')) {
      assert.equal(variables.commitSha, sha);
      deployed.push(variables.serviceId);
      return ok({ data: { serviceInstanceDeployV2: id } });
    }
    return ok({ data: { serviceInstance: { latestDeployment: { id, status: 'SUCCESS' } } } });
  }, sleep);
  return { result, deployed, auxiliaries: [ledger, backup, cron] };
}

test('normal staging CI deploys the exact commit to active auxiliary services', async () => {
  const web = '636871ae-f36d-48b4-8475-fcc1f498a227';
  const { result, deployed, auxiliaries } = await deployWithBackupConfiguration(['staging-r2-backups', '20 2 * * *']);
  assert.equal(await result, id);
  assert.deepEqual(deployed, [web, ...auxiliaries]);
});

test('normal staging CI stops before any auxiliary deploy for an unexpected backup name or schedule', async () => {
  for (const service of [['wrong-service', '20 2 * * *'], ['staging-r2-backups', '*/10 * * * *']]) {
    const { result, deployed, auxiliaries } = await deployWithBackupConfiguration(service);
    await assert.rejects(result, /backup|auxiliary|schedule|service/i);
    assert.ok(auxiliaries.every((auxiliary) => !deployed.includes(auxiliary)));
  }
});


test('misconfigured readiness or missing pre-deploy command prevents deployment', async () => {
  for (const serviceInstance of [
    { healthcheckPath: '/api/not-health', preDeployCommand: ['python -m railway_staging_migrate'] },
    { healthcheckPath: '/api/health', preDeployCommand: [] },
  ]) {
    let calls = 0;
    await assert.rejects(deploy({ ...env, STAGING_DEPLOY_TARGET: 'railway' }, async () => {
      calls++;
      if (calls === 1) return ok({ data: { projectToken: { projectId, environmentId } } });
      if (calls === 2) return ok({ object: { sha } });
      if (calls === 3) return ok({ data: { serviceInstance } });
      throw Error('Deployment must not be attempted');
    }, sleep), /private readiness probe and dedicated migration command/);
    assert.equal(calls, 3);
  }
});

test('exact canonical build without the HTTP policy cannot pass readiness', async () => {
  const responses = [
    ok({ data: { projectToken: { projectId, environmentId } } }),
    ok({ object: { sha } }), ok(readyConfig), ok({ data: { serviceInstanceDeployV2: id } }),
  ];
  for (let i = 0; i < 5; i++) {
    responses.push(ok({ data: { serviceInstance: { latestDeployment: { id, status: 'SUCCESS' } } } }),
      { ...ok({ status: 'ok', commit: sha }), headers: new Headers() });
  }
  await assert.rejects(deploy({ ...env, STAGING_DEPLOY_TARGET: 'railway' },
    async () => responses.shift(), sleep), /did not confirm/);
  assert.equal(responses.length, 0);
});
