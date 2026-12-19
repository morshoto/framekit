import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { estimateOffsetFrames, measureMix } from './music-quality.mjs';

const samplesPerFrame = 1600;

function requireRange(range, frames) {
  if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)
    || range[0] < 0 || range[0] >= range[1] || range[1] > frames) throw new Error('Invalid source frame range');
}

export async function loadPairedCases() {
  const bytes = await readFile(new URL('./paired-cases.json', import.meta.url));
  const data = JSON.parse(bytes);
  if (data.version !== 1 || data.fps !== 30 || data.sampleRate !== 48000) throw new Error('Unsupported paired benchmark');
  for (const item of data.cases) {
    for (const cut of [item.baseline, item.expectedRemoval]) if (cut !== null) requireRange(cut, item.frames);
    for (const [, start, end] of item.words) requireRange([start, end], item.frames);
  }
  return { ...data, sha256:createHash('sha256').update(bytes).digest('hex') };
}

// Distinct chirps allow sample-order checks even when the transcript repeats.
export function markerSamples(item, stem = 'mix') {
  const samples = new Float32Array(item.frames * samplesPerFrame);
  if (item.natural && stem !== 'music') throw new Error('A verified natural source is required');
  if (stem !== 'music') item.words.forEach(([, start, end, amplitude = 0.28], i) => {
    for (let j = start * samplesPerFrame; j < end * samplesPerFrame; j++) {
      const t = j / 48000;
      samples[j] = amplitude * Math.sin(2 * Math.PI * ((260 + i * 139) * t + 23 * t * t));
    }
  });
  if (item.musicAmplitude && stem !== 'speech') {
    for (let j = 0; j < samples.length; j++) {
      const phase = 2 * Math.PI * j / 48000;
      samples[j] += item.musicAmplitude * (Math.sin(phase*196)+Math.sin(phase*247)+Math.sin(phase*294))/3;
    }
  }
  return samples;
}

function rms(samples) {
  return Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
}

// Measure contiguous quiet frames between the two known marker centers.
function pauseLength(samples, item, shifted, threshold) {
  const [, left, leftEnd] = item.words[0];
  const [, right, rightEnd] = item.words[1];
  let longest = 0, run = 0;
  const first = Math.floor((left + leftEnd) / 2);
  const last = Math.floor((right + rightEnd) / 2) - shifted;
  for (let frame = first; frame < last; frame++) {
    const block = samples.subarray(frame * samplesPerFrame, (frame+1) * samplesPerFrame);
    run = block.length === samplesPerFrame && rms(block) < threshold ? run+1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

// Independent audio check. A normalized correlation alone survives near-muting,
// and a valid video edit can still leave an unwanted word in the soundtrack.
function comparePcm(source, decoded, cutStart, removed, expectedFrames, limits) {
  const errors = [];
  for (let frame = 0; frame < expectedFrames; frame++) {
    const offset = frame * samplesPerFrame;
    const original = (frame < cutStart ? frame : frame + removed) * samplesPerFrame;
    let power = 0, residual = 0;
    for (let i=0; i<samplesPerFrame; i++) {
      const reference = source[original+i];
      power += reference * reference;
      residual += (decoded[offset+i]-reference) ** 2;
    }
    const referenceRms = Math.sqrt(power/samplesPerFrame);
    const residualRms = Math.sqrt(residual/samplesPerFrame);
    if (!Number.isFinite(residualRms) || residualRms > Math.max(limits.residualNoiseFloorRms, referenceRms*limits.maximumResidualFraction)) {
      errors.push({ frame, referenceRms, residualRms });
    }
  }
  return errors;
}

export function scoreRender(item, cut, source, decoded, timestamps, limits, dialogue) {
  if (cut !== null) requireRange(cut, item.frames);
  const [start, end] = cut ?? [0,0];
  const removed = end - start;
  const expectedFrames = item.frames - removed;
  const framesValid = timestamps.length === expectedFrames && timestamps.every((t,i) =>
    Number.isFinite(t) && Math.abs(t - i/30) <= limits.ptsSeconds);
  const audioValid = decoded.length >= expectedFrames * samplesPerFrame
    && decoded.length <= expectedFrames * samplesPerFrame + limits.audioPaddingSamples;
  const residualErrors = comparePcm(source,decoded,start,removed,expectedFrames,limits);
  const expected = item.expectedRemoval;
  const boundariesValid = cut && expected ? cut.every((n,i) => Math.abs(n - expected[i]) <= limits.boundaryFrames) : cut === expected;
  const words = item.words.map(([text,a,b]) => {
    const target = !expected || a >= expected[1] || b <= expected[0];
    const overlap = Math.max(0, Math.min(end,b)-Math.max(start,a));
    const outputFrame = a >= end ? a - removed : a;
    const reference = source.subarray(a*samplesPerFrame,b*samplesPerFrame);
    const match = estimateOffsetFrames(reference, decoded, outputFrame*samplesPerFrame, samplesPerFrame, 0);
    const actual = decoded.subarray(outputFrame*samplesPerFrame,outputFrame*samplesPerFrame+reference.length);
    const change = 20 * Math.log10(rms(actual)/rms(reference));
    const levelChangeDb = Number.isFinite(change) ? change : null;
    const retained = !overlap && (match?.correlation ?? 0) >= limits.minimumCorrelation
      && levelChangeDb !== null && Math.abs(levelChangeDb) <= limits.maximumLevelChangeDb;
    const prefix = reference.subarray(0,3*samplesPerFrame);
    const leaked = !target && residualErrors.some(({frame}) => {
      const signal = estimateOffsetFrames(prefix,decoded,frame*samplesPerFrame,samplesPerFrame,0);
      return signal && signal.correlation >= limits.minimumCorrelation;
    });
    return { text, sourceFrames:[a,b], target, overlap, outputFrame, correlation:match?.correlation ?? null, levelChangeDb, retained, leaked };
  });
  const falseRemovals = words.filter(w => w.target && !w.retained).length;
  const missedCorrections = item.correction ? words.filter(w => !w.target && (w.leaked || w.overlap !== w.sourceFrames[1]-w.sourceFrames[0])).length : 0;
  const remainingPauseFrames = item.pause ? pauseLength(decoded,item,removed,limits.quietRms) : null;
  const pauseValid = !item.pause || Math.abs(remainingPauseFrames-item.pause[2]) <= limits.pauseFrames;
  const mix = item.musicAmplitude && decoded.length >= source.length
    ? measureMix(dialogue ?? markerSamples(item,'speech'),markerSamples(item,'music'),decoded.subarray(0,source.length)) : null;
  return { technical:framesValid && audioValid && !residualErrors.length && boundariesValid && !falseRemovals && !missedCorrections && pauseValid ? 'PASS' : 'FAIL',
    framesValid, audioValid, boundariesValid, cut, expectedFrames, decodedFrames:timestamps.length, decodedSamples:decoded.length,
    words, residualErrors, falseRemovals, missedCorrections, remainingPauseFrames, mix, listening:'UNREVIEWED' };
}

export function compareScores(baseline, candidate) {
  if (baseline.technical === candidate.technical) return 'UNCHANGED';
  return candidate.technical === 'PASS' ? 'IMPROVED' : 'REGRESSION';
}

// Recover absent frame intervals from the decoded strip before comparing with the requested edit.
export function inspectFrameOrder(positions, frames, cut) {
  const observedRemovals = [];
  let next = 0;
  for (const position of positions) {
    if (!Number.isInteger(position) || position < next || position >= frames) return {orderValid:false,observedRemovals:null};
    if (position > next) observedRemovals.push([next,position]);
    next = position + 1;
  }
  if (next < frames) observedRemovals.push([next,frames]);
  const orderValid = cut === null ? !observedRemovals.length : observedRemovals.length === 1
    && observedRemovals[0][0] === cut[0] && observedRemovals[0][1] === cut[1];
  return {orderValid,observedRemovals};
}
