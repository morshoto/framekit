// node scripts/benchmarks/ai-editing/run-measured-music.mjs BASELINE_CLI CANDIDATE_CLI NEW_OUTPUT_DIR
// Uses macOS local synthetic speech. Keep generated audio on the review machine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hash, installedFixture } from './installed-fixture.mjs';
import { measureMix, prepareOutputDirectory } from './music-quality.mjs';

const [baseline, candidate, output] = process.argv.slice(2).map((arg) => resolve(arg));
if (!baseline || !candidate || !output || baseline === candidate) throw new Error('Supply distinct installed package CLIs and a new output directory');
const identity = async (cli) => JSON.parse(await readFile(join(dirname(cli), '../dist-package/apps/mcp-server/src/build-identity.json'), 'utf8'));
const before = await identity(baseline), after = await identity(candidate);
assert.equal(before.version, '0.3.2');
await prepareOutputDirectory(output);
const duration = 6, rate = 48000, targetDb = 16, toleranceDb = 1.5, maxPeakDbfs = -1;
const audio = join(output, 'speech.aiff');
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { maxBuffer: 8 * 1024 * 1024 });
execFileSync('say', ['-v', 'Samantha', '-r', '160', '-o', audio, 'Please open the window. Listen closely to the words over the music.']);
const decode = (path) => {
  const bytes = ffmpeg('-i', path, '-vn', '-ac', '1', '-ar', String(rate), '-f', 'f32le', 'pipe:1');
  assert.ok(bytes.length >= duration * rate * 4);
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + duration * rate * 4));
};
// Fit both decoded stems to the actual decoded AAC mix, independently of the planner's gain.
function measure(path, music, video) {
  const speech = decode(video), track = decode(music), mix = decode(path);
  const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
  const ss = dot(speech, speech), mm = dot(track, track), sm = dot(speech, track);
  const sx = dot(speech, mix), mx = dot(track, mix), det = ss * mm - sm * sm;
  assert.ok(det > 0);
  const s = (sx * mm - mx * sm) / det, m = (mx * ss - sx * sm) / det;
  assert.ok(s > 0 && m > 0);
  const report = measureMix(speech.map((x) => x * s), track.map((x) => x * m), mix);
  assert.ok(report.mixResidualRms < report.speechRms * 0.1 && report.clippedSamples === 0);
  return { ...report, peakDbfs: 20 * Math.log10(report.peak), decodedGainDb: 20 * Math.log10(m / s) };
}

const cases = [];
for (const [name, level, channels, existingGainDb] of [['loud', 0.27, '2'], ['quiet', 0.035, '1'], ['repeated', 0.035, '1', -24]]) {
  const video = join(output, name + '-speech.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=c=0x153551:s=640x360:r=30:d=6', '-i', audio, '-af', 'volume=-8dB,apad', '-t', '6',
    '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-c:a', 'aac', '-ar', String(rate), '-ac', channels, video);
  const music = join(output, name + '.wav');
  ffmpeg('-f', 'lavfi', '-i', `aevalsrc=${level}*(sin(2*PI*220*t)+0.7*sin(2*PI*330*t)+0.5*sin(2*PI*440*t))*(0.7+0.3*cos(4*PI*t)):s=48000:d=6`, music);
  const run = (cli, version, fixed) => {
    const directory = join(output, name + (fixed ? '-baseline' : '-candidate'));
    return installedFixture({ cli, directory, video, music, duration, existingGainDb,
      words: [{ text: 'open', start: 0.4, end: 0.8, confidence: 0.9 }],
      vadSegments: [{ start: 0, end: duration, kind: 'speech', confidence: 0.9 }] },
    async ({ call, input, render, projectId, sequenceId }) => {
      Object.assign(input.music, fixed ? { gainDb: -24 } : { measuredGain: { targetDifferenceDb: targetDb } });
      const result = await call('headless.decision.plan', input);
      assert.equal(result.status, 'available', result.reason);
      const plan = result.plan.decisions.find((item) => item.kind === 'music-proposal').musicPlan;
      assert.ok(plan.placement, JSON.stringify(plan));
      const gainDb = plan.placement.gainDb;
      assert.equal(gainDb, fixed ? -24 : plan.gainRecommendation.recommendedGainDb);
      const preview = await call('headless.decision.approved-preview-music', { ...input, planDigest: result.plan.planDigest });
      const check = (timeline) => {
        assert.equal(timeline.sequence.occurrences.find((item) => item.id === 'bed').gainDb, gainDb);
        assert.equal(timeline.sequence.occurrences.find((item) => item.id === 'prior-bed')?.gainDb, existingGainDb);
      };
      check(preview.preview.after.timeline);
      const applied = await call('headless.decision.approved-execute-music', { projectId, sequenceId, previewToken: preview.previewToken, approved: true });
      assert.equal(applied.status, 'applied');
      const final = await call('headless.project.inspect', { projectId });
      check(final.timeline);
      const path = join(directory, 'mix.mp4');
      await render(final.timeline.revision, path);
      const observed = measure(path, music, video);
      const combinedGain = existingGainDb === undefined ? gainDb : 20 * Math.log10(10 ** (gainDb / 20) + 10 ** (existingGainDb / 20));
      assert.ok(Math.abs(observed.decodedGainDb - combinedGain) <= toleranceDb, JSON.stringify(observed));
      if (!fixed) assert.ok(Math.abs(observed.speechToMusicDb - targetDb) <= toleranceDb && observed.peakDbfs <= maxPeakDbfs, JSON.stringify(observed));
      return { file: { path, sha256: await hash(path), version }, observed, gainDb, recommendation: plan.gainRecommendation };
    });
  };
  const a = await run(baseline, before.version, true), b = await run(candidate, after.commit, false);
  cases.push({ id: 'bgm-' + name, source: { path: video, sha256: await hash(video) }, baseline: a.file, candidate: b.file,
    brief: 'Synthetic speech and a ' + name + ' chord bed. The test VAD window covers the full sample, including pauses.',
    timestamps: [0, 2, 4], questions: ['Which mix makes the words clearer?', 'Is the music audible without distracting from the voice?'],
    measurements: { targetDb, toleranceDb, maxPeakDbfs, baseline: a.observed, candidate: b.observed, recommendation: b.recommendation,
      fixedGainDb: a.gainDb, existingGainDb, appliedGainDb: b.gainDb, musicDigest: await hash(music), humanReview: 'REVIEW_REQUIRED' } });
}
await writeFile(join(output, 'cases.json'), JSON.stringify(cases, null, 2) + '\n');
console.log(JSON.stringify(cases.map(({ id, measurements }) => [id, measurements]), null, 2));
