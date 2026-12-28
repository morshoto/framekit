// node run-speech-edges.mjs INSTALLED_032_CLI INSTALLED_CANDIDATE_CLI ASSETS NEW_DIRECTORY [--pause]
// ASSETS contains verified Prosodic ABX sample-00.wav, sample-01.wav and AMI EN2002a.wav.
// Reference spans for read speech protect the full recordings. Word timing is not inferred.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hash, installedFixture, time } from './installed-fixture.mjs';
import { verifyAsset } from './corpus.mjs';
import { estimateOffsetFrames } from './music-quality.mjs';

const pauseMode = process.argv[6] === '--pause';
const [baseline,candidate,assets,output] = process.argv.slice(2,6).map(arg => resolve(arg));
if (!output || baseline === candidate) throw new Error('Expected distinct package CLIs, asset directory and new output');
const readJson = async path => JSON.parse(await readFile(path,'utf8'));
const identity = cli => readJson(join(dirname(cli),'../dist-package/apps/mcp-server/src/build-identity.json'));
const before = await identity(baseline), after = await identity(candidate);
assert.equal(before.version,'0.3.2');
const natural = await readJson(new URL('./human-timing-case.json',import.meta.url));
const sampleA = join(assets,'sample-00.wav'), sampleB = join(assets,'sample-01.wav'), ami = join(assets,'EN2002a.wav');
await verifyAsset(sampleA,'8b817f7f4869b27eaecf0d6a90c1b33e7a64ce208b927c31196d370d4b20b318');
await verifyAsset(sampleB,'49d1d0ebe63c00b7c89db3dc74fe0d78776465dccd7bd82743fa373a3a8c2db7');
await verifyAsset(ami,'a15017d0d3c871866971ee178052a0ce3a7e44d6fbf89fc23dcab326511b65f5');
await mkdir(output);

const ffmpeg = args => execFileSync('ffmpeg',['-nostdin','-v','error',...args],{maxBuffer:8*1024*1024});
const encode = (path,duration,audio) => ffmpeg(['-f','lavfi','-i',`color=c=0x193051:r=30:s=640x360:d=${duration}`,
  ...audio,'-t',String(duration),'-ar','48000','-ac','2','-c:a','aac','-c:v','libx264','-preset','ultrafast','-threads','1',path]);
const decode = path => {
  const bytes = ffmpeg(['-i',path,'-ac','1','-ar','48000','-f','f32le','pipe:1']);
  return new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);
};
const read = join(output,'read.mp4'), meeting = join(output,'ami.mp4');
encode(meeting,30,['-ss','60','-i',ami,'-map','0:v:0','-map','1:a:0']);
encode(read,7,['-i',sampleA,'-i',sampleB,'-filter_complex',
  '[1:a]aresample=48000,apad=whole_dur=4[a];[2:a]aresample=48000,apad=whole_dur=3[b];[a][b]concat=n=2:v=0:a=1[out]',
  '-map','0:v:0','-map','[out]']);
const speech = (text,start,end) => ({ text,start,end,confidence:0.99 });
const proposal = (first,last,intent) => [{ startTime:time(first,30),durationTime:time(last-first,30),
  intent,rationale:'Check both word edges against the proposed removal.' }];
const cutRefinement = {guardFrames:6,maxAdjustmentFrames:8};
const pausePolicy = { minimumGapSeconds:1, targetPauseSeconds:0.6 };
const fixed = { ...(pauseMode ? {first:74,last:111,expectedFrames:173,pausePolicy,maxErrorFrames:1}
  : {first:71,last:114,expectedFrames:167}), minimumCorrelation:0.85, maximumLevelChangeDb:3,
  sourceSha256:await hash(read), meetingSha256:await hash(meeting) };
await writeFile(join(output,'protocol.json'),JSON.stringify({before,after,fixed,cutRefinement},null,2));

const withheld = await installedFixture({cli:candidate,directory:join(output,'regression'),video:meeting,duration:30,
  words:[speech('either',20.16,20.4),speech('open',20.4,20.9),speech('open',20.9,22)],
  vadSegments:[{ kind:'speech',start:19.106,end:21.118 }] }, async ({call,input}) => {
  const result = await call('headless.decision.plan',{...input,agentCutProposals:proposal(610,616,'semantic'),cutRefinement});
  assert.equal(result.status,'available',result.reason);
  assert.ok(!result.plan.decisions.some(d => d.kind === 'agent-cut'));
  const refusal = result.plan.decisions.find(d => d.kind === 'cut-unavailable' && d.refinement);
  assert.equal(refusal.refinement.status,'review-required');
  return refusal.refinement;
});

async function run(cli,version,refine) {
  const directory = join(output,refine ? 'candidate' : 'baseline');
  const words = [speech('I read the abstract before the full article.',0,2.16),speech("It's hard to abstract the main idea from his long story.",4,6.98)];
  return installedFixture({cli,directory,video:read,duration:7,words,
    vadSegments:words.map(({start,end})=>({start,end,kind:'speech'}))}, async ({call,input,projectId,sequenceId,render}) => {
    const request = {...input,caption:{...input.caption,maxCharsPerLine:64},
      ...(pauseMode ? (refine ? {pausePolicy} : {}) : {agentCutProposals:proposal(63,122,'silence'),...(refine ? {cutRefinement} : {})})};
    const beforeEdit = (await call('headless.project.inspect',{projectId})).timeline;
    if (pauseMode && refine) {
      const marked = await call('headless.decision.plan',{...request,pausePolicy:{...pausePolicy,protectedRanges:[{start:2.6,end:2.9}]}});
      assert.equal(marked.status,'available',marked.reason);
      assert.ok(marked.plan.decisions.some(d => d.kind === 'cut-unavailable' && d.pause?.kind === 'protected'));
      assert.ok(!marked.plan.decisions.some(d => d.kind === 'cut'));
    }
    const result = await call('headless.decision.plan',request);
    let revision = input.revision, evidence, undoId;
    if (refine) {
      assert.equal(result.status,'available',result.reason);
      const candidateIndex = result.plan.decisions.findIndex(d => d.kind === (pauseMode ? 'cut' : 'agent-cut'));
      const decision = result.plan.decisions[candidateIndex];
      evidence = decision.refinement;
      assert.equal(evidence.status,pauseMode ? 'unchanged' : 'adjusted');
      if (pauseMode) evidence = { ...evidence,pause:decision.pause };
      assert.equal(decision.range.start,fixed.first/30);
      assert.equal(decision.range.end,fixed.last/30);
      const preview = await call('headless.decision.approved-preview-cut',{...request,candidateIndex,planDigest:result.plan.planDigest});
      const applied = await call('headless.decision.approved-execute-cut',{projectId,sequenceId,previewToken:preview.previewToken,approved:true});
      assert.equal(applied.status,'applied');
      const edited = (await call('headless.project.inspect',{projectId})).timeline;
      revision = edited.revision;
      undoId = applied.edit.undoId;
      if (pauseMode) {
        const target = {projectId,sequenceId,expectedRevision:revision};
        const brief = await call('headless.brief.inspect',target);
        await call('headless.brief.accept',{...target,expectedDigest:brief.record.digest,confirmed:true});
        const pin = async kind => (await call('headless.analysis.pin',{...target,mediaId:input.speechRef.source.mediaId,
          range:{start:0,end:7},kind})).ref;
        const renewed = {...request,revision,speechRef:await pin('speech'),vadRef:await pin('vad')};
        assert.equal(edited.sequence.occurrences.length,2);
        for (const occurrence of edited.sequence.occurrences) {
          const again = await call('headless.decision.plan',{...renewed,occurrenceId:occurrence.id});
          assert.equal(again.status,'available',again.reason);
          assert.ok(!again.plan.decisions.some(d => d.kind === 'cut'));
        }
        evidence.replannedOccurrences = edited.sequence.occurrences.length;
      }
    } else if (pauseMode) {
      assert.equal(result.status,'available',result.reason);
      evidence = 'Untreated speech for pacing comparison.';
    } else {
      assert.equal(result.status,'unavailable');
      assert.match(result.reason,/AGENT_CUT_PARTIAL_WORD/);
      evidence = result.reason;
    }
    const path = join(directory,'read.mp4');
    await render(revision,path);
    const count = Number(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-count_frames',
      '-show_entries','stream=nb_read_frames','-of','csv=p=0',path],{encoding:'utf8'}).trim());
    assert.equal(count,refine ? fixed.expectedFrames : 210);
    const source = decode(read), rendered = decode(path);
    const windows = [[1.66,2.16],[4,4.5]].map(([start,end]) => {
      const ref = source.subarray(start*48000,end*48000);
      const offset = start*48000-(refine && start >= 4 ? (fixed.last-fixed.first)*1600 : 0);
      const correlation = estimateOffsetFrames(ref,rendered,offset,1600,0)?.correlation;
      const power = x => x.reduce((sum,v)=>sum+v*v,0);
      const changeDb = 10*Math.log10(power(rendered.subarray(offset,offset+ref.length))/power(ref));
      assert.ok(correlation >= fixed.minimumCorrelation && Math.abs(changeDb)<=fixed.maximumLevelChangeDb);
      return {start,end,correlation,changeDb};
    });
    let measuredPause;
    if (pauseMode) {
      // Search the source neighborhood without using operation times or renderer readback.
      const align = (start,end) => estimateOffsetFrames(source.subarray(start*48000,end*48000),rendered,start*48000,1600,58);
      const left = align(1.66,2.16), right = align(4,4.5);
      assert.ok(left?.correlation >= fixed.minimumCorrelation && right?.correlation >= fixed.minimumCorrelation);
      const remainingFrames = (4-2.16)*30 + right.offsetFrames - left.offsetFrames;
      const targetFrames = (refine ? pausePolicy.targetPauseSeconds : 4-2.16)*30;
      assert.ok(Math.abs(remainingFrames-targetFrames) <= fixed.maxErrorFrames);
      measuredPause = {left,right,remainingFrames,targetFrames};
    }
    if (undoId) {
      const undo = await call('headless.edit.undo',{projectId,sequenceId,undoId,expectedRevision:revision});
      assert.equal(undo.verification.verified,true);
      assert.deepEqual(undo.project.timeline.sequence,beforeEdit.sequence);
      evidence.sequenceRestored = true;
    }
    return { asset:{path,sha256:await hash(path),version}, count, windows, evidence, measuredPause };
  });
}

const a = await run(baseline,before.commit,false), b = await run(candidate,after.commit,true);
await verifyAsset(read,fixed.sourceSha256);
await verifyAsset(meeting,fixed.meetingSha256);
const measurements = {fixed,withheld,baseline:a,candidate:b,provider:'fixture-vad@1',humanReview:'REVIEW_REQUIRED',
  limitation:'Mixed speaker AMI timing is disputed. Read-speech boundaries are full clip edges. No speech recognition or listening established.'};
await writeFile(join(output,'report.json'),JSON.stringify(measurements,null,2));
await writeFile(join(output,'cases.json'),JSON.stringify([{id:pauseMode ? 'read-pause' : 'read-boundary',brief:'Shorten the gap between two complete read sentences.',
  source:{path:read,sha256:fixed.sourceSha256},baseline:a.asset,candidate:b.asset,timestamps:[2.16,4],
  credit:natural.credit+', CC BY 4.0. Resampled and edited. '+natural.datasetUrl+' https://creativecommons.org/licenses/by/4.0/',
  questions:['Does the end of “article” sound intact?', 'Does “It’s” start cleanly?', 'Which pause sounds more natural?'],measurements}],null,2));
console.log(JSON.stringify(measurements,null,2));
