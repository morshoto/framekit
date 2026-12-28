import assert from 'node:assert/strict';
import test from 'node:test';
import { simulate } from './window.mjs';

for (const effect of ['open', 'return']) {
  test(effect + ' can escape after a clean readback and window expiry', () => {
    const expired = simulate('expiry', effect);
    const retired = simulate('retire', effect);
    assert.deepEqual(expired.snapshot, retired.snapshot);
    assert.equal(expired.snapshot.clean, true);
    assert.equal(expired.final.clean, false);
    assert.equal(expired.final.opens, effect === 'open' ? 2 : 1);
    assert.equal(expired.final.unrelatedIntact, effect === 'open');
    assert.equal(retired.final.clean, true);
    assert.equal(retired.attempts, 1);
  });
}

test('restoring an old authority table defeats local retirement', () => {
  assert.equal(simulate('rollback', 'open').final.opens, 2);
});

test('user changes focus between check and queued Return', () => {
  const result = simulate('expiry', 'return');
  assert.equal(result.final.prior[0].kind, 'save');
  assert.equal(simulate('expiry', 'return', false).final.prior[0].kind, 'browser');
});

test('a fresh independent UI action is outside old-token revocation', () => {
  assert.equal(simulate('retire', 'user').final.unrelatedIntact, false);
});
