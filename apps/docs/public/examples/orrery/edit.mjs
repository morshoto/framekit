import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import assert from 'node:assert/strict';

const folder = fileURLToPath(new URL('.', import.meta.url));
const pkg = join(folder, 'node_modules/@morshoto/framekit');
const build = JSON.parse(readFileSync(join(pkg, 'dist-package/apps/mcp-server/src/build-identity.json')));
assert.equal(build.version, '0.3.2');
assert.equal(build.commit, '96ea66102fa659ad06e966489084172dea3aa5b8');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const expected = Object.fromEntries(readFileSync(join(folder, 'sources.sha256'),'utf8').trim().split('\n').map(row => {
  const [hash, file] = row.split(/\s+/); return [file,hash];
}));
const shots = ['wide', 'detail', 'overhead'];
for (const shot of shots) assert.equal(digest(join(folder,shot+'.mp4')),expected[shot+'.mp4']);
const state = mkdtempSync(join(folder,'edit-')), outputPath = join(state,'orrery.mp4');
const guard = join(state,'guard.log');
const client = new Client({name:'framekit-orrery',version:'1.0.0'});
const transport = new StdioClientTransport({command:process.execPath, args:[join(pkg,'bin/framekit.mjs'),'mcp','--headless'],
  env:{PATH:process.env.PATH, HOME:state, FRAMEKIT_EDITOR:'fixture', FRAMEKIT_AUTO_CONNECT:'0',
    FRAMEKIT_FINAL_CUT_SOCKET:join(state,'unavailable.sock'), FRAMEKIT_FINAL_CUT_HEADLESS:'1',
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES:'0', FRAMEKIT_TELEMETRY_MODE:'off', FRAMEKIT_STATE_DIR:join(state,'state'),
    NODE_OPTIONS:'--require='+JSON.stringify(join(folder,'deny-connect.cjs')), FRAMEKIT_TUTORIAL_GUARD:guard}});
const projectId='orrery',sequenceId='cut', t=n=>({value:String(n),timescale:'24'});
const record={build,sources:expected,calls:[],status:'initial'};
const save=()=>writeFileSync(join(state,'evidence.json'),JSON.stringify(record,null,2));
async function call(name,args) {
  const result=await client.callTool({name,arguments:args});
  if(result.isError)throw Error(name+' failed. Stop and review the disposable project.');
  record.calls.push(name);
  return JSON.parse(result.content[0].text);
}
const timeline={schemaVersion:1,project:{id:projectId,name:'The Orrery'},sequence:{id:sequenceId,name:'Nine seconds',
  durationTime:t(0),frameDuration:t(1),occurrences:[],storyElements:[],markers:[],captions:[],titles:[],transitions:[]},
  resources:[],revision:{id:'r0',sequence:0,timestamp:new Date().toISOString()}};
const frames=time=>Number(time.value)*24/Number(time.timescale);
const summarize=tl=>tl.sequence.occurrences.map(o=>({id:o.id,source:frames(o.sourceStartTime),start:frames(o.startTime),length:frames(o.durationTime)}));
async function run() {
  await client.connect(transport);
  console.log('Framekit '+build.version+'   /   '+build.commit.slice(0,8)+'   /   headless');
  const created=await call('headless.project.create',{timeline});
  let revision=created.timeline.revision;
  record.before=summarize(created.timeline);
  console.log('headless.project.create       0 clips');
  const operations=[];
  for(const [index,id] of shots.entries()) {
    const name=id+'.mp4', registered=await call('headless.media.register',{projectId,sourcePath:join(folder,name),expectedRevision:revision});
    assert.equal(registered.resource.sourceDigest.replace(/^sha256:/,''),expected[name]);
    revision=registered.project.timeline.revision;
    console.log('headless.media.register       '+name.padEnd(15)+' SHA-256 OK');
    operations.push({type:'insert-occurrence',occurrence:{id,name:id,mediaId:registered.resource.id,track:0,role:'video',
      startTime:t(index*72),sourceStartTime:t(12),durationTime:t(72)}});
  }
  const preview=await call('headless.edit.approved-preview',{projectId,sequenceId,expectedRevision:revision,operations});
  const inspected=await call('headless.project.inspect',{projectId});
  assert.deepEqual(inspected.timeline.revision,revision);
  assert.deepEqual(summarize(inspected.timeline),[]);
  record.status='previewed';record.preview=summarize(preview.after.timeline);
  assert.deepEqual(record.preview,shots.map((id,i)=>({id,source:12,start:i*72,length:72})));
  record.previewRevision=revision.sequence;save();
  console.log('headless.edit.approved-preview');
  console.log('Shot           Source frames    Timeline frames');
  for(const shot of record.preview)console.log(shot.id.padEnd(15)+('[12, 84)').padEnd(17)+'['+shot.start+', '+(shot.start+shot.length)+')');
  console.log('3 shots  /   216 frames   /   24 fps   /   9.00 s');
  console.log('Output: orrery.mp4   /   1280 x 720   /   AAC');
  const rl=createInterface({input:process.stdin,output:process.stdout});
  const answer=await rl.question('Approve this exact preview? Type yes: ');rl.close();
  if(!process.stdout.isTTY) console.log(answer==="yes" ? "yes" : "declined");
  if(answer!=='yes'){record.status='declined';save();console.log('Stopped before execution. No video was rendered.');return;}
  const edit=await call('headless.edit.approved-execute',{projectId,sequenceId,previewToken:preview.previewToken,approved:true});
  const after=(await call('headless.project.inspect',{projectId})).timeline;
  assert.deepEqual(edit.after.timeline.revision,after.revision);
  record.after=summarize(after);assert.deepEqual(record.after,record.preview);
  record.revision=after.revision.sequence;record.status='edited';save();
  console.log('headless.edit.approved-execute     3 clips');
  console.log('headless.project.inspect           preview matched');
  const result=await call('headless.render',{projectId,sequenceId,expectedRevision:after.revision,
    parameters:{outputPath,format:'mp4',width:1280,height:720,frameRate:{value:'24',timescale:'1'}}});
  record.status=result.status;save();
  assert.equal(result.status,'passed');
  console.log('headless.render                    '+result.status);
  for (const id of shots)assert.equal(digest(join(folder,id+'.mp4')),expected[id+'.mp4']);
  record.outputSha256=digest(outputPath);
  const entries=readFileSync(guard,'utf8').trim().split('\n');
  assert.ok(entries.length>0&&entries.every(v=>v==='guard active'));
  record.guardedProcesses=entries.length;record.nodeConnectAttempts=0;save();
  console.log('Source files unchanged             3 / 3');
  console.log('Output SHA-256                     '+record.outputSha256.slice(0,16));
  console.log('Saved in '+state.slice(folder.length));
}
try { await run(); } finally { await client.close(); }
