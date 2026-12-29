import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { supersede } from './supersede_production_releases.mjs';

const repo = 'rahulshahepic/epic-stocks', sha = 'a'.repeat(40), older = 'b'.repeat(40);
const env = { GITHUB_REPOSITORY: repo, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push',
  GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/deploy.yml@refs/heads/main`,
  GITHUB_SHA: sha, GITHUB_RUN_ID: '900', GH_TOKEN: 'synthetic' };
const current = { id: 900, run_number: 42, workflow_id: 5, path: '.github/workflows/deploy.yml',
  head_sha: sha, head_branch: 'main', head_repository: { full_name: repo }, event: 'push', status: 'in_progress' };
const oldRun = (id, status, extras = {}) => ({ ...current, id, run_number: 41, head_sha: older, status, ...extras });
const job = status => ({ name: 'deploy', status, steps: status === 'in_progress' ? [{ status }] : [] });
const response = (data, status = 200) => new Response(data == null ? null : JSON.stringify(data), { status });

function fixture(runs, jobs = {}, options = {}) {
  const cancels = [], calls = [], reads = new Map(), listingReads = new Map();
  let tipReads = 0;
  const fetcher = async (url, init) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://api.github.com');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer synthetic');
    assert.ok(u.pathname.startsWith(`/repos/${repo}/`));
    const path = u.pathname.slice(`/repos/${repo}`.length);
    calls.push([init.method, path]);
    if (path === '/git/ref/heads/main') {
      if (options.mainStatus) return response(null, options.mainStatus);
      tipReads++;
      return response({ object: { sha: options.tip?.(tipReads) ?? sha } });
    }
    if (path === '/actions/runs') {
      assert.equal(u.searchParams.get('branch'), 'main');
      assert.equal(u.searchParams.get('event'), 'push');
      const data = runs.filter(r => r.status === u.searchParams.get('status'));
      const start = (Number(u.searchParams.get('page')) - 1) * 100;
      const status = u.searchParams.get('status');
      const page = Number(u.searchParams.get('page'));
      const key = `${status}:${page}`;
      const count = (listingReads.get(key) ?? 0) + 1;
      listingReads.set(key, count);
      const total = options.runCount?.(status, page, count, data.length) ?? data.length;
      return response({ total_count: total, workflow_runs: data.slice(start, start + 100) });
    }
    const m = path.match(/^\/actions\/runs\/(\d+)(\/jobs|\/cancel)?$/);
    assert.ok(m, path);
    const id = Number(m[1]), run = id === current.id ? options.own ?? current : runs.find(r => r.id === id);
    assert.ok(run, path);
    if (m[2] === '/jobs') {
      const n = (reads.get(id) ?? 0) + 1; reads.set(id, n);
      const data = options.jobs?.(id, n) ?? jobs[id] ?? [];
      return response({ total_count: options.jobCount?.(id, n, data.length) ?? options.jobsCount ?? data.length, jobs: data });
    }
    if (m[2] === '/cancel') {
      assert.equal(init.method, 'POST');
      cancels.push(id);
      const cancelStatus = options.cancelStatuses?.[id] ?? options.cancelStatus;
      if (cancelStatus === 'network-error') throw new TypeError('request failed');
      if (cancelStatus) {
        if (options.completeDuringCancel) run.status = 'completed';
        return response(null, cancelStatus);
      }
      run.status = 'completed';
      return response(null, 202);
    }
    return response(run);
  };
  return { fetcher, cancels, calls, reads, listingReads };
}

test('older waiting approval and pending releases are cancelled, latest stays eligible', async () => {
  const f = fixture([oldRun(101, 'waiting'), oldRun(102, 'pending')], {101: [job('waiting')], 102: [job('pending')]});
  assert.equal(await supersede(env, f.fetcher), true);
  assert.deepEqual(f.cancels.sort(), [101, 102]);
});

test('preserves active or completed deploys, dispatches, other workflows, staging, same and newer heads', async () => {
  const f = fixture([
    oldRun(101, 'in_progress'), oldRun(102, 'in_progress'), oldRun(103, 'waiting', {event: 'workflow_dispatch'}),
    oldRun(104, 'waiting', {head_branch: 'staging'}), oldRun(105, 'waiting', {head_sha: sha}),
    oldRun(106, 'waiting', {run_number: 43}), oldRun(107, 'waiting', {workflow_id: 4}),
    oldRun(108, 'waiting', {head_repository: {full_name: 'other/repo'}}), oldRun(109, 'completed'),
    oldRun(110, 'waiting'),
  ], {101: [job('in_progress')], 102: [job('completed')], 110: [{...job('waiting'), steps: [{status: 'completed'}]}]});
  assert.equal(await supersede(env, f.fetcher), true);
  assert.deepEqual(f.cancels, []);
});

test('repository-wide listing selects only runs from the current deploy workflow', async () => {
  const f = fixture([
    oldRun(101, 'waiting', {path: '.github/workflows/other.yml'}),
    oldRun(102, 'waiting', {workflow_id: 4}),
    oldRun(103, 'waiting'),
  ], {103: [job('waiting')]});
  assert.equal(await supersede(env, f.fetcher), true);
  assert.deepEqual(f.cancels, [103]);
  assert.equal(f.calls.some(([, path]) => path === '/actions/runs/101' || path === '/actions/runs/102'), false);
});

test('an inconsistent later page restarts the run list and discards partial rows', async () => {
  const runs = Array.from({length: 101}, (_, i) => oldRun(1000 + i, 'waiting',
    i === 100 ? {} : {head_sha: sha}));
  const f = fixture(runs, {1100: [job('waiting')]}, {
    runCount: (status, page, count, total) =>
      status === 'waiting' && page === 2 && count === 1 ? total + 9 : total,
  });
  const waits = [];
  assert.equal(await supersede(env, f.fetcher, async ms => waits.push(ms)), true);
  assert.deepEqual(waits, [1000]);
  assert.equal(f.listingReads.get('waiting:1'), 2);
  assert.equal(f.listingReads.get('waiting:2'), 2);
  assert.deepEqual(f.cancels, [1100]);
});

test('a transiently inconsistent job count is retried before cancellation', async () => {
  const f = fixture([oldRun(101, 'waiting')], {101: [job('waiting')]}, {
    jobCount: (_id, count, total) => count === 1 ? total + 9 : total,
  });
  const waits = [];
  assert.equal(await supersede(env, f.fetcher, async ms => {
    assert.deepEqual(f.cancels, []);
    waits.push(ms);
  }), true);
  assert.deepEqual(waits, [1000]);
  assert.equal(f.reads.get(101), 2);
  assert.deepEqual(f.cancels, [101]);
});

test('a persistently incomplete run listing blocks approval after bounded retries', async () => {
  const f = fixture([oldRun(101, 'queued')], {101: [job('queued')]}, {
    runCount: (status, _page, _count, total) => status === 'waiting' ? total + 1 : total,
  });
  const waits = [];
  await assert.rejects(supersede(env, f.fetcher, async ms => waits.push(ms)),
    /listing incomplete .*status=waiting, page 1/);
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(f.listingReads.get('waiting:1'), 3);
  assert.deepEqual(f.cancels, []);
});

test('also supersedes a normal release still doing CI before deploy exists', async () => {
  const f = fixture([oldRun(101, 'in_progress')], {101: [{name: 'backend', status: 'in_progress'}]});
  assert.equal(await supersede(env, f.fetcher), true);
  assert.deepEqual(f.cancels, [101]);
});

test('a stale cleanup run never cancels anything and cannot enter the approval gate', async () => {
  const f = fixture([oldRun(101, 'waiting')], {}, {tip: () => older});
  assert.equal(await supersede(env, f.fetcher), false);
  assert.deepEqual(f.cancels, []);
});

test('rechecks main and deploy status immediately before each cancellation', async () => {
  const f = fixture([oldRun(101, 'waiting')], {101: [job('waiting')]}, {tip: n => n === 1 ? sha : older});
  assert.equal(await supersede(env, f.fetcher), false);
  assert.deepEqual(f.cancels, []);
  const g = fixture([oldRun(101, 'waiting')], {}, {jobs: () => [job('in_progress')]});
  assert.equal(await supersede(env, g.fetcher), true);
  assert.deepEqual(g.cancels, []);
});

for (const refusal of [403, 409, 500, 'network-error']) {
  test(`a cancellation refusal (${refusal}) does not stop later candidates or block approval`, async t => {
    const warns = t.mock.method(console, 'warn', () => {});
    const f = fixture([oldRun(101, 'waiting'), oldRun(102, 'waiting')], {
      101: [job('waiting')], 102: [job('waiting')],
    }, {cancelStatuses: {101: refusal}});
    assert.equal(await supersede(env, f.fetcher), true);
    assert.deepEqual(f.cancels, [101, 102]);
    assert.equal(warns.mock.callCount(), 1);
    assert.match(warns.mock.calls[0].arguments[0], /superseded run 101/);
    if (refusal === 409) {
      assert.equal(f.calls.filter(([method, path]) => method === 'GET' && path === '/actions/runs/101/jobs').length, 2);
    }
  });
}

test('main advancing after the last cancellation prevents approval', async () => {
  const f = fixture([oldRun(101, 'waiting')], {101: [job('waiting')]}, {tip: n => n >= 3 ? older : sha});
  assert.equal(await supersede(env, f.fetcher), false);
  assert.deepEqual(f.cancels, [101]);
});

test('an unreadable main tip blocks cleanup and approval', async () => {
  const f = fixture([oldRun(101, 'waiting')], {}, {mainStatus: 500});
  await assert.rejects(supersede(env, f.fetcher), /queue read failed/);
  assert.deepEqual(f.cancels, []);
});

test('a mismatch in the current workflow run blocks cleanup and approval', async () => {
  const f = fixture([oldRun(101, 'waiting')], {}, {own: {...current, head_sha: older}});
  await assert.rejects(supersede(env, f.fetcher), /wrong production release queue context/i);
  assert.deepEqual(f.cancels, []);
});

test('a run finishing between the read and cancellation is not a new-release failure', async () => {
  const f = fixture([oldRun(101, 'waiting')], {101: [job('waiting')]}, {
    cancelStatus: 409, completeDuringCancel: true,
  });
  assert.equal(await supersede(env, f.fetcher), true);
  assert.deepEqual(f.cancels, [101]);
});

test('an incomplete job listing must not be interpreted as an unstarted deployment', async () => {
  const f = fixture([oldRun(101, 'waiting')], {}, {jobsCount: 1});
  await assert.rejects(supersede(env, f.fetcher, async () => {}), /listing incomplete/);
  assert.equal(f.reads.get(101), 3);
  assert.deepEqual(f.cancels, []);
});

test('paginates all candidates; same-head and newer runs are untouched', async () => {
  const runs = Array.from({length: 101}, (_, i) => oldRun(1000 + i, 'waiting', i === 100 ? {} : {head_sha: sha}));
  const f = fixture(runs, {1100: [job('waiting')]});
  assert.equal(await supersede(env, f.fetcher), true);
  assert.deepEqual(f.cancels, [1100]);
});

test('outside the normal main push context there is no API call', async () => {
  for (const override of [{GITHUB_REF: 'refs/heads/staging'}, {GITHUB_EVENT_NAME: 'workflow_dispatch'},
    {GITHUB_REPOSITORY: 'other/repo'}, {GITHUB_WORKFLOW_REF: 'other/workflow'}, {GH_TOKEN: ''}]) {
    await assert.rejects(supersede({...env, ...override}, () => assert.fail('unexpected API call')), /context/);
  }
});

test('the workflow keeps the owner gate and shared production lock; cleanup cannot deploy', () => {
  const yaml = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  const cleanup = yaml.split('\n  production-release-queue:')[1]?.split('\n  deploy:')[0];
  const deploy = yaml.split('\n  deploy:')[1]?.split('\n  railway-staging-cutover:')[0];
  assert.ok(cleanup && deploy);
  assert.match(cleanup, /github.event_name == 'push' && github.ref == 'refs\/heads\/main'/);
  assert.match(cleanup, /actions: write/);
  assert.doesNotMatch(cleanup, /environment:|secrets\.|RAILWAY_.*TOKEN|cancel-in-progress: true/);
  assert.match(cleanup, /needs\.staging-evidence\.outputs\.reuse == 'true'/);
  assert.match(deploy, /needs\.production-release-queue\.outputs\.current == 'true'/);
  assert.match(deploy, /group:.*epic-production-railway-cutover/);
  assert.match(deploy, /queue: max/);
  assert.match(deploy, /environment:.*'production'/);
  assert.match(deploy, /node scripts\/deploy_railway_production\.mjs/);
});
