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

const baseline = () => import('../../../scripts/benchmarks/ai-editing/cross-model.mjs');

test('shuffled takes expose only observations and score by source identity', async () => {
  const { present, resolveShots, score } = await baseline();
  const inputs = [
    { id: 'private', frames: 200, observations: ['one'], secret: 'hidden' },
    { id: 'other', frames: 200, observations: ['two'] },
  ];
  const view = present(inputs, [1, 0]);
  assert.deepEqual(view, [
    { file: 'clip-1.mp4', frames: 200, observations: ['two'] },
    { file: 'clip-2.mp4', frames: 200, observations: ['one'] },
  ]);
  const plan = [{ file: 'clip-2.mp4', start: 0, end: 180 }, { file: 'clip-1.mp4', start: 20, end: 200 }];
  const shots = resolveShots(inputs, [1, 0], plan);
  const rules = { frames: [359, 361], groups: [[['private', 0, 190, 170]], [['other', 20, 200, 180]]] };
  assert.equal(score(rules, shots, 360), true);
  assert.equal(score(rules, shots, 362), false);
  assert.equal(score(rules, shots.toReversed(), 360), false);
  assert.equal(score(rules, shots, 359), false);
  assert.equal(score(rules, [{ ...shots[0], end: 169 }, shots[1]], 349), false);
  assert.throws(() => present(inputs, [0, 0]));
  for (const patch of [{ end: 201 }, { start: -1 }, { end: 0.5 }, { file: '../file' }]) {
    assert.throws(() => resolveShots(inputs, [1, 0], [{ ...plan[0], ...patch }]));
  }
});

test('model denominators preserve failures and isolate revision and human review', async () => {
  const { summarize } = await baseline();
  const trials = [
    { first: { state: 'timeout' }, revision: { state: 'pass', review: 'approved' } },
    { first: { state: 'pass' }, human: { state: 'pass', review: 'approved', interventions: 2 } },
  ];
  const result = summarize(trials);
  assert.deepEqual(result.first, { attempted: 2, technical: 1, accepted: 0, pending: 1, interventions: 0 });
  assert.equal(result.revision.accepted, 1);
  assert.equal(result.human.attempted, 1);
  assert.equal(result.human.interventions, 2);
  assert.throws(() => summarize([{}]));
  assert.throws(() => summarize([{ first: { state: 'timeout', review: 'approved' } }]));
});

test('a cross-model report requires paired orders and retains unpriced failures', async () => {
  const { report } = await baseline();
  const row = { state: 'mismatch', elapsedMs: 12, peakRssKiB: 100, inputTokens: 3, outputTokens: 2, private: 'canary' };
  const trials = ['coffee', 'speech'].flatMap(task => ['original', 'shuffled'].map(order =>
    ({ task, order, first: row, revision: { ...row, state: 'failed', peakRssKiB: null } })));
  const result = report(trials);
  assert.equal(result.first.attempted, 4);
  assert.equal(result.first.elapsedMs, 48);
  assert.equal(result.first.inputTokens, 12);
  assert.equal(result.first.outputTokens, 8);
  assert.equal(result.first.costUsdMicros, null);
  assert.equal(result.first.peakRssKiB, 100);
  assert.equal(result.revision.peakRssKiB, null);
  assert.equal(result.revision.failed, 4);
  assert.equal(result.human.elapsedMs, null);
  assert.doesNotMatch(JSON.stringify(result), /canary/);
  assert.throws(() => report(trials.slice(1)));
  assert.throws(() => report([...trials, trials[0]]));
  assert.throws(() => report([{ ...trials[0], revision: null }, ...trials.slice(1)]));
});

test('installed cross-model baseline preserves failed plans and separate gain diagnostics', async () => {
  const { report } = await baseline();
  const evidence = JSON.parse(await readFile(new URL(
    '../../../scripts/benchmarks/ai-editing/results/cross-model-v1.json', import.meta.url), 'utf8'));
  assert.equal(evidence.models.length, 2);
  assert.equal(new Set(evidence.models.map(model => model.digest)).size, 2);
  assert.equal(evidence.controls.length, 4);
  for (const [original, shuffled] of [[0, 1], [2, 3]]) {
    const control = evidence.controls[original].scripted;
    assert.match(control.sha256, /^[0-9a-f]{64}$/);
    assert.equal(control.sha256, evidence.controls[shuffled].scripted.sha256);
  }
  for (const model of evidence.models) {
    const totals = report(model.trials);
    assert.equal(totals.human.attempted, 4);
    assert.equal(totals.human.interventions, 4);
    for (const { human, task } of model.trials) {
      if (human.state !== 'pass') continue;
      if (task === 'coffee') assert.equal(human.frames, 360);
      else assert.ok(human.peakDbfs < 0 && human.frames >= 144 && human.frames <= 192);
    }
    for (const stage of ['first', 'revision']) {
      assert.equal(totals[stage].attempted, 4);
      assert.equal(totals[stage].failed, 2);
      assert.equal(totals[stage].mismatched, 2);
      assert.equal(totals[stage].accepted, 0);
      assert.equal(totals[stage].costUsdMicros, null);
      for (const trial of model.trials) {
        const row = trial[stage];
        if (row.reason === 'token-limit') {
          assert.equal(row.sha256, undefined);
          assert.equal(row.outputTokens, evidence.options.num_predict);
        } else {
          assert.match(row.sha256, /^[0-9a-f]{64}$/);
          assert.equal(row.sha256, trial.first.sha256);
          if (row.reason === 'true-peak') {
            assert.ok(row.peakDbfs >= 0);
            assert.ok(row.diagnostics[1].peakDbfs < 0);
            assert.equal(row.diagnostics[1].state, 'mismatch');
          }
        }
      }
    }
  }
});

test('the human decision applies only to the reviewed assisted render', async () => {
  const { report } = await baseline();
  const evidence = JSON.parse(await readFile(new URL(
    '../../../scripts/benchmarks/ai-editing/results/cross-model-v1.json', import.meta.url), 'utf8'));
  const digest = 'b24065d45e2b5748b9abcd6a004ec65b2af6793cc7150efb43c8e6cae58f2dad';
  const approved = [];
  for (const model of evidence.models) {
    const { first, revision, human } = report(model.trials);
    assert.equal(first.accepted + revision.accepted, 0);
    assert.equal(human.accepted, model.name === 'qwen3-coder:30b' ? 1 : 0);
    for (const trial of model.trials) {
      if (trial.human.review === 'approved') approved.push(trial.human.sha256);
    }
  }
  assert.deepEqual(approved, [digest]);
});
