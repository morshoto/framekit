import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function api(path) {
  return JSON.parse(execFileSync('gh', ['api', 'repos/{owner}/{repo}/' + path], {
    encoding:'utf8', stdio:'pipe', timeout:15000, maxBuffer:8 * 1024 * 1024,
  }));
}

export function acquisition(job) {
  return job.steps?.length === 0 && ['failure','cancelled','timed_out'].includes(job.conclusion)
    && job.annotations?.some(a => a.message?.includes('not acquired by Runner of type hosted'));
}

const seconds = (from,to) => (Date.parse(to) - Date.parse(from)) / 1000;
function timing(job) {
  const waiting = acquisition(job);
  return {name:job.name, conclusion:job.conclusion,
    queueSeconds:waiting ? seconds(job.created_at,job.completed_at) : job.steps?.length ? seconds(job.created_at,job.started_at) : null,
    executionSeconds:job.steps?.length ? seconds(job.started_at,job.completed_at) : null};
}

function percentiles(values) {
  const sorted = values.filter(n => Number.isFinite(n) && n >= 0).sort((a,b) => a-b);
  return [0.5,0.95].map(p => sorted[Math.ceil(sorted.length*p)-1] ?? null);
}

export function summarizeCI(samples) {
  const events = {};
  for (const {run,jobs} of samples) {
    if (run.run_attempt !== 1) throw Error('Expected first attempt');
    const stats = events[run.event] ??= {runs:0,failed:0,cancelled:0,unfinished:0,success:0,other:0,acquisitionFailures:0,runners:{}};
    stats.runs++;
    if (!run.conclusion) stats.unfinished++;
    else if (run.conclusion === 'cancelled') stats.cancelled++;
    else if (run.conclusion === 'failure') stats.failed++;
    else if (run.conclusion === 'success') stats.success++;
    else stats.other++;
    const job = jobs.find(j => j.name === 'Swift type-check');
    if (!job) continue;
    const runner = stats.runners[job.labels.join(',')] ??= {acquisitionFailures:0,executed:0,queueSeconds:[],executionSeconds:[]};
    if (acquisition(job)) {
      stats.acquisitionFailures++;
      runner.acquisitionFailures++;
    }
    if (!run.conclusion || run.conclusion === 'cancelled' || !job.steps?.length || !job.completed_at) continue;
    runner.executed++;
    const stage = timing(job);
    runner.queueSeconds.push(stage.queueSeconds);
    runner.executionSeconds.push(stage.executionSeconds);
  }
  for (const stats of Object.values(events)) for (const runner of Object.values(stats.runners)) {
    runner.queueSeconds = percentiles(runner.queueSeconds);
    runner.executionSeconds = percentiles(runner.executionSeconds);
  }
  return events;
}

export function releaseAttempts(samples) {
  let end;
  return samples.map(({run,jobs},index) => {
    if (run.id !== samples[0].run.id || run.run_attempt !== index+1) throw Error('Expected consecutive attempts of one release');
    // GitHub copies prior successful jobs into failed-job reruns.
    const current = jobs.filter(j => j.conclusion !== 'skipped' && Date.parse(j.completed_at) >= Date.parse(run.run_started_at));
    const rerunGapSeconds = end ? seconds(end,run.run_started_at) : null;
    end = run.updated_at ?? current.map(j => j.completed_at).sort().at(-1);
    const blocked = current.some(j => ['Resolve release target','reject-untrusted'].includes(j.name) && j.conclusion === 'failure');
    return {id:run.id,attempt:run.run_attempt,category:blocked ? 'blocked' : run.conclusion ?? 'unfinished',
      rerunGapSeconds, stages:current.map(timing)};
  });
}

function collect(run,number) {
  const path = 'actions/runs/' + run.id + '/attempts/' + number;
  const attempt = run.run_attempt === 1 ? run : api(path);
  const {jobs,total_count} = api(path + '/jobs?per_page=100');
  if (total_count !== jobs.length) throw Error('Incomplete job list');
  for (const job of jobs) {
    if (!job.steps?.length && ['failure','cancelled','timed_out'].includes(job.conclusion))
      job.annotations = api('check-runs/' + job.id + '/annotations');
  }
  return {run:attempt,jobs};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [workflow,...ids] = process.argv.slice(2);
  if (workflow === 'ci' && !ids.length) {
    const runs = api('actions/workflows/ci.yml/runs?per_page=100').workflow_runs;
    if (runs.length !== 100) throw Error('Expected 100 CI runs');
    console.log(JSON.stringify({ids:runs.map(r => r.id),events:summarizeCI(runs.map(r => collect(r,1)))},null,2));
  } else if (workflow === 'release' && ids.length && ids.every(id => /^\d+$/.test(id))) {
    for (const id of ids) {
      const run = api('actions/runs/' + id);
      if (run.path !== '.github/workflows/release.yml') throw Error('Expected Release workflow');
      console.log(JSON.stringify(releaseAttempts(Array.from({length:run.run_attempt},(_,i) => collect(run,i+1)))));
    }
  } else throw Error('Use ci or release RUN_ID ...');
}
