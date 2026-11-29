import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessTranscription } from '../../../scripts/benchmarks/ai-editing/transcription-metrics.mjs';

const ref = [
  {text:'Hello.',start:0,end:0.4}, {text:'um',start:0.5,end:0.8},
  {text:'world',start:1,end:1.4}, {text:'uh',start:2,end:2.3},
];

test('reports filler matches, unmatched predictions and ordinary word errors separately', () => {
  const actual = [
    {text:'Hello',start:0.1,end:0.5}, {text:'um,',start:0.55,end:0.75},
    {text:'earth',start:1.05,end:1.45}, {text:'uh',start:3,end:3.2},
  ];
  const result = assessTranscription(ref, actual);
  assert.deepEqual(result.filler, {reference:2,predicted:2,matched:1,unmatchedPredictions:1,recall:0.5,precisionProxy:0.5,invalidPredictedTimestamps:0});
  assert.deepEqual(result.ordinary.errors, {substitutions:1,deletions:0,insertions:0});
  assert.equal(result.ordinary.wer, 0.5);
  assert.equal(result.timing.matchedWords, 1);
  assert.ok(Math.abs(result.timing.medianStartErrorSeconds - 0.1) < 1e-9);
  assert.equal(result.timing.reference, 'automatic-alignment');
  assert.equal(result.hallucinations.verification, 'unavailable');
});

test('matches each reference filler at most once and flags zero-duration predictions', () => {
  const result = assessTranscription([{text:'um',start:1,end:1.2}], [
    {text:'um',start:1,end:1.1}, {text:'um',start:1.05,end:1.15}, {text:'uh',start:2,end:2},
  ]);
  assert.equal(result.filler.matched, 1);
  assert.equal(result.filler.unmatchedPredictions, 2);
  assert.equal(result.filler.invalidPredictedTimestamps, 1);
  assert.equal(result.filler.precisionProxy, 1/3);
  assert.equal(result.ordinary.wer, null);
});

test('screens repeated tokens and insertion counts without claiming hallucination truth', () => {
  const result = assessTranscription([{text:'go',start:0,end:1}], [
    {text:'go',start:0,end:0.2}, {text:'go',start:0.2,end:0.4}, {text:'go',start:0.4,end:0.6},
  ]);
  assert.equal(result.hallucinations.ordinaryInsertions, 2);
  assert.equal(result.hallucinations.longestIdenticalTokenRun, 3);
  assert.equal(result.hallucinations.verification, 'unavailable');
});

test('fails closed on invalid reference timing or unsupported timing provenance', () => {
  assert.throws(() => assessTranscription([{text:'word',start:1,end:1}], []), /reference/i);
  assert.throws(() => assessTranscription(ref, [], {referenceTiming:'claimed-truth'}), /timing/i);
});
