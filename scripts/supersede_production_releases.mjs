import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repo = 'rahulshahepic/epic-stocks';
const workflow = '.github/workflows/deploy.yml';
const active = ['requested', 'queued', 'pending', 'waiting', 'in_progress'];
const unstarted = new Set(['waiting', 'pending', 'queued', 'requested']);
const shaPattern = /^[0-9a-f]{40}$/;
const listRetryDelays = [1000, 2000];
class IncompleteListing extends Error {}
const validId = id => Number.isSafeInteger(id) && id > 0;

// Called only by a tested main-push job, outside the production environment.
// The actual deployment retains its approval gate and the shared cutover lock.
export async function supersede(env, fetcher = fetch, wait = delay) {
  const sha = env.GITHUB_SHA || '', runId = Number(env.GITHUB_RUN_ID);
  if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_WORKFLOW_REF !== `${repo}/${workflow}@refs/heads/main` ||
      !shaPattern.test(sha) || !validId(runId) || !env.GH_TOKEN) {
    throw new Error('Wrong production release queue context.');
  }
  const call = (path, method = 'GET') => fetcher(`https://api.github.com/repos/${repo}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28' },
  });
  const get = async path => {
    const res = await call(path);
    if (!res.ok) throw new Error(`GitHub queue read failed (HTTP ${res.status}).`);
    return res.json();
  };
  const listOnce = async (path, field) => {
    const found = [];
    for (let page = 1; page <= 10; page++) {
      const data = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(data[field]) || !Number.isSafeInteger(data.total_count) ||
          data.total_count < 0 || data.total_count > 1000) {
        throw new IncompleteListing(`GitHub queue listing incomplete (${path}, page ${page}).`);
      }
      found.push(...data[field]);
      if (found.length === data.total_count) return found;
      if (found.length > data.total_count || data[field].length < 100) throw new IncompleteListing(`GitHub queue listing incomplete (${path}, page ${page}).`);
    }
    throw new IncompleteListing(`GitHub queue listing exceeded the page limit (${path}).`);
  };
  const list = async (path, field) => {
    for (const ms of listRetryDelays) {
      try {
        return await listOnce(path, field);
      } catch (error) {
        if (!(error instanceof IncompleteListing)) throw error;
        await wait(ms);
      }
    }
    return listOnce(path, field);
  };
  const isCurrent = async () => {
    const ref = await get('/git/ref/heads/main');
    if (!shaPattern.test(ref?.object?.sha || '')) throw new Error('GitHub main tip unavailable.');
    return ref.object.sha === sha;
  };
  const normalPush = run => run?.event === 'push' && run.head_branch === 'main' &&
    run.head_repository?.full_name === repo && [workflow, `${workflow}@refs/heads/main`].includes(run.path) &&
    shaPattern.test(run.head_sha || '') && validId(run.id) && validId(run.workflow_id) && validId(run.run_number);

  if (!await isCurrent()) return false;
  const own = await get(`/actions/runs/${runId}`);
  if (!normalPush(own) || own.id !== runId || own.head_sha !== sha) throw new Error('Wrong production release queue context.');
  const superseded = run => normalPush(run) && run.workflow_id === own.workflow_id &&
    run.id !== runId && run.run_number < own.run_number && run.head_sha !== sha && active.includes(run.status);
  const ids = new Set();
  for (const status of active) {
    const runs = await list(`/actions/runs?branch=main&event=push&status=${status}`, 'workflow_runs');
    for (const run of runs) if (superseded(run)) ids.add(run.id);
  }
  const deployNotStarted = async id => {
    const jobs = await list(`/actions/runs/${id}/jobs?filter=latest`, 'jobs');
    // A run doing only pre-deploy checks may not have a deploy job yet. Never
    // cancel a run once its deploy has started OR completed (including recording).
    return jobs.filter(j => j.name === 'deploy').every(j => unstarted.has(j.status) &&
      (j.steps == null || (Array.isArray(j.steps) && j.steps.every(s => unstarted.has(s.status)))));
  };

  for (const id of ids) {
    const run = await get(`/actions/runs/${id}`);
    if (!superseded(run) || !await deployNotStarted(id)) continue;
    if (!await isCurrent()) return false;
    // If approval races the cancellation of an unstarted older job, its own
    // exact-main check refuses the superseded SHA before any Railway mutation.
    let result;
    try {
      result = await call(`/actions/runs/${id}/cancel`, 'POST');
    } catch {
      console.warn(`::warning::Could not confirm cancellation of superseded run ${id} (request failed).`);
      continue;
    }
    if (result.status === 409) {
      const now = await get(`/actions/runs/${id}`);
      if (!superseded(now) || !await deployNotStarted(id)) continue;
    }
    if (result.status !== 202) {
      console.warn(`::warning::Could not cancel superseded run ${id} (HTTP ${result.status}).`);
      continue;
    }
    console.log(`Cancelled superseded production release run ${id}.`);
  }
  return isCurrent();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const current = await supersede(process.env);
    appendFileSync(process.env.GITHUB_OUTPUT, `current=${current}\n`);
    if (!current) console.log('Main has advanced; this run will not request production approval.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
