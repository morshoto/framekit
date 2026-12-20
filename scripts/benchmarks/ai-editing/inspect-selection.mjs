// Offline 24 fps QA for straight cuts. Use only on trusted local files.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {basename,resolve} from 'node:path';
import {compareDecodedShot} from './selection-quality.mjs';

const [folder,submission] = process.argv.slice(2);
if (!folder || !submission) throw new Error('Usage: inspect-selection.mjs SOURCE_DIR APPROVED_SHOTS.json');
const {shots,output} = JSON.parse(readFileSync(submission,'utf8'));
if (!Array.isArray(shots) || !shots.length || shots.length > 32) throw new Error('Expected 1–32 shots');
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const frameBytes = 64*36*3;

function decode(path) {
  const sha256 = digest(path);
  const run = (binary,args) => execFileSync(binary,['-v','error',...args],{timeout:30000,maxBuffer:32*1024*1024});
  const {frames,streams} = JSON.parse(run('ffprobe',['-show_entries','stream=codec_type,start_time,sample_rate:frame=media_type,best_effort_timestamp_time,nb_samples','-of','json',path]));
  if (streams.length !== 2 || !streams.some(s => s.codec_type === 'audio') || !streams.some(s => s.codec_type === 'video')
    || !streams.every(s => Math.abs(Number(s.start_time)) <= .001)) throw new Error('Expected one zero-origin A/V pair');
  const pts = frames.filter(f=>f.media_type==='video').map(f=>Number(f.best_effort_timestamp_time));
  if (!pts.length || pts.length > 24*60 || !pts.every((t,i)=>Math.abs(t-i/24)<=.001)) throw new Error('Expected up to 60 seconds at 24 fps');
  const rate = Number(streams.find(s=>s.codec_type==='audio').sample_rate);
  let audioSamples = 0;
  for (const frame of frames.filter(f=>f.media_type==='audio')) {
    if (!Number.isSafeInteger(frame.nb_samples) || frame.nb_samples <= 0
      || !(Math.abs(Number(frame.best_effort_timestamp_time)-audioSamples/rate)<=.001)) throw new Error('Discontinuous audio PTS');
    audioSamples += frame.nb_samples;
  }
  if (!audioSamples || !(Math.abs(audioSamples/rate-pts.length/24)<=1/24)) throw new Error('Incomplete audio timestamps');
  const samples = args => run('ffmpeg',['-nostdin','-i',path,...args,'pipe:1']);
  const rgb = samples(['-map','0:v:0','-vf','scale=64:36:flags=area','-fps_mode','passthrough','-pix_fmt','rgb24','-f','rawvideo']);
  const pcm = samples(['-map','0:a:0','-ac','1','-ar','48000','-f','f32le']);
  if (rgb.length !== pts.length*frameBytes || pcm.length%4 || pcm.length/4 < pts.length*2000 || pcm.length/4 > (pts.length+1)*2000
    || digest(path) !== sha256) throw new Error('Incomplete, mismatched or changing A/V');
  const audio = new Float32Array(pcm.buffer,pcm.byteOffset,pcm.length/4);
  if (!audio.every(Number.isFinite)) throw new Error('Invalid PCM');
  return {rgb,audio,sha256,frames:pts.length};
}

const result = decode(resolve(output));
let cursor = 0;
const comparisons = shots.map(({file,start,end,sha256})=>{
  if (!file || basename(file)!==file || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Expected a source basename and SHA-256');
  const source = decode(resolve(folder,file));
  if (source.sha256 !== sha256) throw new Error('Changed source');
  const grid = t => {
    if (!Number.isFinite(t) || Math.abs(t*24-Math.round(t*24))>1e-6) throw new Error('Off-grid range');
    return Math.round(t*24);
  };
  const first = grid(start), frames = grid(end)-first;
  const outputStart = cursor;
  cursor += frames;
  const metrics = compareDecodedShot({first,frames,frameBytes},source.rgb,
    result.rgb.subarray(outputStart*frameBytes,cursor*frameBytes),source.audio,result.audio.subarray(outputStart*2000,cursor*2000));
  return {file,sha256,first,frames,outputStart,...metrics};
});
const matched = cursor===result.frames && comparisons.every(item=>item.matched);
console.log(JSON.stringify({sha256:result.sha256,frames:result.frames,matched,comparisons},null,2));
if (!matched) process.exitCode = 1;
