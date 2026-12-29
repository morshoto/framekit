import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadAll } from 'js-yaml';

const read = path => readFileSync(path, 'utf8');
const packages = loadAll(read('pnpm-lock.yaml')).flatMap(doc => Object.keys(doc.packages ?? {}));

test('GHSA-qxr8-q827-836c excludes affected glob releases on every path', () => {
  assert.deepEqual(packages.filter(key => /^glob@(?:13\.0\.(?:[5-9]|\d{2,})|14\.0\.[0-5])$/.test(key)), []);
});

test('GHSA-wp8c-jm64-5g84 excludes vulnerable parse5 releases', () => {
  assert.deepEqual(packages.filter(key => /^parse5@(?:7\.|8\.0\.|8\.1\.0$)/.test(key)), []);
});

test('CLI toolchain assertions follow pinned workspace versions', () => {
  for (const tool of ['tsx', 'typescript']) {
    const version = JSON.parse(read('package.json')).devDependencies[tool];
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.equal(JSON.parse(read('apps/cli/package.json')).devDependencies[tool], version);
  }
});

test('Swift pilots Intel with the declared Xcode and arm64 target', () => {
  const jobs = loadAll(read('.github/workflows/ci.yml'))[0].jobs;
  assert.equal(jobs.swift['runs-on'], 'macos-26-intel');
  assert.equal(jobs.swift['runs-on'], JSON.parse(read('nix/xcode-version.json')).ci.runner);
  assert.match(read('.github/action/swift/action.yml'), /-target arm64-apple-macos15.0/);
  assert.deepEqual(jobs['ci-passed'].permissions, {contents:'read', actions:'read', checks:'read'});
});

const acquisition = {message:'The job was not acquired by Runner of type hosted even after multiple attempts'};
const stalled = {id:42, name:'Swift type-check', labels:['macos-26'], steps:[], conclusion:'cancelled',
  created_at:'2026-12-01T00:00:00Z', started_at:'2026-12-01T00:00:00Z', completed_at:'2026-12-01T00:20:00Z', annotations:[acquisition]};

test('diagnose only confirmed pre-execution failures and redact arbitrary annotations', async () => {
  const { swiftDiagnostic } = await import('../../../scripts/ci/check-results.mjs');
  const inspect = job => swiftDiagnostic(path => path.includes('/annotations') ? job.annotations : {jobs:[job]}, '1', '2');
  assert.match(inspect(stalled), /Swift type-check.*not acquired by Runner of type hosted/);
  for (const change of [{steps:[{}]}, {annotations:[{message:'secret'}]}, {name:'other'}]) {
    assert.doesNotMatch(inspect({...stalled,...change}), /not acquired|secret/);
  }
  assert.match(swiftDiagnostic(() => {throw Error('private');}, '1','2'), /unavailable/);
});

test('count first attempts by event without treating queue failures as execution', async () => {
  const { summarizeCI } = await import('../../../scripts/ci/actions-timing.mjs');
  const sample = (conclusion, job, event='pull_request') => ({run:{event,conclusion,run_attempt:1}, jobs:[job]});
  const executed = {...stalled, steps:[{}], conclusion:'success', started_at:'2026-12-01T00:01:00Z'};
  const result = summarizeCI([sample('failure',stalled),sample('cancelled',stalled),sample(null,executed),
    sample('success',executed),sample('success',executed,'workflow_dispatch')]);
  assert.deepEqual(result.pull_request, {runs:4, failed:1,cancelled:1,unfinished:1,success:1,other:0,acquisitionFailures:1,
    runners:{'macos-26':{acquisitionFailures:1, executed:1, queueSeconds:[60,60], executionSeconds:[1140,1140]}}});
  assert.equal(result.workflow_dispatch.runs,1);
  assert.throws(() => summarizeCI([{run:{run_attempt:2},jobs:[]}]));
});

test('release timings separate blocked inputs, rerun gaps and copied jobs', async () => {
  const { releaseAttempts } = await import('../../../scripts/ci/actions-timing.mjs');
  const attempt = (n,start,jobs) => ({run:{id:1,run_attempt:n,run_started_at:start,conclusion:'failure'},jobs});
  const blocked = {...stalled,name:'Resolve release target',steps:[{}],conclusion:'failure'};
  const rows = releaseAttempts([attempt(1,stalled.created_at,[blocked]),
    attempt(2,'2026-12-01T00:22:00Z',[blocked,{...stalled,created_at:'2026-12-01T00:22:01Z',completed_at:'2026-12-01T00:37:01Z'}])]);
  assert.equal(rows[0].category,'blocked');
  assert.equal(rows[1].rerunGapSeconds,120);
  assert.equal(rows[1].stages.length,1);
  assert.equal(rows[1].stages[0].queueSeconds,900);
  assert.equal(rows[1].stages[0].executionSeconds,null);
});
