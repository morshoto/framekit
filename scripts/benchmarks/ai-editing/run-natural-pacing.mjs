// node run-natural-pacing.mjs INSTALLED_032_CLI INSTALLED_CANDIDATE_CLI WAV_DIRECTORY NEW_DIRECTORY
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {hash,installedFixture} from './installed-fixture.mjs';
import {loadPairedCases} from './paired-quality.mjs';
import {verifyAsset} from './corpus.mjs';
import {decode,ffmpeg,measureNatural} from './natural-pacing.mjs';

const [published,installed,assets,output]=process.argv.slice(2).map(arg=>resolve(arg));
if (!output || published===installed) throw new Error('Two installed CLIs, local WAVs and a new output directory required.');
const identity=async cli=>JSON.parse(await readFile(join(dirname(cli),'../dist-package/apps/mcp-server/src/build-identity.json'),'utf8'));
const historical=await identity(published),candidate=await identity(installed);
const manifest=new URL('./natural-pacing.json',import.meta.url);
const protocol=JSON.parse(await readFile(manifest,'utf8'));
assert.equal(historical.commit,protocol.historicalCommit);
assert.match(candidate.commit,/^[a-f0-9]{40}$/);
const {sources,sourceTimebase}=protocol;
const limits={...(await loadPairedCases()).limits,...protocol.limits};
const audio=id=>join(assets,id+(id.startsWith('cue-')?'.aiff':'.wav'));
for (const [id,sha] of Object.entries(sources.cuePcmSha256)) {
  assert.equal(createHash('sha256').update(decode(audio(id))).digest('hex'),sha,'Unexpected cue '+id);
}
const inputs={...sources.wavSha256,EN2002a:sources.ami.sha256};
for (const [id,digest] of Object.entries(inputs)) await verifyAsset(audio(id),digest);
await mkdir(output);
const save=(name,value)=>writeFile(join(output,name+'.json'),JSON.stringify(value,null,2));
await save('protocol',{...protocol,limits,historical,candidate,manifestSha256:await hash(manifest)});

function assemble(spec,video) {
  const filters=spec.clips.map(({delayMs,fromSeconds,untilSeconds,gainDb},i)=>{
    const trim=untilSeconds===undefined?'':'atrim=start='+fromSeconds+':end='+untilSeconds+',asetpts=PTS-STARTPTS,';
    const volume=gainDb===undefined?'':'volume='+gainDb+'dB,';
    return '['+(i+1)+':a]'+trim+volume+'adelay='+delayMs+':all=1[w'+i+']';
  });
  const labels=spec.clips.map((_,i)=>'[w'+i+']');
  if (spec.bed) {
    const tone=spec.bed.hz.map(hz=>'sin(2*PI*'+hz+'*t)').join('+');
    filters.push('aevalsrc='+spec.bed.amplitude+'*('+tone+'):s=48000:d='+spec.duration+'[bed]');
    labels.push('[bed]');
  }
  filters.push(labels.join('')+'amix=inputs='+labels.length+':normalize=0,apad[out]');
  ffmpeg(['-f','lavfi','-i','color=c=0x163453:s=640x360:r=30:d='+spec.duration,
    ...spec.clips.flatMap(clip=>['-i',audio(clip.source)]),'-filter_complex',filters.join(';'),'-map','0:v','-map','[out]',
    '-t',String(spec.duration),'-c:v','libx264','-preset','ultrafast','-threads','1','-c:a','aac','-b:a','192k','-ar','48000','-ac','1',video]);
}

const review=[],results=[];
for (const spec of protocol.cases) {
  const {duration,id,brief,questions}=spec;
  const video=join(output,id+'.mp4');
  assemble(spec,video);
  const source={path:video,sha256:await hash(video)};
  const pcm=decode(video);
  const words=spec.words.map(([text,a,b])=>({text,start:a/30,end:b/30,confidence:0.99}));
  const vadSegments=words.map(({start,end})=>({kind:'speech',start,end}));
  if (spec.breath) vadSegments.push({kind:'breath',start:spec.breath[0]/30,end:spec.breath[1]/30});
  vadSegments.sort((a,b)=>a.start-b.start);
  const pacing={...protocol.policy,...(spec.protectedRanges?{protectedRanges:spec.protectedRanges}:{}),...(spec.includeHesitations?{includeHesitations:true}:{})};
  async function run(mode,choice=spec) {
    const old=mode==='historical',cli=old?published:installed;
    const directory=join(output,id+'-'+mode+(choice===spec?'':'-'+choice.action));
    const cut=old?null:choice[mode];
    return installedFixture({cli,directory,video,duration,words,vadSegments,sourceTimebase},
      async({call,input,render,projectId,sequenceId,briefDigest})=>{
        const prior=(await call('headless.project.inspect',{projectId})).timeline;
        let revision=input.revision,undoId,decision;
        if (!old) {
          const plan=async takeReview=>{
            const result=await call('headless.decision.plan',{...input,takeReview});
            assert.equal(result.status,'available',result.reason);
            return result.plan;
          };
          const review=await plan({});
          const group=review.decisions.find(d=>d.kind==='take-review' && d.group.actions.includes(choice.action))?.group;
          assert.ok(group,JSON.stringify(review.decisions.filter(d=>d.kind==='take-review')));
          const selection={groupId:group.id,action:choice.action};
          const prepare=async takeReview=>{
            const chosen=await plan(takeReview);
            const cuts=chosen.decisions.filter(d=>d.kind==='agent-cut' || d.kind==='cut');
            assert.equal(cuts.length,1);
            decision=cuts[0];
            const args={...input,takeReview,candidateIndex:chosen.decisions.indexOf(decision),planDigest:chosen.planDigest};
            const preview=await call('headless.decision.approved-preview-cut',args);
            assert.deepEqual(preview.pacing,decision.pacing);
            return preview;
          };
          const execute=previewToken=>call('headless.decision.approved-execute-cut',{projectId,sequenceId,previewToken,approved:true});
          const initial=await prepare({selection});
          const preview=mode==='combined'?await prepare({selection,pacing}):initial;
          if (mode==='combined') {
            await assert.rejects(execute(initial.previewToken),/DECISION_PREVIEW_INVALID/);
            if (spec.hold) assert.equal(preview.pacing.kind,spec.hold);
          }
          assert.deepEqual([decision.range.start,decision.range.end].map(t=>Math.round(t*30)),cut,id);
          assert.ok(!choice.protectedIntervals.some(([a,b])=>a<cut[1] && b>cut[0]));
          const applied=await execute(preview.previewToken);
          assert.equal(applied.status,'applied');
          await assert.rejects(execute(preview.previewToken),/DECISION_PREVIEW_INVALID/);
          revision=applied.edit.after.timeline.revision;
          undoId=applied.edit.undoId;
        }
        const path=join(directory,'render.mp4');
        await render(revision,path);
        const measured=measureNatural(spec,pcm,path,cut,limits);
        if (undoId) {
          const undo=await call('headless.edit.undo',{projectId,sequenceId,expectedRevision:revision,undoId});
          assert.equal(undo.verification.verified,true);
          assert.deepEqual(undo.project.timeline.sequence,prior.sequence);
          assert.deepEqual(measured.words.filter(w=>w.retained).map(w=>w.text),choice.expectedRetained);
        }
        const timing=mode==='combined' && !spec.hold;
        if (timing && (measured.remainingFrames===null || Math.abs(measured.remainingFrames-pacing.targetPauseSeconds*30)>limits.pauseToleranceFrames)) {
          measured.technical='FAIL';
        }
        return {asset:{path,sha256:await hash(path),version:old?historical.commit:candidate.commit},
          measured:{...measured,briefDigest,cut,pacing:decision?.pacing,sequenceRestored:!!undoId}};
      });
  }
  const original=await run('historical');
  const choices=[];
  for (const choice of spec.alternatives??[spec]) {
    const take=await run('takeOnly',choice),combined=await run('combined',choice);
    if (spec.hold) assert.equal(take.asset.sha256,combined.asset.sha256);
    choices.push({action:choice.action,take,combined});
    console.log(id,choice.action,...[original,take,combined].map(r=>[r.measured.technical,r.measured.remainingFrames]));
    if ([original,take,combined].some(r=>r.measured.technical!=='PASS')) process.exitCode=1;
  }
  await verifyAsset(video,source.sha256);
  results.push({id,source,original,choices});
  await save('measurements',results);
  if (spec.technicalOnly) continue;
  const measurements={comparison:spec.alternatives?{baseline:choices[1].action,candidate:choices[0].action}
    :{baseline:spec.hold?'untreated':'take-only',candidate:spec.hold?'preserved pause':'paced'},
    humanReview:'REVIEW_REQUIRED'};
  const credit=[sources.credit,sources.license,sources.dataset,...spec.clips.map(c=>c.source),
    ...(spec.clips.some(c=>c.source==='EN2002a')?[sources.ami.credit,sources.ami.url]:[]),
    'Edited read recordings and pauses. '+sources.licenseUrl].join(' ');
  const left=spec.hold?original:choices[1]?.combined??choices[0].take;
  const right=choices[0].combined;
  const cut=spec.alternatives?.[0]??spec;
  async function listeningCopy(asset,label) {
    const path=join(output,id+'-'+label+'.wav');
    ffmpeg(['-i',asset.path,'-map_metadata','-1','-vn','-c:a','pcm_f32le',path]);
    assert.deepEqual(decode(path),decode(asset.path));
    return {path,sha256:await hash(path),version:asset.version};
  }
  review.push({id,brief,questions,credit,blindAudio:true,source:await listeningCopy(source,'source'),
    baseline:await listeningCopy(left.asset,'left'),candidate:await listeningCopy(right.asset,'right'),
    ratings:['intelligibility','rhythm'],timestamps:[cut.combined[0]/30,cut.takeOnly[0]/30],measurements});
  await save('review-cases',review);
}
