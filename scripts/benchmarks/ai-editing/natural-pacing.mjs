import {execFileSync} from 'node:child_process';
import {scoreRender} from './paired-quality.mjs';

const samplesPerFrame=1600;
const gain=Math.SQRT1_2; // The mono render path applies −3.0103 dB.
export const ffmpeg=args=>execFileSync('ffmpeg',['-nostdin','-v','error',...args],{maxBuffer:16*1024*1024});

export function decode(path) {
  const bytes=ffmpeg(['-i',path,'-ac','1','-ar','48000','-f','f32le','pipe:1']);
  return new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);
}

/** Quiet samples contiguous with the join, bounded by two audible samples.
 * A missing side cannot be interpreted as a measured pause. */
export function quietFrames(samples,joinFrame,threshold) {
  let left=Math.round(joinFrame*samplesPerFrame);
  let right=left;
  if (left<0 || left>=samples.length) return null;
  if (Math.abs(samples[left])>threshold) return 0;
  while (left>=0 && Math.abs(samples[left])<=threshold) left--;
  while (right<samples.length && Math.abs(samples[right])<=threshold) right++;
  return left<0 || right>=samples.length ? null : (right-left-1)/samplesPerFrame;
}

export function measureNatural(spec,source,path,cut,limits) {
  const timestamps=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_frames',
    '-show_entries','frame=best_effort_timestamp_time','-of','json',path],{encoding:'utf8'})).frames.map(f=>Number(f.best_effort_timestamp_time));
  const decoded=decode(path);
  const item={frames:spec.duration*30,expectedRemoval:cut,correction:!!cut,words:spec.words};
  const result=scoreRender(item,cut,source.map(v=>v*gain),decoded,timestamps,limits);
  const remainingFrames=cut ? quietFrames(decoded,cut[0],gain*10**(limits.peakDbfs/20)) : null;
  return {...result,remainingFrames};
}
