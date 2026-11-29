// Usage: node --import tsx run-transcription-ami.mjs ASSET_DIR MEETING START PYTHON MODEL_DIR NEW_OUTPUT_DIR [INITIAL_PROMPT]
// Audio and annotation archives must already be present and match pinned hashes. No native editor is used.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpus, parseAmiWords, verifyAsset } from './corpus.mjs';
import { assessTranscription } from './transcription-metrics.mjs';

export function referenceWindow(words, start, duration) {
  if(!Array.isArray(words)||!Number.isFinite(start)||!Number.isFinite(duration)||start<0||duration<=0) throw new Error('Invalid reference window');
  return words.filter(w=>Number.isFinite(w.start)&&Number.isFinite(w.end)&&w.end>w.start&&w.start>=start&&w.start<start+duration)
    .map(w=>({text:w.text,start:w.start-start,end:w.end-start,speaker:w.speaker}))
    .sort((a,b)=>a.start-b.start||a.end-b.end||a.speaker.localeCompare(b.speaker));
}

async function main(args) {
  const [assets,meeting,startArg,python,model,output,prompt]=args;
  if(!assets||!meeting||startArg===undefined||!python||!model||!output||args.length>7) throw new Error('Expected assets, meeting, start, Python, model, new output, and optional prompt');
  const protocol=JSON.parse(await readFile(new URL('./transcription-windows.json',import.meta.url),'utf8'));
  const start=Number(startArg),window=protocol.windows.find(w=>w.meeting===meeting&&w.start===start);
  const corpus=await loadCorpus(),asset=corpus.assets.find(a=>a.kind==='audio'&&a.id===meeting);
  if(!window||!asset) throw new Error('Unknown pinned transcription window');
  const source=resolve(assets,asset.filename),archive=resolve(assets,protocol.annotation.filename);
  await verifyAsset(source,asset.sha256);await verifyAsset(archive,protocol.annotation.sha256);
  const reference=[];
  for(const speaker of 'ABCD') {
    const xml=execFileSync('unzip',['-p',archive,`words/${meeting}.${speaker}.words.xml`]).toString('latin1');
    reference.push(...await parseAmiWords(xml,speaker));
  }
  const selected=referenceWindow(reference,start,window.duration);
  await mkdir(output); // Refuse an existing output directory, preserving prior results.
  const sample=join(output,'window.wav'),prediction=join(output,'transcription.json');
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-ss',String(start),'-i',source,'-t',String(window.duration),'-ac','1','-ar','16000','-c:a','pcm_s16le',sample]);
  const script=fileURLToPath(new URL('./transcribe-local.py',import.meta.url));
  const argv=[script,sample,model,prediction,...(prompt===undefined?[]:['--initial-prompt',prompt])];
  const run=spawnSync(python,argv,{encoding:'utf8',maxBuffer:32*1024*1024,env:{...process.env,HF_HUB_OFFLINE:'1'}});
  if(run.error) throw run.error;if(run.status!==0) throw new Error(`Local transcription failed: ${run.stderr}`);
  const result=JSON.parse(await readFile(prediction,'utf8'));
  const sampleSha=createHash('sha256').update(await readFile(sample)).digest('hex');
  if(result.audioSha256!==sampleSha) throw new Error('Transcribed sample digest changed');
  const metrics=assessTranscription(selected,result.hypothesis);
  const report={version:1,meeting,windowSeconds:[start,start+window.duration],sourceSha256:asset.sha256,annotationSha256:protocol.annotation.sha256,
    sampleSha256:sampleSha,modelWeightsSha256:result.modelWeightsSha256,modelConfigSha256:result.modelConfigSha256,backend:result.backend,
    backendVersion:result.backendVersion,language:result.language,initialPrompt:result.initialPrompt,referenceTiming:'automatic-alignment',
    ffmpegVersion:execFileSync('ffmpeg',['-version'],{encoding:'utf8'}).split('\n')[0],metrics,
    warning:'Exploratory mixed-speaker screening; timestamps are automatically aligned, and insertions or unmatched words are not verified hallucinations.'};
  await writeFile(join(output,'case.json'),JSON.stringify({case:meeting,offset:start,reference:selected,hypothesis:result.hypothesis},null,2)+'\n',{flag:'wx'});
  await writeFile(join(output,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  process.stdout.write(JSON.stringify(report,null,2)+'\n');
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])) await main(process.argv.slice(2));
