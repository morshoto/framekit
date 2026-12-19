// node run-paired-quality.mjs INSTALLED_032_ROOT INSTALLED_CANDIDATE_ROOT ASSET_DIRECTORY_OR_DASH NEW_OUTPUT
// Use extract-human-targets.py with human-timing-case.json and its verified public parquet.
// Programmatic approvals apply only to the disposable fixture projects below.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { verifyAsset } from './corpus.mjs';
import { loadPairedCases, markerSamples, scoreRender, compareScores, inspectFrameOrder } from './paired-quality.mjs';
import { buildReview } from './paired-review.mjs';

const [baselineArg,candidateArg,assetsArg,outputArg] = process.argv.slice(2);
if (!outputArg || process.argv.length !== 6) throw new Error('Expected installed baseline, candidate, asset directory or dash and new output directory');
const output = resolve(outputArg);
const spec = await loadPairedCases();
const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const ffmpeg = args => execFileSync('ffmpeg',['-nostdin','-v','error',...args],{maxBuffer:16*1024*1024});
const time = frames => ({ value:String(frames), timescale:'30' });
const save = (file,data) => writeFile(join(output,file), JSON.stringify(data,null,2)+'\n');
const readJson = async path => JSON.parse(await readFile(path,'utf8'));
const version = tool => execFileSync(tool,['-version'],{encoding:'utf8'}).split('\n')[0];

async function hasAsset(filename) {
  if (assetsArg === '-') return false;
  try { return (await stat(resolve(assetsArg,filename))).isFile(); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function prepareSource(item) {
  const path = join(output,item.id+'.mp4');
  const audio = join(output,item.id+'.f32');
  let dialogue;
  if (item.natural) {
    const file = resolve(assetsArg,item.natural.filename);
    await verifyAsset(file, item.natural.sha256);
    ffmpeg(['-ss',String(item.natural.offset),'-i',file,'-af','apad','-t',String(item.frames/30),'-ar','48000','-ac','1','-f','f32le',audio]);
    if (item.musicAmplitude) {
      const bytes = await readFile(audio);
      dialogue = new Float32Array(bytes.buffer,bytes.byteOffset,bytes.length/4);
      const bed = markerSamples(item,'music');
      assert.equal(dialogue.length,bed.length);
      for (let i=0; i<bed.length; i++) bed[i] += dialogue[i];
      await writeFile(audio,new Uint8Array(bed.buffer));
    }
  } else {
    await writeFile(audio, new Uint8Array(markerSamples(item).buffer));
  }
  execSource(path,audio,item.frames);
  return { source:{path, sha256:await sha(path), pcmSha256:await sha(audio)}, dialogue };
}

function execSource(path,audio,frames) {
  // Each frame carries its own ten-bit position. Check this independently after rendering.
  // Restrict the changing pattern to a four-pixel strip to avoid full-screen flicker.
  const code = 'geq=lum=if(lt(Y\\,4)*bitand(N\\,pow(2\\,floor(X/32)))\\,205\\,45):cb=128:cr=128';
  ffmpeg(['-f','lavfi','-i','color=s=320x180:r=30','-f','f32le','-ar','48000','-ac','1','-i',audio,
    '-vf',code,'-t',String(frames/30),'-c:v','libx264','-preset','ultrafast','-threads','1','-c:a','aac','-ac','2',path]);
}

function decode(path) {
  const data = ffmpeg(['-i',path,'-map','0:a:0','-ar','48000','-ac','1','-f','f32le','pipe:1']);
  return new Float32Array(data.buffer,data.byteOffset,data.length/4);
}

function videoFacts(path) {
  const probe = JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_frames',
    '-show_entries','frame=best_effort_timestamp_time','-of','json',path],{encoding:'utf8'}));
  const pixels = ffmpeg(['-i',path,'-vf','crop=320:4:0:0,scale=10:1:flags=neighbor','-fps_mode','passthrough',
    '-pix_fmt','gray','-threads','1','-f','rawvideo','pipe:1']);
  assert.equal(pixels.length,probe.frames.length*10);
  return {
    timestamps:probe.frames.map(frame => Number(frame.best_effort_timestamp_time)),
    positions:probe.frames.map((_,i) => pixels.subarray(i*10,i*10+10).reduce((sum,n,k) => sum + (n>127 ? 2**k : 0),0)),
  };
}

async function installed(root,side) {
  const dir = join(output,side);
  await mkdir(dir);
  const entry = join(resolve(root),'dist-package','apps','mcp-server','src');
  const identity = await readJson(join(entry,'build-identity.json'));
  const manifest = await readJson(join(resolve(root),'package.json'));
  assert.equal(manifest.name,'@morshoto/framekit');
  assert.equal(manifest.version,identity.version);
  assert.match(identity.commit,/^[a-f0-9]{40}$/);
  if (side === 'baseline') {
    assert.equal(identity.version,'0.3.2');
    assert.equal(identity.commit,'96ea66102fa659ad06e966489084172dea3aa5b8');
  }
  // Use only the packaged entrypoint, isolated state and the offline editor profile.
  const env = { PATH:process.env.PATH, HOME:dir, TMPDIR:dir, FRAMEKIT_EDITOR:'headless',
    FRAMEKIT_AUTO_CONNECT:'0', FRAMEKIT_FINAL_CUT_HEADLESS:'1', FRAMEKIT_FINAL_CUT_NATIVE_WRITES:'0',
    FRAMEKIT_FINAL_CUT_SOCKET:join(dir,'missing.sock'), FRAMEKIT_STATE_DIR:join(dir,'state'), FRAMEKIT_TELEMETRY_MODE:'off' };
  const client = new Client({name:'paired-editorial-qa',version:'1.0.0'});
  const transport = new StdioClientTransport({command:process.execPath,args:[join(entry,'main.js')],env,cwd:dir,stderr:'pipe'});
  await client.connect(transport);
  async function call(name,args) {
    assert.ok(name.startsWith('headless.'));
    const res = await client.callTool({name,arguments:args});
    if (res.isError || res.content[0]?.type !== 'text') throw new Error(`${name}: ${JSON.stringify(res.content)}`);
    return JSON.parse(res.content[0].text);
  }
  return { identity, call, dir, close:()=>client.close() };
}

async function render(session,item,source,cut,dialogue,suffix='') {
  const { call, identity, dir } = session;
  const projectId = 'paired-'+item.id+suffix, sequenceId = 'seq';
  const timeline = { schemaVersion:1, project:{id:projectId,name:item.id}, sequence:{ id:sequenceId,
    name:'Fixture', durationTime:time(0), frameDuration:time(1), occurrences:[],storyElements:[],markers:[],captions:[],titles:[],transitions:[] },
    resources:[],revision:{id:'initial',sequence:0,timestamp:'2026-10-05T00:00:00.000Z'} };
  const created = await call('headless.project.create',{timeline});
  await verifyAsset(source.path,source.sha256);
  const media = await call('headless.media.register',{projectId,sourcePath:source.path,expectedRevision:created.timeline.revision});
  const spans = cut ? [[0,cut[0]],[cut[1],item.frames]].filter(([a,b]) => a < b) : [[0,item.frames]];
  const clips = spans.map(([a,b],i) => ({id:'clip-'+i,mediaId:media.resource.id,sourceStartTime:time(a),durationTime:time(b-a)}));
  const request = {projectId,sequenceId,expectedRevision:media.project.timeline.revision,edit:{schemaVersion:1,clips}};
  const preview = await call('headless.edit-json.preview',request);
  const observed = preview.after.timeline.sequence.occurrences;
  assert.equal(observed.length,clips.length);
  for (const [i,clip] of clips.entries()) {
    assert.equal(observed[i].mediaId,clip.mediaId);
    for (const key of ['sourceStartTime','durationTime']) {
      const t = observed[i][key];
      assert.equal(BigInt(t.value)*30n, BigInt(clip[key].value)*BigInt(t.timescale));
    }
  }
  const executed = await call('headless.edit-json.execute',{...request,approved:true,planDigest:preview.planDigest});
  assert.equal(executed.committed,true);
  const path = join(dir,item.id+suffix+'.mp4');
  const result = await call('headless.render',{projectId,sequenceId,expectedRevision:executed.after.timeline.revision,
    parameters:{outputPath:path,format:'mp4',width:320,height:180,frameRate:{value:'30',timescale:'1'}}});
  assert.equal(result.status,'passed');
  await verifyAsset(source.path,source.sha256);
  const { timestamps, positions } = videoFacts(path);
  const score = scoreRender(item,cut,decode(source.path),decode(path),timestamps,spec.limits,dialogue);
  const { orderValid, observedRemovals } = inspectFrameOrder(positions,item.frames,cut);
  if (!orderValid) score.technical = 'FAIL';
  return { asset:{path,sha256:await sha(path),version:identity.version+'@'+identity.commit},
    score:{ ...score, orderValid, observedRemovals, planDigest:preview.planDigest, renderId:result.renderId } };
}

await mkdir(output);
const report = { version:1, protocol:spec, providers:{ node:process.version, ffmpeg:version('ffmpeg'), ffprobe:version('ffprobe'),
  analysis:'none, fixed fixture edits', telemetry:'off', native:'disabled', approval:'programmatic after fixture preview' }, results:[] };
const cases = [];
const baseline = await installed(baselineArg,'baseline');
try {
  const candidate = await installed(candidateArg,'candidate');
  try {
    report.packages = {baseline:baseline.identity,candidate:candidate.identity};
    for (const item of spec.cases) {
      if (item.natural && !await hasAsset(item.natural.filename)) {
        report.results.push({id:item.id,status:'UNSUPPORTED',reason:'Pinned human timing sample unavailable'});
        continue;
      }
      const {source,dialogue} = await prepareSource(item);
      await save(item.id+'-input.json',{ fixture:item, limits:spec.limits, manifestSha256:spec.sha256, source });
      const before = await render(baseline,item,source,item.baseline,dialogue);
      const after = await render(candidate,item,source,item.expectedRemoval,dialogue);
      // Isolate package changes by replaying the same control on both engines.
      const control = item.baseline === null && item.expectedRemoval === null ? before
        : await render(baseline,item,source,item.expectedRemoval,dialogue,'-same-edit');
      const measurements = { id:item.id, sourceSha256:source.sha256, pcmSha256:source.pcmSha256,
        baselineSha256:before.asset.sha256, candidateSha256:after.asset.sha256, baseline:before.score,
        candidate:after.score, comparison:compareScores(before.score,after.score), listening:'UNREVIEWED',
        sameEdit:{baseline:control.score, baselineSha256:control.asset.sha256, comparison:compareScores(control.score,after.score)} };
      report.results.push(measurements);
      cases.push({ id:item.id, brief:item.brief, source, baseline:before.asset, candidate:after.asset, measurements,
        credit:item.natural?.credit ?? 'Synthetic timing markers. No lexical or perceptual evidence.',
        timestamps:[(item.baseline?.[0] ?? item.expectedRemoval?.[0] ?? item.words[0][1])/30],
        questions:item.natural ? ['Is the entire word intelligible?', item.musicAmplitude ? 'Does the bed mask speech?' : 'Does the rhythm sound natural?']
          : [item.musicAmplitude ? 'Can you hear both markers over the bed?' : 'Do the marker edges and spacing match the brief?'] });
      console.log(item.id, before.score.technical, after.score.technical, measurements.comparison);
      await save('report.json',report);
    }
  } finally { await candidate.close(); }
} finally { await baseline.close(); }
await save('report.json',report);
await save('review-cases.json',cases);
await buildReview(cases,join(output,'review'));
if (report.results.some(r => r.candidate && (r.candidate.technical !== 'PASS'
    || r.sameEdit.comparison === 'REGRESSION' || !r.baseline.framesValid || !r.baseline.orderValid || !r.baseline.audioValid))) {
  process.exitCode = 1;
}
