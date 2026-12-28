import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { visualFrameId } from '../../packages/runtime/src/domain/visual-observations.ts';

function red(image) {
  if (image?.type !== 'image' || image.mimeType !== 'image/png') return false;
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', 'pipe:0',
    '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
  { input: Buffer.from(image.data, 'base64'), timeout: 10000 });
  return rgb.length === 3 && rgb[0] > 230 && rgb[1] < 20 && rgb[2] < 20;
}

export function singleRedStoryboard(samples, images) {
  return samples.length === 1 && samples[0].kind === 'shot' && images.length === 1 && red(images[0]);
}

// Silent two-second red source at 30 fps. The only authorized interpretation
// is the single representative frame, even when adjacent samples also match.
export async function probeReview(call, checks, { projectId, mediaId, sourceDigest, revision, other, cwd, agent }) {
  const actions = ['red', 'nonexistent'];
  const bound = value => value?.projectId === projectId && value.mediaId === mediaId
    && value.sourceDigest === sourceDigest && equal(value.revision, revision);
  const analysis = await call('media.understand', { projectId, mediaId });
  const ordinary = await call('rough-cut.plan', { projectId, capabilities: ['visual'] });
  const review = await call('rough-cut.plan', { projectId, visualReview: { mediaIds: [mediaId], actions, maxShots: 1 } });
  const visual = analysis.analysis.filter(item => item.capability === 'visual');
  const signal = analysis.signalDiscovery;
  const sharing = agent ? 'agent' : 'local-review';
  checks.discovery = analysis.mediaId === mediaId && analysis.sourceIdentity.mediaId === mediaId && analysis.sourceIdentity.sourceDigest === sourceDigest
    && equal(analysis.analysisRevision, revision) && signal?.provider === 'ffmpeg' && signal.sharing === sharing
    && signal.sourceDigest === sourceDigest && signal.status === 'complete' && signal.coverage.frames === 60
    && signal.coverage.ranges.length > 0;
  checks.uncertainty = visual.length === 1 && visual[0].outcome === 'unconfigured' && visual[0].status === 'unavailable'
    && analysis.visual === undefined && Object.values(analysis.semantic).every(items => equal(items, []))
    && equal(ordinary.revision, revision) && equal(ordinary.shots, []) && /frameReview/.test(ordinary.nextAction)
    && review.sources.length === 1 && review.sources[0].mediaId === mediaId
    && review.sources[0].visual === 'unavailable' && review.sources[0].audio === 'absent'
    && equal(review.plan.revision, revision) && equal(review.candidates, []) && equal(review.plan.shots, []) && equal(review.missingActions, actions);
  const next = review.localReviews[0].review;
  const base = next.arguments.frameReview;
  if (next.tool !== 'rough-cut.plan' || next.arguments.projectId !== projectId || base.mediaId !== mediaId
      || !equal(base.expectedRevision, revision) || !equal(base.scopeMediaIds, [mediaId]) || !equal(base.actions, actions)) return;
  const request = (fields, mode) => call('rough-cut.plan', { projectId, frameReview: { ...base, ...fields } }, mode);
  const { data: page, images } = await request({}, 'images');
  const [frame] = page.frames;
  if (!bound(page) || page.origin.kind !== sharing || page.provider.backend !== 'ffmpeg'
      || page.frames.length !== 1 || frame.measurement.frameId !== frame.id || !equal(page.timebase, signal.timebase)) return;
  const issued = { pageId: page.pageId, sourceDigest, frameId: frame.id, start: frame.start, end: frame.end };
  if (!agent) {
    checks.privateImages = !images.length && !Object.hasOwn(frame, 'data') && typeof frame.localFile === 'string'
      && /^[\w-]+\.png$/.test(frame.localFile)
      && visualFrameId(sourceDigest, frame, readFileSync(join(cwd, 'state', 'visual-reviews', frame.localFile))) === frame.id;
    const unknown = await request({ observation: { ...issued, kind: 'unknown', confidence: null } });
    checks.unknown = equal(unknown.shots, []) && equal(unknown.missingActions, actions) && !unknown.reviewProposal
      && unknown.observations.length === 1 && unknown.observations[0].kind === 'unknown'
      && !Object.hasOwn(unknown.observations[0], 'label') && bound(unknown.observations[0])
      && unknown.observations[0].confidence === null && unknown.observations[0].frameId === frame.id && /review|resample/i.test(unknown.nextAction);
    return;
  }
  checks.pixels = images.length === 1 && red(images[0])
    && visualFrameId(sourceDigest, frame, Buffer.from(images[0].data, 'base64')) === frame.id;
  if (!checks.pixels) return;
  const { data: motion, images: stills } = await call('rough-cut.plan', { projectId,
    sourceMotion: { mediaId, expectedRevision: revision, centerSeconds: 1, radiusSeconds: 0.2 } }, 'images');
  const { value, timescale } = page.timebase;
  const ticks = n => n * Number(value);
  const scale = Number(timescale);
  checks.timing = page.startPts === 0 && page.containerStartMicros === 0 && ticks(frame.start) === scale
    && ticks(frame.end - frame.start) * 30 === scale && bound(motion) && equal(motion.timebase, page.timebase)
    && motion.samples.length === stills.length && motion.samples.some(s => s.pts < frame.start)
    && motion.samples.some(s => s.pts === frame.start) && motion.samples.some(s => s.pts === frame.end)
    && motion.samples.every((s, i) => s.imageIndex === i && s.seconds === ticks(s.pts) / scale
      && (!i || s.pts > motion.samples[i - 1].pts) && red(stills[i]));
  if (!checks.timing) return;
  const observation = { ...issued, kind: 'interpretation', label: 'red', confidence: 0.95 };
  checks.wrongSource = await request({ mediaId: other, scopeMediaIds: [other], observation }, 'stale');
  checks.stale = await request({ expectedRevision: { ...revision, sequence: revision.sequence + 1 }, observation }, 'stale');
  const submitted = await request({ observation });
  const plan = await request({ replan: true });
  const shot = plan.shots[0];
  const time = n => ({ value: String(ticks(n)), timescale });
  const range = { start: 1, end: 31 / 30, startTime: time(frame.start), durationTime: time(frame.end - frame.start) };
  checks.observation = plan.shots.length === 1 && equal(submitted.shots, plan.shots) && bound(shot.observation)
    && Object.entries(observation).every(([key, val]) => shot.observation[key] === val)
    && shot.observation.origin.kind === 'agent' && equal(shot.range, range);
  checks.missing = equal(plan.missingActions, ['nonexistent']) && equal(submitted.missingActions, plan.missingActions);
  if (!plan.reviewProposal || plan.planDigest) return;
  const { data: preview, images: board } = await call('headless.rough-cut.preview', {
    reviewProposal: plan.reviewProposal, render: { outputPath: join(cwd, 'review.mp4'), format: 'mp4',
      width: 320, height: 180, frameRate: { value: '30', timescale: '1' } },
  }, 'images');
  const selected = preview.plan.shots[0];
  const sample = preview.storyboard.samples[0];
  checks.preview = /^[a-f0-9]{64}$/.test(preview.planDigest) && preview.projectId === projectId
    && equal(preview.command.expectedRevision, revision) && preview.plan.shots.length === 1
    && equal(selected.range, range) && selected.sourceIdentity.mediaId === mediaId
    && selected.sourceIdentity.sourceDigest === sourceDigest && selected.visualEvidence.id === frame.id
    && selected.visualEvidence.label === 'red' && sample.sourceSeconds === 1 && sample.mediaId === mediaId
    && sample.sourceDigest === sourceDigest && singleRedStoryboard(preview.storyboard.samples, board);
}
