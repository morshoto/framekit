import assert from 'node:assert/strict';
import test from 'node:test';
import { agentPrompt, scoreRuns } from '../../../scripts/benchmarks/ai-editing/agent-editing.mjs';

// Synthetic source-frame intervals, independent of private media and run logs.
const pour = { input: 'clip-03', start: 12, end: 60 };
const cup = { input: 'clip-01', start: 0, end: 24 };
const alternate = { input: 'clip-02', start: 24, end: 48 };
const example = {
  version: 1, caseId: 'coffee', revision: 1,
  brief: 'Show the pour without the slate, then a close-up of the cup.',
  inputs: ['clip-01', 'clip-02', 'clip-03'],
  hidden: {
    shots: [[pour], [cup, alternate]],
    failures: ['timeout', 'tool-error', 'no-output'],
  },
};
const control = {
  caseId: 'coffee', revision: 1, mode: 'scripted', state: 'submitted',
  shots: [pour, cup], interventions: 0, firstPass: null,
};
const unaided = {
  ...control, mode: 'unaided', shots: [{ ...pour, start: 0 }, cup], firstPass: 'rejected',
};
const rescued = {
  ...control, mode: 'rescued', shots: [pour, alternate], interventions: 2, firstPass: 'rejected',
};
const runs = [control, unaided, rescued];

test('agent prompt exposes only the brief and opaque inputs', () => {
  const prompt = agentPrompt({ ...example, localPath: '/private/reference' });
  assert.deepEqual(prompt, { brief: example.brief, inputs: example.inputs });
  assert.throws(() => agentPrompt({ ...example, inputs: ['slate.mov'] }));
  assert.throws(() => agentPrompt({ ...example, inputs: [{ id: 'clip-01', answer: true }] }));
});

test('v1 reproduces ordered trim checks and accepts an alternate ending twice', () => {
  for (let pass = 0; pass < 2; pass++) {
    const report = scoreRuns(structuredClone(example), structuredClone(runs));
    assert.deepEqual(report.technical, [
      { mode: 'scripted', outcome: 'complete', matched: 2 },
      { mode: 'unaided', outcome: 'mismatch', matched: 1 },
      { mode: 'rescued', outcome: 'complete', matched: 2 },
    ]);
    assert.deepEqual(report.completion, { numerator: 2, denominator: 3, value: 2 / 3 });
    assert.deepEqual(report.interventionsPerRun, { numerator: 2, denominator: 3, value: 2 / 3 });
    assert.deepEqual(report.human.firstPassApproval, { numerator: 0, denominator: 2, value: 0 });
  }
});

test('first-pass judgments never change technical checks or credit later rescue', () => {
  const reviewed = scoreRuns(example, [{ ...unaided, firstPass: 'approved' }, rescued]);
  assert.deepEqual(reviewed.human.firstPassApproval, { numerator: 1, denominator: 2, value: 0.5 });
  assert.equal(reviewed.technical[0].outcome, 'mismatch');
  assert.equal(reviewed.technical[1].outcome, 'complete');
});

test('missing, extra and reordered shots fail completion', () => {
  for (const shots of [[pour], [pour, cup, alternate], [cup, pour]]) {
    assert.equal(scoreRuns(example, [{ ...control, shots }]).completion.value, 0);
  }
});

test('failed attempts count toward completion while unobserved measures stay unavailable', () => {
  const attempts = example.hidden.failures.map(state => ({
    ...control, state, shots: [], interventions: null,
  }));
  const report = scoreRuns(example, attempts);
  assert.deepEqual(report.technical.map(row => row.outcome), example.hidden.failures);
  assert.deepEqual(report.completion, { numerator: 0, denominator: 3, value: 0 });
  for (const metric of [report.human.firstPassApproval, report.interventionsPerRun,
    scoreRuns(example, []).completion]) {
    assert.deepEqual(metric, { numerator: 0, denominator: 0, value: null });
  }
  assert.equal(scoreRuns(example, [...attempts, control]).interventionsPerRun.denominator, 1);
});

test('incompatible manifests and contradictory observations fail closed', () => {
  for (const patch of [{ version: 2 }, { inputs: ['clip-01'] },
    { hidden: { ...example.hidden, shots: [[]] } },
    { hidden: { ...example.hidden, failures: ['submitted'] } }]) {
    assert.throws(() => scoreRuns({ ...example, ...patch }, runs));
  }
  for (const patch of [{ revision: 2 }, { caseId: 'other' }, { state: 'unknown' },
    { mode: 'unaided', interventions: 1 }, { mode: 'rescued', interventions: 0 },
    { interventions: -1 }, { firstPass: true }, { shots: [{ ...pour, end: 0 }] }]) {
    assert.throws(() => scoreRuns(example, [{ ...control, ...patch }]));
  }
});

test('missing trial records cannot silently inflate the completion denominator', () => {
  const sparse = [control];
  sparse.length = 2;
  assert.throws(() => scoreRuns(example, sparse), /Invalid agent editing trial/);
  assert.throws(() => scoreRuns(example, { length: 0 }), /Invalid agent editing trials/);
});
