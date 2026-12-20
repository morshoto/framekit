import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadPairedCases, scoreRender, compareScores, markerSamples, inspectFrameOrder } from '../../../scripts/benchmarks/ai-editing/paired-quality.mjs';
import { bindReviewControls, buildReview, summarizeListening, scoreReviews } from '../../../scripts/benchmarks/ai-editing/paired-review.mjs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { assessCuts } from '../../../scripts/benchmarks/ai-editing/evaluate.mjs';

test('scores verified protected speech overlap without counting boundary contact', () => {
  const result = assessCuts([{start: 1, end: 2}, {start: 4, end: 5}], [
    {start: 2, end: 3, verification: 'human-verified'},
    {start: 4.5, end: 4.8, verification: 'human-verified'},
  ]);
  assert.equal(result.verifiedSpeechOverlaps, 1);
  assert.equal(result.status, 'fail');
});

test('does not call unverified reference timing safe or count it as measured truth', () => {
  const result = assessCuts([{start: 1, end: 2}], [{start: 1.2, end: 1.5, verification: 'automatic-alignment'}]);
  assert.equal(result.verifiedSpeechOverlaps, 0);
  assert.equal(result.unverifiedReferenceOverlaps, 1);
  assert.equal(result.status, 'unavailable');
});

test('requires reviewed ranges before reporting a pass', () => {
  const result = assessCuts([{start: 1, end: 2}], []);
  assert.equal(result.status, 'unavailable');
});

test('rejects invalid ranges rather than overlooking an unsafe candidate', () => {
  assert.throws(() => assessCuts([{start: 2, end: 1}], []), /range/i);
});

test('passes only when every proposed cut is covered by reviewed audio', () => {
  const cuts = [{start: 1, end: 2}, {start: 4, end: 5}];
  const words = [{start: 2, end: 3, verification: 'human-verified'}];
  assert.equal(assessCuts(cuts, words, {reviewedRanges: [{start: 0, end: 3}]}).status, 'unavailable');
  assert.equal(assessCuts(cuts, words, {reviewedRanges: [{start: 0, end: 3}, {start: 4, end: 6}]}).status, 'pass');
  assert.equal(assessCuts([], words, {reviewedRanges: [{start: 0, end: 6}]}).status, 'unavailable');
});

test('evaluation protocol records separate measurable and listening criteria', async () => {
  const protocol = JSON.parse(await readFile(new URL('../../../scripts/benchmarks/ai-editing/protocol.json', import.meta.url)));
  assert.equal(protocol.cutSafety.maximumVerifiedWordOverlaps, 0);
  assert.ok(protocol.cutSafety.requiresHumanReviewedBoundaries);
  assert.ok(protocol.subjective.includes('narrative continuity'));
  assert.ok(protocol.subjective.includes('dialogue intelligibility'));
  assert.ok(protocol.caption.maximumBoundaryErrorSeconds > 0);
  assert.ok(protocol.evidence.includes('provider disagreement'));
});

test('paired benchmark pins natural and synthetic references and detects clipped edges, lost samples and sparse frames', async () => {
  const { cases, limits } = await loadPairedCases();
  assert.ok(cases.some(item => item.natural?.sha256 && item.natural.credit));
  assert.equal(new Set(cases.map(item => item.id)).size, cases.length);
  const onset = cases.find(item => item.id === 'clipped-onset');
  assert.deepEqual(onset.baseline, [610,616]);
  const original = markerSamples(onset);
  function render(cut, corrupt = false) {
    const [start,end] = cut;
    const audio = Float32Array.from([...original.slice(0,start*1600),...original.slice(end*1600)]);
    const frames = Array.from({ length: onset.frames - (end-start) }, (_,i) => i / 30);
    if (corrupt) { frames[2] = frames[1]; audio.fill(0); }
    return scoreRender(onset, cut, original, audio, frames, limits);
  }
  const clipped = render(onset.baseline);
  const control = render(onset.expectedRemoval);
  assert.equal(clipped.technical, 'FAIL');
  assert.equal(clipped.falseRemovals, 1);
  assert.equal(control.technical, 'PASS');
  assert.equal(compareScores(clipped, control), 'IMPROVED');
  assert.equal(compareScores(control, clipped), 'REGRESSION');
  assert.equal(compareScores(control, control), 'UNCHANGED');
  const corrupted = render(onset.expectedRemoval, true);
  assert.equal(corrupted.framesValid, false);
  assert.equal(corrupted.technical, 'FAIL');
  assert.ok(corrupted.words.every(word => !word.retained));
});

test('paired scoring measures actual silence and counts missed corrections separately from false removals', async () => {
  const { cases, limits } = await loadPairedCases();
  const pause = cases.find(item => item.id === 'excessive-silence');
  const source = markerSamples(pause);
  const result = scoreRender(pause, [36,84], source, Float32Array.from([...source.slice(0,36*1600), ...source.slice(84*1600)]),
    Array.from({length:pause.frames-48}, (_,i) => i/30), limits);
  assert.equal(result.remainingPauseFrames, 12);
  assert.equal(result.technical, 'PASS');
  const take = cases.find(item => item.id === 'corrected-take');
  const samples = markerSamples(take);
  const untreated = scoreRender(take, null, samples, samples, Array.from({length:take.frames}, (_,i) => i/30), limits);
  assert.equal(untreated.missedCorrections, 1);
  assert.equal(untreated.falseRemovals, 0);
  assert.throws(() => scoreRender(take,[25,20],samples,samples,[],limits), /range/);
});

test('listening requires bound reviewer choices and keeps ties, disagreements and missing feedback separate', () => {
  const result = (...votes) => summarizeListening('case', 'package-id', votes.map((choice,i) => ({
    id:'case', packageId:'package-id', choice, reviewer:'person-'+i, rationale:'review notes', context:'headphones',
  })));
  assert.equal(result().status, 'UNREVIEWED');
  assert.equal(result('tie').status, 'TIE');
  assert.equal(result('A','B').status, 'DISAGREEMENT');
  assert.equal(result('A','uncertain').status, 'REVIEW_REQUIRED');
  assert.equal(result('A','A').status, 'A');
  assert.throws(() => summarizeListening('case', 'package-id', [{ id:'case', packageId:'different' }]), /review/i);
});

test('review playback is exclusive across cases and blank reviewer details cannot be exported', () => {
  const players = Array.from({length:6},()=>Object.assign(new EventTarget(),{
    paused:true, pause(){ this.paused=true; }, play(){ this.paused=false; this.dispatchEvent(new Event('play')); },
  }));
  const jump = {dataset:{time:'2'},closest:()=>({querySelectorAll:()=>players.slice(0,3)})};
  const status = {};
  const form = {elements:{reviewer:{},context:{}},querySelectorAll:()=>[]};
  const document = {querySelector:selector=>selector==='form'?form:status,querySelectorAll:selector=>selector==='[data-time]'?[jump]:players};
  bindReviewControls(document,'test-package');
  for (const i of [0,1,4]) players[i].play();
  assert.deepEqual(players.map(p=>p.paused),[true,true,true,true,false,true]);
  jump.onclick();
  assert.ok(players.every(p=>p.paused));
  assert.deepEqual(players.map(p=>p.currentTime),[.5,.5,.5,undefined,undefined,undefined]);
  for (const [reviewer,context] of [['  ','headphones'],['listener','  ']]) {
    form.elements.reviewer.value=reviewer;
    form.elements.context.value=context;
    form.onsubmit({target:form,preventDefault(){}});
    assert.match(status.textContent,/reviewer.*listening conditions/i);
  }
});

test('paired review copies blinded media, escapes case text and rejects changed bytes', async () => {
  const root = await mkdtemp(join(tmpdir(),'paired-'));
  try {
    const path = join(root,'private-source.mp4');
    await writeFile(path,'sample');
    const asset = {path,sha256:createHash('sha256').update('sample').digest('hex'),version:'secret-version'};
    const item = {id:'case',brief:'<img onerror=alert()>',source:asset,baseline:asset,candidate:asset,questions:['What changed?'],timestamps:[0],measurements:{test:'secret-measurement'}};
    await buildReview([item], join(root,'review'));
    const html = await readFile(join(root,'review','index.html'),'utf8');
    assert.doesNotMatch(html,/secret-version|secret-measurement|private-source|<img onerror/);
    assert.match(html,/What changed\?/);
    const { packageId, records } = JSON.parse(await readFile(join(root,'review','review-key.json'),'utf8'));
    const ballot = {packageId,id:'case',choice:'A',reviewer:'listener',context:'headphones',rationale:'natural spacing'};
    const scored = await scoreReviews(join(root,'review'),[ballot]);
    assert.equal(scored[0].preference,records[0].A);
    await assert.rejects(scoreReviews(join(root,'review'),[ballot,ballot]), /duplicate/);
    await assert.rejects(scoreReviews(join(root,'review'),[{...ballot,rhythm:'bogus'}]), /review/);
    const keyPath=join(root,'review','review-key.json');
    const original=await readFile(keyPath,'utf8');
    for (const change of [
      record=>{record.A=record.B;}, record=>{delete record.files.source;},
      record=>{record.files[record.A].file=record.files[record.B].file;},
    ]) {
      const key=JSON.parse(original);
      change(key.records[0]);
      await writeFile(keyPath,JSON.stringify(key));
      await assert.rejects(scoreReviews(join(root,'review'),[ballot]),/assignment/);
    }
    await writeFile(keyPath,original);
    await writeFile(join(root,'review',records[0].files.candidate.file),'changed');
    await assert.rejects(scoreReviews(join(root,'review'),[ballot]), /digest mismatch/i);
    await writeFile(path,'changed');
    await assert.rejects(buildReview([item],join(root,'stale')), /digest mismatch/i);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('decodes observed deletion independently and rejects duplicate or out-of-order video frames', () => {
  assert.deepEqual(inspectFrameOrder([0,1,4,5],6,[2,4]), {orderValid:true,observedRemovals:[[2,4]]});
  assert.deepEqual(inspectFrameOrder([0,1,4,5],6,[1,3]), {orderValid:false,observedRemovals:[[2,4]]});
  assert.equal(inspectFrameOrder([0,1,1,5],6,[2,4]).orderValid, false);
  assert.equal(inspectFrameOrder([0,4,1,5],6,[2,4]).orderValid, false);
  assert.equal(inspectFrameOrder([0,1,2],3,null).orderValid, true);
});

test('each scripted control has its expected result with lossless marker playback', async () => {
  const { cases, limits } = await loadPairedCases();
  for (const item of cases.filter(c => !c.natural)) {
    const source = markerSamples(item);
    for (const cut of [item.baseline,item.expectedRemoval]) {
      const [a,b] = cut ?? [0,0];
      const audio = new Float32Array(source.length-(b-a)*1600);
      audio.set(source.subarray(0,a*1600));
      audio.set(source.subarray(b*1600),a*1600);
      const frames = Array.from({length:audio.length/1600}, (_,i) => i/30);
      const measured = scoreRender(item,cut,source,audio,frames,limits);
      assert.equal(measured.technical, cut === item.expectedRemoval ? 'PASS' : 'FAIL', item.id);
    }
  }
});

test('retained audio needs level as well as correlation and a removed marker must not leak back', async () => {
  const { cases, limits } = await loadPairedCases();
  const times = n => Array.from({length:n},(_,i) => i/30);
  const quiet = cases.find(c => c.id === 'quiet-speech');
  const speech = markerSamples(quiet);
  const muted = speech.slice();
  for (let i=27*1600; i<48*1600; i++) muted[i] *= 0.00001;
  const attenuated = scoreRender(quiet,null,speech,muted,times(quiet.frames),limits);
  assert.equal(attenuated.technical,'FAIL');
  assert.ok(attenuated.words[1].correlation > 0.99);
  assert.equal(attenuated.words[1].retained,false);
  assert.equal(attenuated.falseRemovals,1);

  const filler = cases.find(c => c.id === 'filler');
  const source = markerSamples(filler);
  const [a,b] = filler.expectedRemoval;
  const leaked = new Float32Array(source.length-(b-a)*1600);
  leaked.set(source.subarray(0,a*1600));
  leaked.set(source.subarray(b*1600),a*1600);
  leaked.set(source.subarray(5*1600,13*1600));
  const result = scoreRender(filler,[a,b],source,leaked,times(leaked.length/1600),limits);
  assert.equal(result.technical,'FAIL');
  assert.equal(result.missedCorrections,1);
  assert.equal(result.falseRemovals,0);
  assert.equal(result.residualErrors.length,8);
});

test('review drafts preserve partial edits and validate every answered case atomically', async () => {
  const { reviewSession } = await import('../../../scripts/benchmarks/ai-editing/paired-review.mjs');
  const cases = Array.from({length:23},(_,i)=>({id:i===6?'bgm-repeated':'clip-'+i,ratings:['intelligibility','rhythm']}));
  const session=reviewSession('test',cases);
  const votes=cases.map(({id},i)=>({id,packageId:'test',reviewer:'QA',context:'local',
    choice:'tie',rationale:'reason-'+i,intelligibility:'A',rhythm:'uncertain'}));
  const old=votes.filter(v=>v.id!=='bgm-repeated');
  const restored=session.restore(old);
  assert.deepEqual(session.exportVotes(restored),old);
  assert.equal(session.progress(restored),22);
  const partial=structuredClone(restored);
  partial[6].choice='B';
  assert.equal(session.progress(partial),22);
  assert.throws(()=>session.exportVotes(partial),/incomplete/);
  assert.deepEqual(session.restore(JSON.parse(JSON.stringify(partial)),true),partial);
  assert.deepEqual(session.exportVotes(session.restore(votes.toReversed())),votes);
  assert.deepEqual(session.merge(restored,votes),votes);
  assert.throws(()=>session.merge(partial,votes),/conflict/);
  for(const row of [{packageId:'old'},{choice:'A?'},{id:'other'},{context:'different'},{rhythm:''},{rationale:'  '}]) {
    assert.throws(()=>session.restore([{...votes[0],...row},votes[1]]));
  }
  assert.throws(()=>session.restore([votes[0],votes[0]]));
  assert.deepEqual(session.exportVotes(restored),old);
});

test('natural pacing derives the pause from decoded sound and rejects leaked or missing speech',async()=>{
  const {quietFrames}=await import('../../../scripts/benchmarks/ai-editing/natural-pacing.mjs');
  const samples=new Float32Array(8*1600);
  samples.fill(0.2,0,2*1600);
  samples.fill(0.2,6*1600);
  assert.equal(quietFrames(samples,4,0.005),4);
  samples[4*1600]=0.01;
  assert.equal(quietFrames(samples,4,0.005),0);
  assert.equal(quietFrames(new Float32Array(1600),0,0.005),null);
});

test('independent ratings preserve same-build comparisons and never turn uncertainty into acceptance',async()=>{
  const root=await mkdtemp(join(tmpdir(),'speech-ratings-'));
  try {
    const path=join(root,'clip.wav');
    await writeFile(path,'sample');
    const asset={path,sha256:createHash('sha256').update('sample').digest('hex'),version:'same'};
    const comparison={baseline:'retain-second',candidate:'retain-first'};
    const dir=join(root,'review');
    await buildReview([{id:'takes',source:asset,baseline:asset,candidate:asset,brief:'Review both.',questions:['Complete?'],
      timestamps:[1],measurements:{comparison},ratings:['intelligibility','rhythm']}],dir);
    const {packageId,records}=JSON.parse(await readFile(join(dir,'review-key.json'),'utf8'));
    const row={packageId,id:'takes',reviewer:'test',context:'local',choice:'A',rationale:'sound',intelligibility:'B',rhythm:'uncertain'};
    const [result]=await scoreReviews(dir,[row]);
    assert.equal(result.preference,comparison[records[0].A]);
    assert.equal(result.ratings.intelligibility.preference,comparison[records[0].B]);
    assert.equal(result.ratings.rhythm.status,'REVIEW_REQUIRED');
    assert.equal(result.review,'REVIEW_REQUIRED');
    assert.equal((await scoreReviews(dir,[]))[0].listening.status,'UNREVIEWED');
    await assert.rejects(scoreReviews(dir,[{...row,rhythm:undefined}]),/review/);
    assert.doesNotMatch(await readFile(join(dir,'index.html'),'utf8'),/retain-second|retain-first/);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('natural pacing pins all retained words and protects deliberate breaks in both languages',async()=>{
  const manifest=JSON.parse(await readFile(new URL('../../../scripts/benchmarks/ai-editing/natural-pacing.json',import.meta.url),'utf8'));
  const prior=await loadPairedCases();
  for(const id of [manifest.controls.acceptableControl,manifest.controls.historicalOnset]) assert.ok(prior.cases.some(c=>c.id===id));
  const sources=manifest.sources;
  const digests={...sources.wavSha256,...sources.cuePcmSha256,EN2002a:sources.ami.sha256};
  const cases=manifest.cases;
  assert.equal(new Set(cases.map(c=>c.id)).size,cases.length);
  for(const lang of ['en','ja']) {
    assert.ok(cases.some(c=>c.id.endsWith('-'+lang) && c.alternatives?.length===2));
    assert.ok(cases.some(c=>c.id.endsWith('-'+lang) && !c.technicalOnly && c.action==='retain-second'));
    assert.match(sources[lang].sha256,/^[a-f0-9]{64}$/);
  }
  for(const spec of cases) {
    for(const clip of spec.clips) assert.match(digests[clip.source],/^[a-f0-9]{64}$/);
    for(const choice of spec.alternatives??[spec]){
      for(const [a,b] of [choice.takeOnly,choice.combined]){
        assert.ok(a>0 && a<b && b<spec.duration*manifest.fps);
        assert.ok(choice.protectedIntervals.every(([start,end])=>end<=a || start>=b));
        const retained=spec.words.filter(([,start,end])=>end<=a || start>=b);
        assert.deepEqual(retained.map(w=>w[0]),choice.expectedRetained);
        for(const [,start,end] of retained) assert.ok(choice.protectedIntervals.some(([s,e])=>s<=start && e>=end));
      }
      if(spec.hold) assert.deepEqual(choice.combined,choice.takeOnly);
      else assert.ok(choice.combined[0]<choice.takeOnly[0] && choice.combined[1]>choice.takeOnly[1]);
    }
  }
  assert.ok(cases.some(c=>c.breath && c.hold==='breath'));
  assert.ok(cases.some(c=>c.bed && c.hold==='uncertain'));
  assert.ok(cases.some(c=>c.protectedRanges && c.hold==='protected'));
});

import { scoreRetrieval, scoreQuality, measureSelection } from '../../../scripts/benchmarks/ai-editing/selection-quality.mjs';

test('scores hidden events by source and temporal IoU with duplicate-aware top k and absent-event controls', () => {
  const refs = [
    { file:'x', sha256:'one', frames:240, events:[{query:'turn', core:[2,4]}] },
    { file:'y', sha256:'one', frames:240, events:[{query:'turn', core:[2,4]}] },
    { file:'z', sha256:'two', frames:240, events:[{query:'mix', core:[3,6]}] },
  ];
  const result = scoreRetrieval(refs, ['turn','mix','serve'], [
    {query:'TURN', results:[{file:'z',start:2,end:4},{file:'x',start:2,end:4},{file:'y',start:2,end:4}]},
    {query:'serve', results:[{file:'y',start:2,end:4}]},
  ]);
  assert.deepEqual(result.recall, {1:0,3:0.5});
  assert.equal(result.events[0].duplicates,1);
  assert.equal(result.events[0].falseMatches,1);
  assert.equal(result.events[0].bestIoU,1);
  assert.equal(result.events[1].status,'miss');
  assert.equal(result.events[2].status,'false-positive');
  assert.throws(() => scoreRetrieval(refs,['turn'],[{query:'turn',results:[{file:'x',start:9,end:11}]}]), /range/);
  assert.throws(() => scoreRetrieval(refs,['turn'],[{query:'turn',results:[]},{query:'turn',results:[]}]), /query/);
});

test('scores quality in seconds without double counting overlapping kinds or treating missing evidence as clear', () => {
  const refs = [{file:'x',frames:240,action:[3,6],quality:{setup:[[0,2]],shake:[[1,2]]}},
    {file:'y',frames:240,quality:{}}];
  const score = scoreQuality(refs,[{source:'x',quality:[{kind:'shake',start:1,end:4},{kind:'setup',start:0,end:2}]}]);
  assert.equal(score.pooled.precision,0.5);
  assert.equal(score.pooled.recall,1);
  assert.equal(score.kinds.shake.precision,1/3);
  assert.equal(score.files[0].protectedOverlap,1);
  assert.deepEqual(score.unavailable,['y']);
  assert.equal(scoreQuality(refs,[]).pooled.recall,null);
});

test('measures clipped action, centre bias and holds independent from successful rendering', () => {
  const ref = {frames:720,action:[3,10],allow:[2,11]};
  const result = measureSelection(ref,{start:4,end:13});
  assert.equal(result.lost,1);
  assert.equal(result.unwanted,2);
  assert.equal(result.iou,0.6);
  assert.deepEqual(result.boundaryError,[1,3]);
  assert.throws(() => measureSelection(ref,{start:0.001,end:10}), /grid/);
  assert.throws(() => measureSelection(ref,{start:4,end:Infinity}), /range/);
});

import { compareDecodedShot } from '../../../scripts/benchmarks/ai-editing/selection-quality.mjs';

test('checks decoded frame correspondence, ambiguous holds, silent leakage, gain and audio order', () => {
  const source = Uint8Array.of(0,0,10,10,10,10,120,120);
  const rendered = Uint8Array.of(10,10,10,10,120,120);
  const pcm = Float32Array.from({length:8000},(_,i) => Math.sin(i/50)/4);
  const intervals = {first:1,frames:3,frameBytes:2};
  const measure = (video,audio,original=pcm) => compareDecodedShot(intervals,source,video,original,audio);
  const samples = pcm.slice(2000);
  assert.deepEqual(measure(rendered,samples), {worstMae:0,ambiguousFrames:2,offsetEvidence:0,correlation:1,rmsRatio:1,matched:true});
  const silence = new Float32Array(8000);
  assert.equal(measure(rendered,silence.slice(2000),silence).matched,true);
  assert.equal(measure(rendered,samples,silence).matched,false);
  assert.equal(measure(rendered,samples.map(x=>x/100)).matched,false);
  assert.equal(measure(rendered,samples.slice().reverse()).matched,false);
  assert.equal(measure(rendered.slice().reverse(),samples).matched,false);
  assert.throws(() => measure(rendered.subarray(0,5),samples), /decoded/);
  assert.throws(() => measure(rendered,samples.fill(NaN)), /decoded/);
});

test('a sustained one-frame displacement cannot pass as an ambiguous hold', () => {
  const original = Uint8Array.of(0,5,10,15,20,25,30);
  const score = compareDecodedShot({first:0,frames:5,frameBytes:1},original,original.slice(1,6),
    new Float32Array(14000),new Float32Array(10000));
  assert.equal(score.matched,false);
  assert.equal(score.offsetEvidence,5);
});
