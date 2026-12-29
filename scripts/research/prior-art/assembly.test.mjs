import assert from 'node:assert/strict';
import test from 'node:test';
import { manifest } from '../public-surface/library.mjs';
import { simulate, scenarios } from './assembly.mjs';

test('one registered original supplies nine separately selected ranges without XML', () => {
  const run = simulate('clean');
  assert.deepEqual(run.trace.slice(0, 5).map(e => e.action),
    ['launch', 'new-library', 'new-event', 'new-project', 'register']);
  assert.deepEqual(run.assembled, manifest.occurrences);
  assert.deepEqual(run.trace.filter(e => e.action === 'select-range').map(e => e.source),
    manifest.occurrences.map(row => row.source));
  assert.equal(run.trace.filter(e => e.action === 'append').length, 9);
  assert.equal(run.assembled.at(-1).timeline[1], 680);
  assert.equal(run.trace.filter(e => e.action === 'identify').length, 9);
  assert.equal(run.trace.filter(e => e.action === 'verify-active').length, 9);
  assert.equal(run.focusSensitive, 4 + 9 * 2 + 2);
  assert.equal(run.xml, 'none');
  assert.equal(run.native, false);
  assert.equal(run.revision, manifest.revision);
  assert.equal(run.target, manifest.destination);
  assert.equal(run.priorPreserved, true);
  assert.equal(run.trace.every(step => step.support === 'unverified'), true);
});

test('one-frame tail trim changes only the ninth use, Undo restores contents at a newer revision', () => {
  const run = simulate('clean');
  assert.deepEqual(run.trimmed.slice(0, 8), run.assembled.slice(0, 8));
  assert.deepEqual(run.trimmed[8].source, [768, 807]);
  assert.deepEqual(run.trimmed[8].timeline, [640, 679]);
  assert.deepEqual(run.observed, run.assembled);
  assert.deepEqual(run.trace.slice(-4).map(e => e.action), ['trim', 'verify-trim', 'undo', 'verify-undo']);
  assert.equal(run.lastConfirmed, 'verify-undo');
  assert.equal(run.trace.at(-1).revision, 11);
});

for (const fault of ['focus-switch', 'wrong-selection', 'ambiguous-source', 'stale-revision', 'modal',
  'wrong-project', 'wrong-range']) {
  test(fault + ' blocks the second append with the prior project intact', () => {
    const run = simulate(fault);
    assert.equal(run.reason, fault);
    assert.equal(run.status, 'blocked');
    assert.equal(run.priorPreserved, true);
    assert.equal(run.trace.filter(e => e.action === 'append').length, 1);
    assert.deepEqual(run.observed, manifest.occurrences.slice(0, 1));
    assert.equal(run.trace.at(-1).outcome, 'blocked');
    assert.equal(run.trace.some(e => ['trim', 'undo'].includes(e.action)), false);
  });
}

test('lost reply after the second append leaves one unknown effect across restart', () => {
  const run = simulate('append-timeout');
  assert.equal(run.status, 'unknown');
  assert.equal(run.lastConfirmed, 'select-range');
  assert.equal(run.trace.at(-1).outcome, 'unknown');
  assert.equal(run.trace.at(-1).action, 'append');
  assert.equal(run.trace.at(-1).revision, null);
  assert.equal(run.observed, null);
  assert.deepEqual(run.oracle, manifest.occurrences.slice(0, 2));
  assert.equal(run.trace.filter(e => e.action === 'append').length, 2);
  assert.equal(run.restart.decision, 'hold');
  assert.equal(run.restart.dispatches, 0);
  assert.equal(run.restart.handlesValid, false);
});

test('readback drift stops before the next selection', () => {
  const run = simulate('drift');
  assert.equal(run.status, 'blocked');
  assert.equal(run.trace.at(-1).action, 'verify-active');
  assert.equal(run.observed[1].source[0], 97);
  assert.equal(run.assembled, null);
});

test('stale Undo ownership never consumes a different edit', () => {
  const run = simulate('foreign-undo');
  assert.equal(run.reason, 'foreign-undo');
  assert.deepEqual(run.observed, run.trimmed);
  assert.equal(run.trace.at(-1).outcome, 'blocked');
  assert.equal(run.lastConfirmed, 'verify-trim');
});

test('handoff keeps synthetic evidence separate and deterministic', () => {
  assert.throws(() => simulate('unlisted'), /unknown scenario/);
  const runs = scenarios.map(simulate);
  assert.equal(new Set(runs.map(r => r.job)).size, runs.length);
  for (const run of runs) {
    assert.ok(run.attempt && run.build && run.route && run.evidence.length && run.unknowns.length);
    assert.equal(run.status === 'simulated', run.scenario === 'clean');
    assert.deepEqual(run, simulate(run.scenario));
    assert.equal(run.priorPreserved, true);
  }
});

test('occupied library blocks creation before any change to the prior project', () => {
  const run = simulate('occupied');
  assert.equal(run.status, 'blocked');
  assert.equal(run.lastConfirmed, 'launch');
  assert.equal(run.trace.at(-1).reason, 'occupied');
  assert.equal(run.trace.some(e => e.action === 'new-library'), false);
  assert.equal(run.priorPreserved, true);
});

test('reused handle with changed bytes loses the source binding', () => {
  const run = simulate('changed-original');
  assert.equal(run.reason, 'ambiguous-source');
  assert.equal(run.observed.length, 1);
});

test('target switch immediately before trim cannot edit the adjacent project', () => {
  const run = simulate('switch-before-trim');
  assert.equal(run.reason, 'wrong-project');
  assert.deepEqual(run.assembled, manifest.occurrences);
  assert.equal(run.priorPreserved, true);
  assert.equal(run.trimmed, null);
  assert.equal(run.trace.some(e => e.action === 'trim'), false);
});

test('sender crash cannot distinguish absent and delayed effects after restart', () => {
  const absent = simulate('crash-no-effect');
  const late = simulate('crash-late-effect');
  assert.deepEqual(absent.trace, late.trace);
  for (const run of [absent, late]) {
    assert.equal(run.observed, null);
    assert.equal(run.restart.decision, 'hold');
    assert.equal(run.restart.dispatches, 0);
    assert.equal(run.restart.handlesValid, false);
    assert.equal(run.restart.revision, manifest.revision);
    assert.equal(run.restart.target, manifest.destination);
    assert.equal(run.restart.job, run.job);
    assert.equal(run.restart.attempt, run.attempt);
    assert.equal(run.restart.lastConfirmedRevision, 1);
    assert.equal(run.lastConfirmed, 'select-range');
  }
  assert.deepEqual(absent.oracle, manifest.occurrences.slice(0, 1));
  assert.deepEqual(late.oracle, manifest.occurrences.slice(0, 2));
});
