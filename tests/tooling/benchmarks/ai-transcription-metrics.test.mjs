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

test('reference windows preserve mixed-speaker order and exclude invalid or out-of-window words', async () => {
  const { referenceWindow } = await import('../../../scripts/benchmarks/ai-editing/run-transcription-ami.mjs');
  const result = referenceWindow([
    {text:'later',start:61,end:61.2,speaker:'B'}, {text:'first',start:60.1,end:60.2,speaker:'A'},
    {text:'outside',start:90,end:90.2,speaker:'C'}, {text:'zero',start:62,end:62,speaker:'D'},
  ], 60, 30);
  assert.deepEqual(result.map(item=>item.text), ['first','later']);
  assert.ok(Math.abs(result[0].start-0.1)<1e-9);
  assert.throws(()=>referenceWindow([], -1, 30), /window/i);
});

test('CLI emits screening metrics and refuses to overwrite output', async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const directory=await mkdtemp(join(tmpdir(),'framekit-transcription-score-'));
  try {
    const input=join(directory,'case.json'),output=join(directory,'output.json');
    await writeFile(input,JSON.stringify({case:'sample',reference:ref,hypothesis:[{word:'um',start:0.5,end:0.8}]}));
    const command=['scripts/benchmarks/ai-editing/score-transcriptions.mjs',output,input];
    const first=spawnSync(process.execPath,command,{encoding:'utf8'});assert.equal(first.status,0,first.stderr);
    const saved=JSON.parse(await readFile(output,'utf8'));assert.equal(saved.cases[0].metrics.filler.matched,1);
    const second=spawnSync(process.execPath,command,{encoding:'utf8'});assert.notEqual(second.status,0);
    assert.match(second.stderr,/EEXIST/);
  } finally { await rm(directory,{recursive:true,force:true}); }
});

test('screens non-ASCII letters without treating them as verified hallucinations', () => {
  const result = assessTranscription([{text:'hello',start:0,end:0.5}], [{text:'hello',start:0,end:0.5},{text:'測試測試',start:0.5,end:1}]);
  assert.equal(result.hallucinations.nonAsciiLetterCount, 4);
  assert.equal(result.hallucinations.verification, 'unavailable');
});

test('maximizes one-to-one filler matches when temporal tolerances overlap', () => {
  const reference = [{text:'um',start:0,end:0.1},{text:'um',start:0.4,end:0.5}];
  const predicted = [{text:'um',start:0.15,end:0.25},{text:'um',start:0,end:0.05}];
  assert.equal(assessTranscription(reference, predicted).filler.matched, 2);
});

test('AMI numeric character references preserve contractions', async () => {
  const { parseAmiWords } = await import('../../../scripts/benchmarks/ai-editing/corpus.mjs');
  const xml='<nite:root xmlns:nite="x"><w starttime="1" endtime="2">let&#39;s</w><w starttime="2" endtime="3">I&#x27;m</w><w starttime="3" endtime="4">&amp;#39;</w></nite:root>';
  const words=await parseAmiWords(xml,'A');
  assert.deepEqual(words.map(word=>word.text),["let's","I'm","&#39;"]);
});
