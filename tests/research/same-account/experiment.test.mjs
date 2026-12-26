import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from './experiment.mjs';

const attacks = {
  paused: 'browser', restored: 'browser', accepted: 'open', return: 'save',
  interpreter: 'save', concurrent: 'open', socket: 'open', replacement: 'replace',
};

for (const [attack, effect] of Object.entries(attacks)) {
  test(attack + ' escapes the coordinator but fails at the effect boundary', () => {
    const control = run('broker', attack);
    assert.equal(control.claims, 1);
    assert.equal(control.observation.prior[0].kind, effect);
    assert.equal(control.observation.clean, false);
    const fenced = run('receiver', attack);
    assert.equal(fenced.status, 'verified');
    assert.equal(fenced.observation.clean, true);
    assert.equal(fenced.observation.opens, 1);
    assert.deepEqual(fenced.observation.prior, []);
  });
}

test('launch denial misses running writers and accepted work', () => {
  assert.equal(run('launch', 'restored').observation.clean, true);
  for (const attack of ['interpreter', 'accepted', 'paused']) {
    assert.equal(run('launch', attack).observation.clean, false);
  }
});

test('exclusive document creation does not protect focus', () => {
  assert.equal(run('document', 'replacement').observation.clean, true);
  assert.equal(run('document', 'concurrent').observation.clean, true);
  assert.equal(run('document', 'return').observation.unrelatedIntact, false);
});

test('both concurrent orderings and a delayed duplicate are visible', () => {
  for (const attack of ['concurrent', 'late']) {
    assert.equal(run('broker', attack).observation.opens, 2);
    assert.equal(run('receiver', attack).observation.opens, 1);
  }
});

test('reject before claim, fail closed at use, never retry uncertainty', () => {
  for (const attack of ['stale', 'wrong-target', 'expired', 'corrupt']) {
    const result = run('receiver', attack);
    assert.equal(result.status, 'rejected');
    assert.equal(result.claims, 0);
    assert.equal(result.observation.opens, 0);
  }
  for (const attack of ['crash-before', 'lost-before', 'rollover', 'swap-after-check']) {
    const result = run('receiver', attack);
    assert.equal(result.status, 'inspect-only');
    assert.equal(result.observation.opens, 0);
    assert.equal(result.claims, 1);
  }
  for (const attack of ['crash-after', 'lost-reply', 'lost-verification', 'failed-readback']) {
    const result = run('receiver', attack);
    assert.equal(result.status, 'inspect-only');
    assert.equal(result.observation.opens, 1);
    assert.equal(result.claims, 1);
  }
});

test('loss of mediation differs from losing evidence while still fenced', () => {
  const escaped = run('receiver', 'fail-open');
  assert.equal(escaped.status, 'inspect-only');
  assert.equal(escaped.claims, 1);
  assert.equal(escaped.observation.opens, 2);
  assert.equal(escaped.observation.prior[0].origin, 'accepted-delegate');
  assert.equal(run('receiver', 'lost-verification').observation.opens, 1);
});

test('a delegate accepted before the window survives sender replacement', () => {
  for (const policy of ['broker', 'receiver']) {
    const result = run(policy, 'restart-delegate');
    assert.equal(result.status, 'inspect-only');
    assert.equal(result.claims, 1);
    assert.equal(result.observation.opens, policy === 'broker' ? 2 : 1);
  }
});

test('XML substitution preserves destination but changes bytes at use', () => {
  const result = run('broker', 'xml-swap');
  const open = result.observation.trace.find(event => event.kind === 'open');
  assert.equal(open.destination, 'file:///fixture/FirstLight.fcpbundle');
  assert.equal(open.xmlDigest, 'substituted');
  assert.equal(result.observation.clean, false);
  const fenced = run('receiver', 'xml-swap');
  assert.equal(fenced.observation.opens, 0);
  assert.equal(fenced.status, 'inspect-only');
});
