import assert from 'node:assert/strict';
import test from 'node:test';
import { partition, verifyReports, compareReference } from '../../../scripts/ci/test-shards.mjs';

const files = ['a','b','c','d','e'];
const weights = { a: 100, b: 60, c: 20, d: 20 };
const plan = partition(files, weights, 2);
const context = { runId: '70', attempt: '1', candidateSha: 'candidate', testedSha: 'merge', nodeVersion: '22', platform: 'linux' };
const counts = n => ({ tests:n, passed:n, failed:0, cancelled:0, skipped:0, todo:0, topLevel:n, suites:0 });
const reports = plan.map((selectedFiles, i) => ({
  index: i + 1,
  metadata: { ...context, suite: 'all', repositoryRoot:'/repo', selectedFiles },
  summary: { success: true, counts: counts(selectedFiles.length), skips: [], matchedTests: selectedFiles.length,
    completions: selectedFiles.map(file => ({ file:'/repo/' + file, success:true, counts:counts(1) })) },
}));
const verify = (items, expected = plan, rules = []) => verifyReports(expected, items, context, rules);

test('measured longest files go first, unseen files use a median and ties are stable', () => {
  assert.deepEqual(plan, [['a', 'c'], ['b', 'd', 'e']]);
  assert.deepEqual(partition(files.toReversed(), weights, 2), plan);
  assert.deepEqual(partition(['a','b','c'], {}, 2), [['a','c'], ['b']]);
  for (const n of [0, -1, 6, 2.5]) assert.throws(() => partition(files, weights, n));
  assert.throws(() => partition(['a','a'], {}, 1));
  assert.throws(() => partition(files, { a: -5 }, 2));
});

test('reject missing, duplicate, cancelled, failed, mistargeted, stale and inconsistent reports', () => {
  assert.deepEqual(verify(reports).counts, counts(5));
  for (const mutate of [
    rows => rows.pop(), rows => rows.push(rows[0]), rows => rows[0].index++,
    rows => rows[0].metadata.testedSha = 'other', rows => rows[0].metadata.candidateSha = 'other',
    rows => rows[0].metadata.runId = 'other', rows => rows[0].metadata.attempt = '2',
    rows => rows[0].metadata.selectedFiles = [], rows => rows[0].metadata.selectedFiles.push('a'),
    rows => rows[0].summary.success = false, rows => rows[0].summary.counts.cancelled++,
    rows => rows[0].summary.counts.failed++, rows => rows[0].summary.matchedTests--,
    rows => rows[0].summary.completions.pop(), rows => rows[0].summary.completions[1].file = '/repo/a',
    rows => rows[0].summary.completions[0].counts.tests++, rows => rows[0].summary.completions[0].success = false,
    rows => rows[0].summary.completions[0].file = '/another/a', rows => rows[0].summary.skips.push({}),
  ]) {
    const rows = structuredClone(reports);
    mutate(rows);
    assert.throws(() => verify(rows), String(mutate));
  }
  assert.throws(() => verify(reports, [[], files]));
  assert.throws(() => verify(reports, [['a','b'], ['a','d','e']]));
});

test('skip policy comes from the checkout and reference must match each file', () => {
  const rows = structuredClone(reports);
  const skip = { file:'/repo/a', name:'macOS only', reason:'requires SDK' };
  rows[0].summary.skips.push(skip);
  for (const target of [rows[0].summary, rows[0].summary.completions[0]]) {
    target.counts.skipped++;
    target.counts.passed--;
  }
  assert.throws(() => verify(rows));
  const result = verify(rows, plan, [{ ...skip, file:'a', platforms:['linux'] }]);
  assert.equal(result.counts.skipped, 1);
  compareReference(result, structuredClone(result));
  assert.throws(() => compareReference(result, verify(reports)));
  const swapped = structuredClone(result);
  swapped.completions.reverse();
  swapped.completions[0].counts.tests++;
  assert.throws(() => compareReference(result, swapped));
});

test('weight refresh uses measured process wall time from one run only', async () => {
  const { calibrate } = await import('../../../scripts/ci/test-weights.mjs');
  const base = { runId:'123', attempt:'1', testedSha:'a'.repeat(40), runner:{ os:'Linux', arch:'X64' },
    nodeVersion:'22', phase:'all', files:[{ file:'tests/a.test.ts', elapsedMs:10.4, summedCaseMs:800 }] };
  const next = { ...base, files:[{ file:'tests/b.test.ts', elapsedMs:null, summedCaseMs:200 }] };
  assert.deepEqual(calibrate([base,next]).weights, { 'tests/a.test.ts':11 });
  assert.throws(() => calibrate([base,base]));
  assert.throws(() => calibrate([base,{ ...next, attempt:'2' }]));
  assert.throws(() => calibrate([next]));
});

test('every worker and reconciliation gate is mandatory before CI passed', async () => {
  const { load } = await import('js-yaml');
  const { readFile } = await import('node:fs/promises');
  const { requiredJobs, evaluateResults } = await import('../../../scripts/ci/check-results.mjs');
  const jobs = load(await readFile('.github/workflows/ci.yml','utf8')).jobs;
  const shards = jobs['test-shards'];
  assert.equal(shards.strategy['fail-fast'], false);
  assert.equal(shards['continue-on-error'], undefined);
  const worker = shards.steps.find(step => step.uses === './.github/action/test-shard');
  assert.equal(worker.with.index, '${{ matrix.index }}');
  assert.equal(worker.with.count, '${{ strategy.job-total }}');
  const aggregate = jobs.test;
  const gate = aggregate.steps.find(step => step.uses === './.github/action/test-aggregate');
  const n = Number(gate.with.count);
  assert.equal(n, 6);
  assert.deepEqual(shards.strategy.matrix.index, Array.from({length:n}, (_, i) => i + 1));
  assert.equal(aggregate.needs, 'test-shards');
  assert.equal(aggregate.if, 'always()');
  assert.equal(gate.with.result, '${{ needs.test-shards.result }}');
  for (const key of ['test-shards', 'test']) {
    assert(requiredJobs.includes(key) && jobs['ci-passed'].needs.includes(key));
    for (const result of ['cancelled','failure','skipped',undefined]) {
      assert(evaluateResults({[key]:{result}}).some(error => error.startsWith(key + ':')));
    }
  }
});

test('split slow test files are reviewed in the manifest with positive measured weights', async () => {
  const { loadTestSuiteManifest, selectTestFiles } = await import('../../../scripts/test-suites.mjs');
  const { readFile } = await import('node:fs/promises');
  const manifest = await loadTestSuiteManifest();
  const all = new Set(selectTestFiles(manifest, 'all'));
  const expectedSplits = [
    'tests/workflows/rough-cut/review-feedback-decoded.test.ts',
    'tests/distribution/package-distribution-media.test.ts',
    'tests/distribution/package-distribution-install.test.ts',
    'tests/tooling/native-qa/run-store-publisher.test.ts',
    'tests/tooling/native-qa/run-store-inspection.test.ts',
    'tests/adapters/headless/headless-renderer-audio-layers.test.ts',
  ];
  for (const file of expectedSplits) {
    assert.ok(all.has(file), `${file} should be in reviewed 'all' suite`);
    const entry = manifest.tests.find(item => item.path === file);
    assert.equal(entry?.reviewed, true, `${file} should be reviewed`);
  }
  const { runId, testedSha, weights } = JSON.parse(await readFile('scripts/ci/test-weights.json', 'utf8'));
  assert.match(String(runId), /^\d+$/);
  assert.match(String(testedSha), /^[a-f0-9]{40}$/);
  for (const file of [
    'tests/workflows/rough-cut/review-feedback.test.ts',
    'tests/distribution/package-distribution.test.ts',
    'tests/tooling/native-qa/run-store.test.ts',
    'tests/adapters/headless/headless-renderer.test.ts',
    ...expectedSplits,
  ]) {
    assert.ok(Number.isFinite(weights[file]) && weights[file] > 0, `${file} weight (${weights[file]}) should be positive`);
  }
});

test('pack lock serializes processes with different TMPDIR values against the same checkout', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dirA = await mkdtemp(join(tmpdir(), 'pack-lock-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'pack-lock-b-'));
  const targetRepo = join(dirA, 'checkout');
  try {
    const script = `
      import { withPackLock } from './tests/distribution/package-artifact-helper.ts';
      await withPackLock(async () => {
        console.log('enter:' + process.env.WORKER_ID + ':' + Date.now());
        await new Promise(r => setTimeout(r, 250));
        console.log('exit:' + process.env.WORKER_ID + ':' + Date.now());
      }, process.env.TARGET_REPO);
    `;
    const runChild = (id, tmp) => new Promise((resolve, reject) => {
      let out = '';
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        env: { ...process.env, TMPDIR: tmp, WORKER_ID: id, TARGET_REPO: targetRepo },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { out += d.toString(); });
      child.once('exit', code => code === 0 ? resolve(out) : reject(new Error(out)));
    });
    const [outA, outB] = await Promise.all([runChild('A', dirA), runChild('B', dirB)]);
    const parse = out => ({
      enter: Number(out.match(/enter:\w+:(\d+)/)[1]),
      exit: Number(out.match(/exit:\w+:(\d+)/)[1]),
    });
    const a = parse(outA), b = parse(outB);
    assert.ok(a.exit <= b.enter || b.exit <= a.enter, `intervals overlapped: A=${JSON.stringify(a)} B=${JSON.stringify(b)}`);
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test('pack lock never evicts an aged live owner and recovers dead owners safely', async () => {
  const { createHash } = await import('node:crypto');
  const { mkdir, mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { withPackLock } = await import('../../../tests/distribution/package-artifact-helper.ts');
  const repo = await mkdtemp(join('/tmp', 'pack-lock-ownership-'));
  const lockDir = join('/tmp', `framekit-npm-pack-${createHash('sha256').update(repo).digest('hex').slice(0, 12)}.lock`);
  try {
    // 1. Aged live owner must never be evicted.
    await mkdir(lockDir);
    const liveOwner = { pid: process.pid, token: 'live-aged-token', startedAt: Date.now() - 200_000 };
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify(liveOwner));
    await assert.rejects(
      withPackLock(async () => {}, repo, { timeoutMs: 250 }),
      /EEXIST|timed out/i,
    );
    assert.deepEqual(JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8')), liveOwner);
    await rm(lockDir, { recursive: true, force: true });

    // 2. Dead owner is safely evicted.
    await mkdir(lockDir);
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 999_999_999, token: 'dead-token', startedAt: Date.now() }));
    let entered = false;
    await withPackLock(async () => { entered = true; }, repo, { timeoutMs: 2000 });
    assert.equal(entered, true);

    // 3. Three-contender barrier schedule: A pauses after reading dead owner, B reclaims and enters,
    //    then A resumes while C also contends. Neither A nor C may enter until B exits.
    await mkdir(lockDir);
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 999_999_999, token: 'dead-3way', startedAt: Date.now() }));
    const events = [];
    let markAReadDead, markBEntered, releaseA, releaseB;
    const aReadDead = new Promise(r => { markAReadDead = r; });
    const bEntered = new Promise(r => { markBEntered = r; });
    const allowAResume = new Promise(r => { releaseA = r; });
    const allowBExit = new Promise(r => { releaseB = r; });
    let active = 0, maxActive = 0;
    const runContender = (name, opts, onEnter, waitGate) => withPackLock(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      events.push(`enter:${name}`);
      if (onEnter) onEnter();
      if (waitGate) await waitGate;
      await new Promise(r => setTimeout(r, 20));
      events.push(`exit:${name}`);
      active--;
    }, repo, opts);

    let pausedOnce = false;
    const pA = runContender('A', {
      timeoutMs: 5000,
      onBeforeRecover: async () => {
        if (!pausedOnce) {
          pausedOnce = true;
          markAReadDead();
          await allowAResume;
        }
      },
    });
    await aReadDead;
    const pB = runContender('B', { timeoutMs: 5000 }, markBEntered, allowBExit);
    await bEntered;
    releaseA();
    const pC = runContender('C', { timeoutMs: 5000 });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(active, 1, `expected only B active, saw events=${JSON.stringify(events)}`);
    releaseB();
    await Promise.all([pA, pB, pC]);
    assert.equal(maxActive, 1, `concurrent entry detected: ${JSON.stringify(events)}`);
  } finally {
    await rm(lockDir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});
