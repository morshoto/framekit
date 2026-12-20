import assert from 'node:assert/strict';
import { relative } from 'node:path';

const byFile = (a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0;

// Longest processing time first, with deterministic ties. Never select files
// from a timing artifact. A new or previously unmeasured test still runs.
export function partition(files, weights, count) {
  assert(Number.isSafeInteger(count) && count > 0 && count <= files.length, 'invalid shard count');
  assert.equal(new Set(files).size, files.length, 'duplicate inventory entry');
  const measured = files.filter(file => Object.hasOwn(weights, file)).map(file => weights[file]).sort((a,b) => a-b);
  assert(measured.every(ms => Number.isFinite(ms) && ms > 0), 'invalid test weight');
  const median = measured.length ? (measured[Math.floor((measured.length - 1)/2)] + measured[Math.floor(measured.length/2)]) / 2 : 1;
  const queue = files.map(file => ({ file, ms: Object.hasOwn(weights, file) ? weights[file] : median }));
  const jobs = Array.from({ length: count }, () => ({ load: 0, files: [] }));
  for (const {file, ms} of queue.sort((a, b) => b.ms - a.ms || byFile(a, b))) {
    const job = jobs.reduce((best, item) => item.load < best.load ? item : best);
    job.files.push(file);
    job.load += ms;
  }
  const plan = jobs.map(job => job.files.sort());
  assert.deepEqual(plan.flat().sort(), files.toSorted());
  assert(plan.every(job => job.length));
  return plan;
}

const keys = ['tests', 'passed', 'failed', 'cancelled', 'skipped', 'todo', 'topLevel', 'suites'];
const add = rows => Object.fromEntries(keys.map(key => [key, rows.reduce((n, row) => n + row.counts[key], 0)]));
function validate(row) {
  assert.equal(row.success, true, 'unsuccessful test run');
  const c = row.counts;
  assert(keys.every(key => Number.isSafeInteger(c[key]) && c[key] >= 0), 'invalid counts');
  assert(c.tests > 0 && !c.failed && !c.cancelled && !c.todo && c.tests === c.passed + c.skipped, 'incomplete tests');
}

// Verify independent Node process summaries, not just the command's selection.
// Index and expected run context come from the checkout and the workflow.
export function verifyReports(plan, reports, context, rules) {
  assert(plan.length && plan.every(files => files.length), 'empty plan');
  assert.equal(new Set(plan.flat()).size, plan.flat().length, 'duplicate planned file');
  assert.deepEqual(reports.map(r => r.index).sort((a,b) => a-b), plan.map((_, i) => i + 1), 'missing or duplicate shard');
  const completions = [], skips = [];
  for (const {index, metadata, summary} of reports) {
    for (const [key, value] of Object.entries(context)) {
      assert(value && metadata[key] === value, 'run identity mismatch: ' + key);
    }
    assert.equal(metadata.suite, 'all');
    const files = plan[index - 1];
    assert.deepEqual(metadata.selectedFiles, files, 'selection mismatch');
    validate(summary);
    assert.equal(summary.matchedTests, summary.counts.tests, 'missing test cases');
    assert.equal(summary.skips.length, summary.counts.skipped, 'missing skip reasons');
    const local = path => relative(metadata.repositoryRoot, path);
    assert.deepEqual(summary.completions.map(item => local(item.file)).sort(), files, 'file completion mismatch');
    for (const row of summary.completions) {
      validate(row);
      const file = local(row.file);
      assert.equal(summary.skips.filter(skip => local(skip.file) === file).length, row.counts.skipped);
      completions.push({ ...row, file });
    }
    assert.deepEqual(add(summary.completions), summary.counts, 'file totals disagree');
    for (const { file, name, reason } of summary.skips) {
      const path = local(file);
      assert(rules.some(rule => rule.file === path && rule.name === name && rule.reason === reason
        && (rule.platforms.includes('any') || rule.platforms.includes(context.platform))), 'unreviewed skip: ' + path + ' ' + name);
      skips.push({ file:path, name, reason });
    }
  }
  return { ...context, counts: add(completions), completions: completions.sort(byFile), skips: skips.sort(byFile) };
}

export function compareReference(result, reference) {
  assert.deepEqual(result, reference, 'same-commit test counts or skip reasons differ');
}
