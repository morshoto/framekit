import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const aggregate = 'Unit / integration tests';
const testJob = job => job.name === aggregate || job.name.startsWith(aggregate + ' (');
const seconds = (a, b) => (Date.parse(b) - Date.parse(a)) / 1000;
const cost = jobs => jobs.reduce((sum, job) => sum + seconds(job.started_at, job.completed_at), 0);

function measure(run) {
  const jobs = run.jobs.filter(job => job.conclusion !== 'skipped');
  const tests = jobs.filter(testJob);
  const ci = jobs.find(job => job.name === 'CI passed');
  const complete = ci?.conclusion === 'success' && tests.some(job => job.name === aggregate)
    && tests.every(job => job.conclusion === 'success')
    && jobs.every(job => seconds(job.started_at, job.completed_at) >= 0)
    && seconds(run.created_at, ci.completed_at) >= 0;
  const excluded = run.event !== 'pull_request' ? 'event'
    : run.head_branch?.startsWith('tagpr-') ? 'release'
    : run.run_attempt !== 1 ? 'retry'
    : run.conclusion !== 'success' ? run.conclusion ?? 'unfinished'
    : !complete ? 'incomplete' : undefined;
  const row = { id: run.id, attempt: run.run_attempt, candidate: run.head_sha, conclusion: run.conclusion,
    excluded, jobs: tests.map(({ id, name, labels, started_at, completed_at, conclusion }) =>
      ({ id, name, labels, started_at, completed_at, conclusion })) };
  if (!complete) return row;
  const start = tests.map(job => job.started_at).sort()[0];
  const end = tests.map(job => job.completed_at).sort().at(-1);
  return { ...row, gateSeconds: seconds(start, end), queueSeconds: seconds(run.created_at, start),
    ciPassedSeconds: seconds(run.created_at, ci.completed_at), testRunnerSeconds: cost(tests), totalRunnerSeconds: cost(jobs) };
}

export function summarizeLatency(attempts) {
  const runs = attempts.map(measure);
  const values = runs.filter(row => !row.excluded).map(row => row.gateSeconds).sort((a,b) => a-b);
  const n = values.length;
  return { sampleSize: n, medianSeconds: n ? (values[Math.floor((n-1)/2)] + values[Math.floor(n/2)]) / 2 : null,
    p95Seconds: values[Math.ceil(.95*n)-1] ?? null, runs };
}

function fetchRun(id) {
  if (!/^\d+$/.test(id)) throw Error('Expected numeric Actions run IDs');
  const endpoint = 'repos/{owner}/{repo}/actions/runs/' + id;
  const request = (...args) => JSON.parse(execFileSync('gh', ['api', ...args], {encoding:'utf8',maxBuffer:16*1024*1024}));
  const {run_attempt} = request(endpoint);
  return Array.from({length:run_attempt}, (_, index) => {
    const attempt = endpoint + '/attempts/' + (index+1);
    return { ...request(attempt), jobs: request(attempt + '/jobs?per_page=100','--paginate','--slurp').flatMap(page => page.jobs) };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ids = [...new Set(process.argv.slice(2))];
  if (!ids.length) throw Error('Usage: node scripts/ci/pr-test-latency.mjs RUN_ID ...');
  console.log(JSON.stringify(summarizeLatency(ids.flatMap(fetchRun)), null, 2));
}
