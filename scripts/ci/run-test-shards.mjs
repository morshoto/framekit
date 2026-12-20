import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadTestSuiteManifest, selectTestFiles } from '../test-suites.mjs';
import { partition, verifyReports, compareReference } from './test-shards.mjs';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const [mode, total, argument] = process.argv.slice(2);
const count = Number(total);
const manifest = await loadTestSuiteManifest();
const inventory = selectTestFiles(manifest, 'all').sort();
const { weights } = await json('scripts/ci/test-weights.json');
const plan = partition(inventory, weights, count);
const reportRoot = 'artifacts/test-results';
const releaseTest = 'tests/release/gate/headless-release-gate.test.ts';
const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, FRAMEKIT_HEADLESS_RELEASE_GATE_CANDIDATE_SHA: candidateSha } = process.env;
const testedSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding:'utf8' }).trim();
const context = { runId, attempt, candidateSha, testedSha, platform:process.platform, nodeVersion:process.versions.node };
const rules = manifest.tests.flatMap(entry => (entry.expectedSkips ?? []).map(rule => ({ ...rule, file:entry.path })));
const read = async (directory, index) => ({
  index, metadata:await json(join(directory, 'all-metadata.json')), summary:await json(join(directory, 'all.json')),
});

if (mode === 'run') {
  const index = Number(argument);
  assert(Number.isSafeInteger(index) && index >= 1 && index <= count);
  const files = plan[index - 1];
  assert.equal(process.env.FRAMEKIT_TEST_REPORT_DIR, reportRoot);
  console.log('Running shard', index, 'of', count, 'with', files.length, 'files');
  // Keep prerequisite checks, isolation, reporters and the reviewed inventory.
  execFileSync('pnpm', ['run','test',...files.flatMap(file => ['--file', file])], { stdio:'inherit' });
  if (files.includes(releaseTest)) {
    const path = process.env.FRAMEKIT_HEADLESS_RELEASE_GATE_EVIDENCE_DIR;
    const evidence = await json(join(path, 'headless-release-gate-evidence.json'));
    assert.equal(evidence.candidate.headSha, candidateSha);
    assert.equal(evidence.candidate.checkedOutGitHead, testedSha);
    await appendFile(process.env.GITHUB_OUTPUT, 'release=true\n');
  }
} else if (mode === 'verify') {
  assert.equal(process.env.SHARD_RESULT, 'success', 'required shard job did not succeed');
  const root = 'artifacts/shards';
  const names = plan.map((_, i) => 'deterministic-shard-' + runId + '-' + attempt + '-' + (i + 1));
  assert.deepEqual((await readdir(root)).sort(), names.toSorted(), 'missing or unexpected artifacts');
  const rows = await Promise.all(names.map((name, i) => read(join(root, name), i+1)));
  const merged = verifyReports(plan, rows, context, rules);
  await mkdir(reportRoot, { recursive:true });
  await writeFile(join(reportRoot, 'aggregate.json'), JSON.stringify(merged, null, 2) + '\n');
  const { tests, passed, skipped } = merged.counts;
  const line = 'Verified ' + inventory.length + ' files across ' + count + ' shards. ' + tests + ' tests, ' + passed + ' passed, ' + skipped + ' reviewed skips.';
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, line + '\n');
} else if (mode === 'compare') {
  const reference = verifyReports([inventory], [await read(argument, 1)], context, rules);
  compareReference(await json(join(reportRoot, 'aggregate.json')), reference);
  console.log('Same-commit file counts and skips agree', reference.counts);
} else throw Error('Use run COUNT INDEX, verify COUNT or compare COUNT REFERENCE_DIRECTORY');
