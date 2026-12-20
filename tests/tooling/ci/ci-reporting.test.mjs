import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { prepareTestReport, writeTestSummary } from '../../../scripts/ci/test-reports.mjs';

for (const failing of [false, true]) {
  test(`retains totals, JUnit and provenance for ${failing ? 'failing' : 'passing'} tests`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ci-reports-'));
    try {
      const fixture = join(dir, 'fixture.test.mjs');
      await writeFile(fixture, `import test from 'node:test';\ntest('case',()=>{${failing ? "throw new Error('expected fixture failure')" : ''}});\ntest.skip('unavailable',()=>{});`);
      const args = await prepareTestReport(dir, 'fixture', { suite: 'all', testedSha: 'merge-sha', candidateSha: 'head-sha', selectedFiles: ['fixture.test.mjs'] });
      const env = { ...process.env, NODE_OPTIONS: '' };
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, [...args, '--test', fixture], { encoding: 'utf8', env });
      assert.equal(child.status, failing ? 1 : 0, child.stderr);
      const summary = JSON.parse(await readFile(join(dir, 'fixture.json'), 'utf8'));
      assert.equal(summary.counts.tests, 2);
      assert.equal(summary.counts.skipped, 1);
      assert.equal(summary.counts.failed, failing ? 1 : 0);
      assert.equal(summary.success, !failing);
      assert.match(await readFile(join(dir, 'fixture.xml'), 'utf8'), /<testsuites/);
      const meta = JSON.parse(await readFile(join(dir, 'fixture-metadata.json'), 'utf8'));
      assert.equal(meta.testedSha, 'merge-sha');
      assert.equal(meta.candidateSha, 'head-sha');
      assert.deepEqual(meta.selectedFiles, ['fixture.test.mjs']);
      assert.equal(meta.nodeVersion, process.versions.node);
      const stepSummary = join(dir, 'step-summary.md');
      await writeTestSummary(dir, stepSummary);
      const markdown = await readFile(stepSummary, 'utf8');
      assert.match(markdown, /merge-sha/);
      assert.match(markdown, /head-sha/);
      assert.match(markdown, /fixture/);
      assert.match(markdown, failing ? /failed/ : /passed/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test('reports an interrupted phase as incomplete without inventing totals', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-reports-'));
  try {
    await prepareTestReport(dir, 'interrupted', { suite: 'all', testedSha: 'sha', selectedFiles: ['one.test.mjs'] });
    const summary = join(dir, 'summary.md');
    await writeTestSummary(dir, summary);
    assert.match(await readFile(summary, 'utf8'), /incomplete/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('keeps all phase rows together before commit provenance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-reports-'));
  try {
    for (const phase of ['a', 'b']) {
      await prepareTestReport(dir, phase, { suite: 'all', testedSha: 'sha', selectedFiles: [] });
      await writeFile(join(dir, `${phase}.json`), JSON.stringify({ success: true, counts: { passed: 1, failed: 0, skipped: 0 }, duration_ms: 1 }));
    }
    const summary = join(dir, 'summary.md');
    await writeTestSummary(dir, summary);
    const markdown = await readFile(summary, 'utf8');
    assert.ok(markdown.indexOf('| b / all') < markdown.indexOf('Tested commit'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('summarizes actual Docs totals and failure status', async () => {
  const { writeVitestSummary } = await import('../../../scripts/ci/test-reports.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'ci-reports-'));
  try {
    const report = join(dir, 'docs.json');
    const summary = join(dir, 'summary.md');
    await writeFile(report, JSON.stringify({ numTotalTests: 8, numPassedTests: 6, numFailedTests: 1, numPendingTests: 1, success: false }));
    await writeVitestSummary(report, summary);
    const markdown = await readFile(summary, 'utf8');
    assert.match(markdown, /8 tests/);
    assert.match(markdown, /6 passed/);
    assert.match(markdown, /1 failed/);
    assert.match(markdown, /1 skipped/);
    assert.match(markdown, /failed/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('FFmpeg setup verifies cached pairs and retries cold installs without trusting missing probes', async () => {
  const { load } = await import('js-yaml');
  const action = load(await readFile('.github/action/setup-ffmpeg/action.yml', 'utf8'));
  const cacheStep = action.runs.steps.find(step => step.uses?.startsWith('actions/cache@'));
  assert.ok(cacheStep, 'setup-ffmpeg should cache provisioned FFmpeg binaries');
  assert.ok(cacheStep.with?.path?.includes('ffmpeg'));
  const provision = action.runs.steps.find(step => step.id === 'provision');
  assert.ok(provision?.run, 'setup-ffmpeg should define a provision step');
  const script = provision.run;
  const exercise = (installed, haveProbe) => spawnSync('bash', ['-eu', '-c', `
    refreshed=false
    ready=${installed}
    RUNNER_TEMP=$(mktemp -d)
    HOME="$RUNNER_TEMP/home"
    mkdir -p "$HOME"
    GITHUB_PATH="$RUNNER_TEMP/path"
    GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary"
    touch "$GITHUB_PATH" "$GITHUB_STEP_SUMMARY"
    ffmpeg() { [[ $ready == 1 ]]; }
    ffprobe() { [[ $ready == 1 && ${haveProbe} == 1 ]]; }
    uname() { echo Darwin; }
    sudo() {
      echo "$*"
      if [[ $2 == update ]]; then refreshed=true; return 0; fi
      [[ $refreshed == true ]] || return 1
      ready=1
    }
    ${script}
    rm -rf "$RUNNER_TEMP"
  `], { encoding: 'utf8' });
  const warm = exercise(1, 1), cold = exercise(0, 1);
  assert.equal(warm.status, 0, warm.stderr);
  assert.doesNotMatch(warm.stdout, /apt-get/);
  assert.equal(cold.status, 0, cold.stderr);
  assert.match(cold.stdout, /apt-get update/);
  assert.equal(cold.stdout.match(/apt-get install/g)?.length, 2);
  assert.notEqual(exercise(1, 0).status, 0);

  // Real executable stubs (no shell functions) verify that broken cached wrappers
  // are discarded before PATH/GITHUB_PATH lookup and do not shadow apt-installed tools.
  const brokenCacheResult = spawnSync('bash', ['-eu', '-c', `
    RUNNER_TEMP=$(mktemp -d)
    HOME="$RUNNER_TEMP/home"
    SYS_BIN="$RUNNER_TEMP/sys-bin"
    CLEAN_BIN="$RUNNER_TEMP/clean-bin"
    GITHUB_PATH="$RUNNER_TEMP/path"
    GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary"
    mkdir -p "$HOME/.cache/framekit/ffmpeg/bin" "$SYS_BIN" "$CLEAN_BIN"
    touch "$GITHUB_PATH" "$GITHUB_STEP_SUMMARY"
    for cmd in bash env date rm mkdir chmod uname cat dirname basename awk sort grep test; do
      target=$(command -v "$cmd" || true)
      if [[ -n "$target" ]]; then ln -s "$target" "$CLEAN_BIN/$cmd"; fi
    done
    printf '#!/usr/bin/env bash\nexit 1\n' > "$HOME/.cache/framekit/ffmpeg/bin/ffmpeg"
    printf '#!/usr/bin/env bash\nexit 1\n' > "$HOME/.cache/framekit/ffmpeg/bin/ffprobe"
    chmod +x "$HOME/.cache/framekit/ffmpeg/bin/ffmpeg" "$HOME/.cache/framekit/ffmpeg/bin/ffprobe"
    sudo() {
      echo "$*"
      if [[ $2 == install ]]; then
        printf '#!/usr/bin/env bash\necho system-ffmpeg\n' > "$SYS_BIN/ffmpeg"
        printf '#!/usr/bin/env bash\necho system-ffprobe\n' > "$SYS_BIN/ffprobe"
        chmod +x "$SYS_BIN/ffmpeg" "$SYS_BIN/ffprobe"
      fi
    }
    uname() { echo Darwin; }
    PATH="$SYS_BIN:$CLEAN_BIN"
    ${script}
    test ! -e "$HOME/.cache/framekit/ffmpeg"
    ! grep -q "framekit/ffmpeg" "$GITHUB_PATH"
    rm -rf "$RUNNER_TEMP"
  `], { encoding: 'utf8' });
  assert.equal(brokenCacheResult.status, 0, brokenCacheResult.stderr);
  assert.match(brokenCacheResult.stdout, /apt-get install/);
});

test('shard coverage retains process maps and rejects incomplete, stale or damaged inputs', async t => {
  const { mkdir } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { brotliCompressSync, brotliDecompressSync, gzipSync } = await import('node:zlib');
  const { pathToFileURL } = await import('node:url');
  const { pack, merge, compare } = await import('../../../scripts/ci/shard-coverage.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'coverage-shards-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'test-results'), v8 = join(input, 'v8');
  const context = { root: process.cwd(), sha: 'a'.repeat(40), run: '123', attempt: '1', artifacts: dir };
  const testFile = 'packages/runtime/test/project-store.test.ts';
  const code = pathToFileURL(join(process.cwd(), 'packages/runtime/src/index.ts')).href;
  const urls = [code, pathToFileURL(join(process.cwd(), testFile)).href, 'node:fs'];
  const raw = { result: urls.map(url => ({ url, functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: 10, count: 1 }], isBlockCoverage: true }] })),
    'source-map-cache': { [code]: { data: { version: 3 } } } };
  await mkdir(v8, { recursive: true });
  const metadata = { selectedFiles: [testFile], testedSha: context.sha, nodeVersion: process.versions.node, repositoryRoot: context.root };
  await writeFile(join(input, 'all-metadata.json'), JSON.stringify(metadata));
  await assert.rejects(pack(1, 1, context), /COVERAGE/);
  const file = join(v8, 'coverage-1-123-0.json');
  await writeFile(file, JSON.stringify({ ...raw, result: raw.result.slice(0, 1) }));
  await assert.rejects(pack(1, 1, context), /COVERAGE/);
  await writeFile(file, JSON.stringify({ ...raw, result: [...raw.result, { url: code, functions: null }] }));
  await assert.rejects(pack(1, 1, context), /COVERAGE_INVALID: invalid V8 script/);
  // Repeat a realistic source map beyond the 32 KiB DEFLATE window while
  // keeping distinct script IDs, counters, metadata and duplicate URLs.
  const mapping = Array.from({ length: 2048 }, (_, i) => createHash('sha256').update(String(i)).digest('base64')).join('');
  raw['source-map-cache'][code].data.mappings = mapping;
  const expected = [];
  for (let i = 0; i < 4; i++) {
    const script = structuredClone(raw.result[0]);
    script.scriptId = String(i);
    script.functions[0].ranges[0].count = i;
    const record = { ...raw, timestamp: i / 3, result: [script, ...raw.result] };
    await writeFile(join(v8, 'coverage-1-123-' + i + '.json'), JSON.stringify(record));
    expected.push({ ...record, result: [script, raw.result[0]] });
  }
  await pack(1, 1, context);
  const shard = join(dir, 'shards/deterministic-shard-123-1-1');
  await mkdir(shard, { recursive: true });
  const payload = join(shard, 'raw-coverage.json.br');
  for (const name of ['coverage-manifest.json', 'all-metadata.json', 'raw-coverage.json.br'])
    await writeFile(join(shard, name), await readFile(join(input, name)));
  await rm(v8, { recursive: true });
  await assert.rejects(merge(2, context), /COVERAGE/);
  await assert.rejects(merge(1, { ...context, sha: 'b'.repeat(40) }), /COVERAGE/);
  const bytes = await readFile(payload);
  const lines = expected.map(report => JSON.stringify(report) + '\n').join('');
  assert.equal(brotliDecompressSync(bytes).toString(), lines);
  assert.ok(bytes.length < gzipSync(lines, { level: 1 }).length / 2);
  assert.ok((await readFile('.github/action/test-shard/action.yml', 'utf8')).includes('artifacts/test-results/*.br'));
  await writeFile(payload, bytes.subarray(0, 8));
  await assert.rejects(merge(1, context), /COVERAGE/);
  const manifest = join(shard, 'coverage-manifest.json');
  const original = JSON.parse(await readFile(manifest, 'utf8'));
  // An incomplete payload or a changed count must fail even when the
  // compressed checksum was regenerated for that transfer.
  for (const altered of [lines.slice(0, lines.indexOf('\n') + 1), lines.replace('"count":0', '"count":9')]) {
    const compressed = brotliCompressSync(altered);
    await writeFile(payload, compressed);
    await writeFile(manifest, JSON.stringify({ ...original, sha256: createHash('sha256').update(compressed).digest('hex') }));
    await assert.rejects(merge(1, context), /COVERAGE/);
    await rm(v8, { recursive: true, force: true });
  }
  const malformed = lines.replace('"functions":[', '"functions":null,"ignored":[');
  const encoded = brotliCompressSync(malformed);
  await writeFile(payload, encoded);
  await writeFile(manifest, JSON.stringify({ ...original, sha256: createHash('sha256').update(encoded).digest('hex'),
    rawSha256: createHash('sha256').update(malformed).digest('hex') }));
  await assert.rejects(merge(1, context), /COVERAGE_INVALID: invalid V8 script/);
  await rm(v8, { recursive: true, force: true });
  await writeFile(payload, bytes);
  await writeFile(manifest, JSON.stringify(original));
  await merge(1, context);
  for (const [index, report] of expected.entries())
    assert.deepEqual(JSON.parse(await readFile(join(v8, 'shard-1-' + index + '.json'), 'utf8')), report);
  await rm(v8, { recursive: true, force: true });
  const shard2 = join(dir, 'shards/deterministic-shard-123-1-2');
  await mkdir(shard2, { recursive: true });
  await writeFile(join(shard2, 'all-metadata.json'), JSON.stringify(metadata));
  await writeFile(join(shard2, 'raw-coverage.json.br'), bytes);
  await writeFile(join(shard2, 'coverage-manifest.json'), JSON.stringify({
    ...original,
    id: { ...original.id, index: 2, count: 2 },
  }));
  await writeFile(manifest, JSON.stringify({ ...original, id: { ...original.id, index: 1, count: 2 } }));
  await merge(2, context);
  for (const [index, report] of expected.entries()) {
    assert.deepEqual(JSON.parse(await readFile(join(v8, 'shard-1-' + index + '.json'), 'utf8')), report);
    assert.deepEqual(JSON.parse(await readFile(join(v8, 'shard-2-' + index + '.json'), 'utf8')), report);
  }
  // Regression: a delayed non-winning write rejection across >16 records must reject, not silently drop a file.
  const { unpackShard } = await import('../../../scripts/ci/shard-coverage.mjs');
  const manyRecords = Array.from({ length: 20 }, (_, idx) => {
    const script = structuredClone(raw.result[0]);
    script.scriptId = String(idx);
    return JSON.stringify({ result: [script] });
  }).join('\n') + '\n';
  const manyBr = join(dir, 'many.json.br');
  await writeFile(manyBr, brotliCompressSync(manyRecords));
  const manyOut = join(dir, 'many-out');
  await mkdir(manyOut, { recursive: true });
  let writeCount = 0;
  await assert.rejects(
    unpackShard({
      file: manyBr,
      out: manyOut,
      meta: { id: { index: 1 }, processes: 20, scripts: 20, rawSha256: createHash('sha256').update(manyRecords).digest('hex') },
      write: async (target, data, opts) => {
        const current = ++writeCount;
        if (current === 2) {
          await new Promise(resolve => setTimeout(resolve, 25));
          throw new Error('simulated delayed write failure');
        }
        return writeFile(target, data, opts);
      },
    }),
    /simulated delayed write failure/,
  );

  // Early-failure regression: an immediate first-write rejection followed by a multi-chunk (~3 MB)
  // second record must not trigger unhandledRejection before batch handlers attach.
  const hugeMapping = 'a'.repeat(3 * 1024 * 1024);
  const earlyFailScript = structuredClone(raw.result[0]);
  const earlyRecords = [
    JSON.stringify({ result: [earlyFailScript] }),
    JSON.stringify({ result: [earlyFailScript], padding: hugeMapping }),
  ].join('\n') + '\n';
  const earlyBr = join(dir, 'early-fail.json.br');
  await writeFile(earlyBr, brotliCompressSync(earlyRecords));
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    let n = 0;
    await assert.rejects(
      unpackShard({
        file: earlyBr,
        out: manyOut,
        meta: { id: { index: 1 }, processes: 2, scripts: 2, rawSha256: createHash('sha256').update(earlyRecords).digest('hex') },
        write: () => (++n === 1 ? Promise.reject(new Error('immediate write failure')) : Promise.resolve()),
      }),
      /immediate write failure/,
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(unhandled, 0, 'must not emit unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  await rm(shard2, { recursive: true, force: true });
  await writeFile(manifest, JSON.stringify(original));
  const { coverageOwners } = await import('../../../scripts/ci/coverage-report.mjs');
  const summary = { testedSha: context.sha, packages: coverageOwners.map(owner => ({ owner, covered: 3, total: 5 })) };
  for (const folder of [dir, shard]) {
    await writeFile(join(folder, 'package-branches.json'), JSON.stringify(summary));
    await writeFile(join(folder, 'coverage-final.json'), JSON.stringify({ [code]: { s: { 0: 2 }, f: {}, b: {} } }));
  }
  await compare(dir, shard, context);
  const classCoverage = (folder, name, line, hits) => writeFile(join(folder, 'coverage-final.json'), JSON.stringify({
    [code]: { s: { 0: 2 }, f: { 0: hits }, b: {}, fnMap: { 0: { name, line, loc: {
      start: { line, column: 0 }, end: { line: line + 5, column: 1 },
    } } } },
  }));
  await classCoverage(dir, '<static_initializer>', 10, 3);
  await classCoverage(shard, '<instance_members_initializer>', 10, 1);
  await compare(dir, shard, context);
  for (const [name, line, hits] of [['userMethod', 10, 1], ['<instance_members_initializer>', 11, 1],
    ['<instance_members_initializer>', 10, 0]]) {
    await classCoverage(shard, name, line, hits);
    await assert.rejects(compare(dir, shard, context), /COVERAGE/);
  }
  await writeFile(join(dir, 'coverage-final.json'), JSON.stringify({ [code]: { s: { 0: 2 }, f: {}, b: {} } }));
  await writeFile(join(shard, 'coverage-final.json'), JSON.stringify({ [code]: { s: { 0: 0 }, f: {}, b: {} } }));
  await assert.rejects(compare(dir, shard, context), /COVERAGE/);
});

test('reports slow tests, seed replay diagnostics and reviewed versus unexpected skips', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-detailed-reports-'));
  try {
    const fixture = join(dir, 'fixture.test.mjs');
    const reason = 'requires macOS and the CoreMedia SDK; run the SDK job';
    await writeFile(fixture, `import test from 'node:test';
      test('slow case', async t => {
        t.diagnostic('Replay: FRAMEKIT_TEST_SEED=733 pnpm test');
        const start = performance.now();
        do { await new Promise(r => setTimeout(r, 20)); } while (performance.now() - start < 20);
      });
      test('SDK case', { skip: ${JSON.stringify(reason)} }, () => {});
      test.skip('unexplained case', () => {});`);
    const args = await prepareTestReport(dir, 'fixture', { suite: 'all', testedSha: 'sha', selectedFiles: [fixture],
      skipPolicy: [{ file: fixture, name: 'SDK case', reason, platforms: [process.platform] }] });
    const env = { ...process.env, NODE_OPTIONS: '' }; delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [...args, '--test', fixture], { encoding: 'utf8', env });
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(await readFile(join(dir, 'fixture.json'), 'utf8'));
    assert.equal(report.slowest[0].name, 'slow case');
    assert.ok(report.slowest[0].duration_ms >= 20);
    assert.ok(report.reproductions.some(message => message.includes('FRAMEKIT_TEST_SEED=733')));
    const summary = join(dir, 'summary.md'); await writeTestSummary(dir, summary);
    const markdown = await readFile(summary, 'utf8');
    const timing = JSON.parse(await readFile(join(dir, 'fixture-timings.json'), 'utf8'));
    assert.ok(timing.files[0].elapsedMs > 0);
    assert.ok(timing.files[0].summedCaseMs >= 20);
    assert.equal(timing.files[0].skipped, 2);
    assert.match(markdown, /expected platform.*SDK case/i);
    assert.match(markdown, /unexpected.*unexplained case.*unspecified/i);
    assert.match(markdown, /slow case/);
    assert.match(markdown, /CoreMedia SDK/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('package branch baselines retain unmeasured packages and reject invalid counters', async () => {
  const { summarizePackageCoverage } = await import('../../../scripts/ci/coverage-report.mjs');
  const root = '/fixture';
  const result = summarizePackageCoverage({
    '/fixture/packages/runtime/src/one.ts': { branches: { total: 4, covered: 3 } },
    '/fixture/packages/runtime/src/two.ts': { branches: { total: 6, covered: 2 } },
    '/fixture/adapters/final-cut/typescript/src/native.ts': { branches: { total: 10, covered: 6 } },
    '/outside/packages/runtime/src/one.ts': { branches: { total: 999, covered: 999 } },
  }, root);
  assert.deepEqual(result.find(entry => entry.owner === 'packages/runtime'), { owner: 'packages/runtime', files: 2, total: 10, covered: 5, percent: 50 });
  assert.equal(result.find(entry => entry.owner === 'apps/cli').percent, null);
  assert.throws(() => summarizePackageCoverage({ '/fixture/packages/runtime/src/bad.ts': { branches: { total: 1, covered: 2 } } }, root), /COVERAGE_INVALID/);
});

test('selected file timing keeps wrapper elapsed separate from overlapping cases and reports missing evidence', async () => {
  const {default: reporter} = await import('../../../scripts/ci/test-summary.mjs');
  const {fileTimings} = await import('../../../scripts/ci/test-reports.mjs');
  const events = [
    {type:'test:watch:drained'},
    ...[1,2].map(i=>({type:'test:pass',data:{name:'case '+i,file:'/repo/a.test.ts',details:{type:'test',duration_ms:80}}})),
    {type:'test:pass',data:{name:'ignored',file:'/repo/a.test.ts',skip:'unavailable',details:{type:'test',duration_ms:5}}},
    {type:'test:complete',data:{name:'/repo/a.test.ts',file:'/repo/a.test.ts',nesting:0,details:{type:'test',duration_ms:100}}},
    {type:'test:summary',data:{success:true,duration_ms:123}},
  ];
  const summary=JSON.parse((await Array.fromAsync(reporter(events)))[0]);
  const meta={repositoryRoot:'/repo',selectedFiles:['a.test.ts','b.test.ts']};
  const rows=fileTimings(meta,summary);
  assert.equal(rows[0].elapsedMs,100);
  assert.equal(rows[0].summedCaseMs,160);
  assert.equal(rows[0].skipped,1);
  assert.equal(rows[1].elapsedMs,null);
  assert.match(rows[1].reason,/missing/);
  assert.ok(fileTimings(meta,undefined).every(row=>row.reason==='incomplete phase'));
});

test('latency separates parallel runner cost, final aggregation, queue, retries and incomplete attempts', async () => {
  const {summarizeLatency} = await import('../../../scripts/ci/pr-test-latency.mjs');
  const at = n=>new Date(n*1000).toISOString();
  const job = (name,a,b)=>({name,started_at:at(a),completed_at:at(b),conclusion:'success',labels:['ubuntu-latest']});
  const run={id:123,event:'pull_request',head_branch:'topic',run_attempt:1,created_at:at(0),conclusion:'success',
    jobs:[job('Unit / integration tests (1)',5,34),job('Unit / integration tests (2)',10,32),
      job('Unit / integration tests',35,39),job('CI passed',45,48),{name:'Docs',conclusion:'skipped'}]};
  const report=summarizeLatency([run,{...run,run_attempt:2},{...run,id:456,conclusion:'failure'},
    {...run,id:789,jobs:run.jobs.slice(0,2)},{...run,id:888,head_branch:'tagpr-from-v0.3.2'}]);
  assert.equal(report.sampleSize,1);
  assert.equal(report.medianSeconds,34);
  assert.equal(report.p95Seconds,34);
  assert.equal(report.runs[0].testRunnerSeconds,55);
  assert.equal(report.runs[0].totalRunnerSeconds,58);
  assert.equal(report.runs[0].queueSeconds,5);
  assert.equal(report.runs[0].ciPassedSeconds,48);
  assert.deepEqual(report.runs.slice(1).map(row=>row.excluded),['retry','failure','incomplete','release']);
  assert.equal(summarizeLatency([]).p95Seconds,null);
});
