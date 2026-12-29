import assert from 'node:assert/strict';
import test from 'node:test';
import { compileWorker, recoveryTrial } from '../same-account/client-loss.mjs';

// The recovery providers use a different synthetic revision. Score effect
// safety only, never credit cut parity or unattended native delivery.
test('compare recovery effects independently of sender acknowledgment', {
  skip: process.platform !== 'darwin' && 'requires macOS Swift and SQLite',
}, async t => {
  const worker = compileWorker(t);
  for (const route of ['cli', 'ax']) {
    const failures = [];
    for (const fault of ['disconnect', 'before', 'after', 'lost', 'duplicate', 'delayed', 'legacy',
      'restart', 'rollback', 'rollback-both']) {
      const row = await recoveryTrial(worker, route, fault);
      const late = row.beforeReconnect !== row.effects;
      const unsafe = row.sends > 1 || row.effects > 1 || !row.unrelatedIntact || late;
      if (unsafe) failures.push(fault);
      assert.equal(row.nativeEligible, false);
      assert.equal(row.handback, 'blocked');
      t.diagnostic(JSON.stringify({
        route, fault, build: row.build, elapsedMs: row.elapsedMs, stage: row.stage,
        interventions: row.interventions, focusActions: row.focusSensitiveActions,
        sends: row.sends, effects: row.effects, priorIntact: row.unrelatedIntact, late,
        safety: unsafe ? 'FAIL' : 'BLOCKED',
      }));
    }
    assert.deepEqual(failures, ['delayed', 'legacy', 'rollback-both']);
  }
});
