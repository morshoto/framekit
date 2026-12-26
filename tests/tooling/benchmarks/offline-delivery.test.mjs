import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmark } from '../../research/same-account/benchmark.mjs';

const success = ['verified', 1, 1, 1, 'none'];
const blocked = ['local-only', 0, 0, 0, 'retrieve'];
const rejected = ['rejected-before-dispatch', 0, 0, 0, 'inspect'];
const scenarios = {
  eligible: success, request: ['request-mismatch', 0, 0, 0, 'inspect'], 'no-consent': blocked, search: blocked, publish: blocked, both: blocked,
  missing: blocked, stale: rejected, xml: rejected, destination: rejected, media: rejected,
  concurrent: success, before: ['preflight', 0, 0, 0, 'inspect'],
  after: ['dispatch-claimed', 1, 0, 0, 'inspect'],
  lost: ['possibly-dispatched', 1, 1, 0, 'inspect'],
  interrupted: ['verification-pending', 1, 1, 1, 'confirm-verification'],
  overwrite: success, expired: blocked, interference: success,
  restart: ['possibly-dispatched', 1, 1, 0, 'inspect'], build: blocked, local: blocked,
  readback: ['verification-pending', 1, 1, 1, 'confirm-verification'],
};

for (const [scenario, expected] of Object.entries(scenarios)) {
  test('offline First Light / ' + scenario, async t => {
    const { diagnostics, ...row } = await benchmark(scenario);
    t.diagnostic(JSON.stringify({ scenario, expected, ...row }));
    assert.deepEqual([row.state, row.claims, row.opens, row.verifications, row.next], expected);
    assert.ok(row.historyIntact && row.unrelatedIntact);
    assert.equal(diagnostics.records.length, ['search', 'publish'].includes(scenario) ? 1 : 2);
    assert.ok(diagnostics.records.every(record => record.reservation === 'retain'));
    assert.equal(diagnostics.newOperation.status, 'blocked');
    assert.ok(diagnostics.blockedActions.includes('dispatch'));
    assert.doesNotMatch(JSON.stringify(diagnostics), /file:|fixture-job|private-query|private-token/);
    if (scenario === 'missing') assert.ok(!diagnostics.newOperation.reasons.includes('build-mismatch'));
    if (scenario === 'request') assert.ok(!diagnostics.availableActions.includes('retrieve'));
    if (scenario === 'no-consent') assert.equal(row.reason, 'approval-mismatch');
    if (scenario === 'both') assert.ok(diagnostics.newOperation.reasons.includes('continuous-enforcement'));
    if (scenario === 'build') assert.ok(diagnostics.newOperation.reasons.includes('build-mismatch'));
    if (scenario === 'expired') assert.ok(diagnostics.newOperation.reasons.includes('decision-expired'));
    if (['eligible', 'restart'].includes(scenario)) {
      assert.deepEqual(row.statusTrace, ['status', 'history']);
      assert.equal(row.savedStateIntact, true);
    }
    if (scenario === 'interference') assert.deepEqual(row.escaped, ['save', 'open', 'browser']);
  });
}
test('unknown scenarios cannot simulate', () => assert.rejects(benchmark('unknown'), /UNKNOWN_SCENARIO/));
