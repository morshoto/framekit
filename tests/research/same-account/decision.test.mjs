import assert from 'node:assert/strict';
import test from 'node:test';
import { decide, scope, proof, writers } from './decision.mjs';

test('only a complete simulation can advance, never to native execution', () => {
  const result = decide(scope, proof, 10);
  assert.equal(result.eligibility, 'simulation-only');
  assert.equal(result.nativeEligible, false);
  assert.equal(result.historicalClearance, 'retain-both');
  assert.deepEqual(result.permittedNextActions, ['inspect', 'prepare-offline', 'simulate']);
  for (const writer of writers) {
    const coverage = { ...proof.coverage, [writer]: 'unknown' };
    const blocked = decide(scope, { ...proof, coverage }, 10);
    assert.deepEqual(blocked.uncoveredWriters, [writer]);
    assert.equal(blocked.eligibility, 'blocked');
  }
});

test('reject missing, conflicting, stale and expired evidence', () => {
  for (const key of Object.keys(scope)) {
    for (const value of [null, '', 'different']) {
      const changed = { ...scope, [key]: value };
      assert.equal(decide(changed, proof, 10).eligibility, 'blocked', key);
      assert.equal(decide(scope, { ...proof, scope: changed }, 10).eligibility, 'blocked', key);
    }
  }
  for (const evidence of [undefined, {}, { ...proof, continuous: false },
    { ...proof, from: null }, { ...proof, until: Infinity }, { ...proof, coverage: {} }]) {
    assert.equal(decide(scope, evidence, 10).eligibility, 'blocked');
  }
  for (const tick of [9, 20, 21, NaN, undefined, '10']) {
    assert.equal(decide(scope, proof, tick).eligibility, 'blocked');
  }
});

test('an unclassified writer invalidates the closed inventory', () => {
  const coverage = { ...proof.coverage, unknown: 'fenced' };
  const result = decide(scope, { ...proof, coverage }, 10);
  assert.deepEqual(result.uncoveredWriters, ['unknown']);
  assert.equal(result.eligibility, 'blocked');
});
