// node run-take-review.mjs INSTALLED_032_CLI INSTALLED_CANDIDATE_CLI NEW_DIRECTORY [READERS_DIRECTORY]
// Optional natural pair: use extract-human-targets.py with sampleIds EN_S001_A_001,
// EN_S002_A_001 (in this order) on the parquet pinned by human-timing-case.json.
// Local synthetic macOS voices. The transcript and isolated phrase windows
// are scripted. This assesses removal identity and order, not recognition.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hash, installedFixture } from './installed-fixture.mjs';
import { estimateOffsetFrames } from './music-quality.mjs';
import { scoreRender } from './paired-quality.mjs';

const [baseline,candidate,output,readers] = process.argv.slice(2).map(arg => resolve(arg));
if (!output || baseline === candidate) throw new Error('Expected two distinct package CLIs and a new output directory.');
const identity = async cli => JSON.parse(await readFile(join(dirname(cli),'../dist-package/apps/mcp-server/src/build-identity.json'),'utf8'));
const before = await identity(baseline), after = await identity(candidate);
assert.equal(before.commit,'96ea66102fa659ad06e966489084172dea3aa5b8');
await mkdir(output);

const line = 'I read the abstract before the full article.';
const pair = [
  {id:'EN_S001_A_001',file:'sample-00.wav',start:0.53,end:1.09,sha256:'8b817f7f4869b27eaecf0d6a90c1b33e7a64ce208b927c31196d370d4b20b318'},
  {id:'EN_S002_A_001',file:'sample-01.wav',start:0.42,end:0.92,sha256:'adecd9b8bc692d4d6ede82f730ad95caa5ae357293ddee4dbea08550f5d88e45'},
];
if (readers) for (const row of pair) {
  assert.equal(await hash(join(readers,row.file)),row.sha256,'Expected pinned reader '+row.id);
}
const cases = readers ? [
  { id:'retake-readers-en',voice:'Samantha',kind:'retake',words:['Start.',line,'Retake.',line,'End.'],
    action:'retain-first',remove:[2,4],other:{action:'retain-second',remove:[1,3]},question:'Which reading sounds more natural?' },
] : [
  { id:'restart-en', voice:'Samantha', kind:'false-start', words:['Today.','I','went','to...','I','went','to','Tokyo.','Thanks.'],
    action:'retain-second', remove:[1,4], question:'Do you hear the complete trip to Tokyo exactly once?' },
  { id:'filler-ja', voice:'Kyoko', kind:'filler', words:['はい。','えっと、','今日は','新しい機能を紹介します。'],
    action:'remove-filler', remove:[1,2], question:'Does the introduction still sound complete without えっと?' },
  { id:'recording-en', voice:'Samantha', kind:'retake', words:['Start.','We begin.','Retake.','We begin.','End.'],
    action:'retain-first', remove:[2,4], question:'Does the retained first recording sound complete?' },
  { id:'emphasis-en', voice:'Samantha', kind:'repetition', words:['It is','very,','very','important.'],
    action:'keep-all', question:'Is the intentional emphasis intact?' },
  { id:'version-en', voice:'Samantha', kind:'correction', words:['We released','version two,','sorry,','version three.'],
    action:'keep-all', question:'Can you hear both versions and the correction?' },
  { id:'date-ja', voice:'Kyoko', kind:'correction', words:['では、','昨日、','いや、','一昨日の話ですが...'],
    action:'reject', question:'Does the correction from 昨日 to 一昨日 remain clear?' },
];
const manifest = JSON.parse(await readFile(new URL('./paired-cases.json',import.meta.url),'utf8'));
const protocol = {before,after,cases,...(readers ? {pair} : {}),framesPerWord:90,first:6,last:84,limits:{...manifest.limits,minimumCorrelation:0.90},
  expectedMonoGain:Math.SQRT1_2,provider:'fixture-vad@1',humanReview:'REVIEW_REQUIRED'};
await writeFile(join(output,'protocol.json'),JSON.stringify(protocol,null,2));
const ffmpeg = args => execFileSync('ffmpeg',['-nostdin','-v','error',...args],{maxBuffer:16*1024*1024});
const decode = path => {
  const bytes = ffmpeg(['-i',path,'-ac','1','-ar','48000','-f','f32le','pipe:1']);
  return new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);
};
const score = (spec,source,path) => {
  const actual = decode(path);
  const timestamps = JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_frames',
    '-show_entries','frame=best_effort_timestamp_time','-of','json',path],{encoding:'utf8'})).frames.map(f=>Number(f.best_effort_timestamp_time));
  const expected = spec.remove ? [spec.remove[0]*90+6,(spec.remove[1]-1)*90+84] : null;
  const full = spec.words.length*90;
  // Length distinguishes the only two allowed fixture edits. The paired
  // scorer checks actual timestamps and compares every decoded PCM frame.
  const observed = timestamps.length === full ? null : expected;
  const item = {frames:full,expectedRemoval:expected,correction:!!expected,words:spec.words.map((text,i)=>[text,i*90+6,i*90+84])};
  // All-mono projects have a deliberate -3.0103 dB output gain. Retain the
  // raw source difference alongside deviation from the defined render gain.
  const measurement = scoreRender(item,observed,source.map(value=>value*protocol.expectedMonoGain),actual,timestamps,protocol.limits);
  for (const word of measurement.words) {
    if (word.retained) word.rawChangeDb = word.levelChangeDb + 20*Math.log10(protocol.expectedMonoGain);
  }
  return measurement;
};
const review = [];
for (const spec of cases) {
  const video = join(output,spec.id+'.mp4');
  const duration = 3*spec.words.length;
  // Only “abstract” is human-aligned. The surrounding phrases use scripted
  // bounds, and the whole recording must survive independently of that target.
  const words = spec.words.flatMap((text,i)=>{
    const start=3*i+0.2,end=3*i+2.8,confidence=0.99;
    if (!readers || text!==line) return [{text,start,end,confidence}];
    const row=pair[(i-1)/2];
    const a=Number((start+row.start).toFixed(3)), b=Number((start+row.end).toFixed(3));
    return [{text:'I read the',start,end:a,confidence},{text:'abstract',start:a,end:b,confidence},
      {text:'before the full article.',start:b,end,confidence}];
  });
  const clips = spec.words.map((text,i) => {
    if (readers && text===line) return join(readers,pair[(i-1)/2].file);
    const path = join(output,spec.id+'-'+i+'.aiff');
    execFileSync('say',['-v',spec.voice,'-r',String(190+5*i),'-o',path,text]);
    assert.ok(decode(path).length <= 48000*2.6,'Speech must fit its reference window.');
    return path;
  });
  const filters = clips.map((_,i)=>'['+(i+1)+':a]adelay='+(3000*i+200)+':all=1[w'+i+']');
  filters.push(clips.map((_,i)=>'[w'+i+']').join('')+'amix=inputs='+clips.length+':normalize=0,apad[out]');
  ffmpeg(['-f','lavfi','-i','color=c=0x163453:s=640x360:r=30:d='+duration,...clips.flatMap(file=>['-i',file]),
    '-filter_complex',filters.join(';'),'-map','0:v','-map','[out]','-t',String(duration),'-c:v','libx264','-preset','ultrafast',
    '-threads','1','-c:a','aac','-ar','48000','-ac','1',video]);
  const source = {path:video,sha256:await hash(video)};
  const pcm = decode(video);
  const run = async (cli,version,propose,choice=spec) => {
    const directory = join(output,spec.id+(propose ? '-'+choice.action : '-baseline'));
    return installedFixture({ cli,directory,video,duration,words,vadSegments:words.map(({start,end})=>({kind:'speech',start,end})) },
      async ({call,input,projectId,sequenceId,render}) => {
        let revision = input.revision;
        const prior = (await call('headless.project.inspect',{projectId})).timeline;
        const observed = await call('headless.decision.plan',{...input,...(propose ? {takeReview:{}} : {includeFillerObservations:true})});
        assert.equal(observed.status,'available',observed.reason);
        assert.ok(!observed.plan.decisions.some(d=>d.kind === 'agent-cut'));
        let group,undoId;
        if (propose) {
          group = observed.plan.decisions.find(d=>d.kind === 'take-review' && d.group.kind === spec.kind)?.group;
          assert.ok(group?.actions.includes(choice.action),JSON.stringify(group));
          const choose = action => ({...input,takeReview:{selection:{groupId:group.id,action}}});
          const request = choose(choice.action);
          const chosen = await call('headless.decision.plan',request);
          assert.equal(chosen.status,'available',chosen.reason);
          const cuts = chosen.plan.decisions.filter(d=>d.kind === 'agent-cut');
          assert.equal(cuts.length,choice.remove ? 1 : 0);
          if (choice.remove) {
            const args = {...request,candidateIndex:chosen.plan.decisions.indexOf(cuts[0]),planDigest:chosen.plan.planDigest};
            const prepare = () => call('headless.decision.approved-preview-cut',args);
            const execute = previewToken => call('headless.decision.approved-execute-cut',{projectId,sequenceId,previewToken,approved:true});
            const stale = await prepare();
            assert.ok(stale.previewToken);
            const revised = {...input,cutRefinement:{guardFrames:2,maxAdjustmentFrames:0},takeReview:{}};
            const changed = await call('headless.decision.plan',revised);
            const replacement = changed.plan.decisions.find(d=>d.kind === 'take-review' && d.group.kind === spec.kind).group;
            assert.notEqual(replacement.id,group.id);
            const kept = await call('headless.decision.plan',{...revised,takeReview:{selection:{groupId:replacement.id,action:'keep-all'}}});
            assert.equal(kept.status,'available');
            await assert.rejects(execute(stale.previewToken),/DECISION_PREVIEW_INVALID/);
            const renewed = await call('headless.decision.plan',request);
            assert.equal(renewed.plan.planDigest,chosen.plan.planDigest);
            const preview = await prepare();
            assert.ok(preview.previewToken);
            const applied = await execute(preview.previewToken);
            assert.equal(applied.status,'applied');
            revision = applied.edit.after.timeline.revision;
            undoId = applied.edit.undoId;
          }
        }
        const path = join(directory,'take.mp4');
        await render(revision,path);
        const measurements = score(choice,pcm,path);
        if (undoId) {
          const undone = await call('headless.edit.undo',{projectId,sequenceId,expectedRevision:revision,undoId});
          assert.equal(undone.verification.verified,true);
          assert.deepEqual(undone.project.timeline.sequence,prior.sequence);
          measurements.sequenceRestored = true;
        }
        return {asset:{path,sha256:await hash(path),version},measurements,group};
      });
  };
  const a = await run(baseline,before.commit,false), b = await run(candidate,after.commit,true);
  assert.equal(await hash(video),source.sha256);
  if (readers) {
    const other=await run(candidate,after.commit,true,{...spec,...spec.other});
    assert.equal(other.measurements.technical,'PASS');
    assert.equal(await hash(video),source.sha256);
    assert.notEqual(b.asset.sha256,other.asset.sha256);
    const windows=[b,other].map((run,i)=>{
      const row=pair[i];
      const origin=3.2+6*i;
      const [start,end]=[row.start,row.end].map(t=>Math.round((origin+t)*48000));
      const offset=i*168*1600; // Separate expected removal [96,264) for retain-second.
      const corr=estimateOffsetFrames(pcm.slice(start,end),decode(run.asset.path),start-offset,1600,0)?.correlation;
      assert.ok(corr>=protocol.limits.minimumCorrelation);
      return {reader:row.id,target:'abstract',sourceSec:[start/48000,end/48000],outputSec:[(start-offset)/48000,(end-offset)/48000],corr};
    });
    const meta=JSON.parse(await readFile(new URL('./human-timing-case.json',import.meta.url),'utf8'));
    review.push({id:spec.id,brief:'Two readers recorded the same line. Compare the retained sentence between the start and end cues.',
      credit:[meta.credit,meta.license,meta.datasetUrl,'EN_S001_A_001 and EN_S002_A_001 with synthesized cues and added pauses.',
        'https://creativecommons.org/licenses/by/4.0/'].join(' '),
      source,baseline:b.asset,candidate:other.asset,timestamps:[3.2,3.6,4.2],questions:[spec.question,'Can you hear the complete sentence exactly once in each version?'],
      measurements:{baseline:{...b.measurements,action:spec.action},candidate:{...other.measurements,action:spec.other.action},humanReview:'REVIEW_REQUIRED',
        comparison:'Same installed candidate, alternative selections. The untreated historical render is measured separately.',windows,
        historical:{version:a.asset.version,sha256:a.asset.sha256,measurements:a.measurements}}});
  } else review.push({id:spec.id,brief:'Check the original and retained words in order. Synthetic timing is intentionally separated.',
    source,baseline:a.asset,candidate:b.asset,timestamps:[3.2,6.2],questions:[spec.question,'Are any neighboring words clipped?'],
    measurements:{baseline:a.measurements,candidate:b.measurements,group:b.group,humanReview:'REVIEW_REQUIRED'}});
  await writeFile(join(output,'cases.json'),JSON.stringify(review,null,2));
  console.log(spec.id,a.measurements.decodedFrames,b.measurements.decodedFrames,a.measurements.missedCorrections,b.measurements.missedCorrections);
  assert.equal(a.measurements.falseRemovals + b.measurements.falseRemovals + b.measurements.missedCorrections,0);
  assert.equal(a.measurements.missedCorrections,spec.remove ? spec.remove[1]-spec.remove[0] : 0);
  assert.equal(a.measurements.residualErrors.length,0);
  assert.equal(b.measurements.technical,'PASS');
}
