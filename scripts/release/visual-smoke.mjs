import { fileURLToPath } from 'node:url';
import { sep } from 'node:path';

export function confined(root, url) {
  return url.startsWith('node:') || (url.startsWith('file:') && fileURLToPath(url).startsWith(root + sep));
}

export function registered(tools) {
  const has = (name, keys) => keys.every(key => tools[name]?.includes(key));
  return has('media.understand', ['projectId', 'mediaId'])
    && has('rough-cut.plan', ['projectId', 'visualReview', 'capabilities']);
}

// The installed client has no analyzer configuration, prior index or labels.
// The negative query must not manufacture a candidate from the filename.
export async function probeVisual(call, projectId, mediaId, sourceDigest) {
  const matches = identity => identity?.mediaId === mediaId && identity.sourceDigest === sourceDigest;
  const bounded = range => Number.isFinite(range?.start) && Number.isFinite(range.end)
    && range.start >= 0 && range.end > range.start && range.end <= 2;
  const analysis = await call('media.understand', { projectId, mediaId });
  const ordinary = await call('rough-cut.plan', { projectId, capabilities: ['visual'] });
  const review = await call('rough-cut.plan', {
    projectId, visualReview: { mediaIds: [mediaId], actions: ['nonexistent'] },
  });
  const source = review?.sources?.[0];
  return {
    analysis: matches(analysis?.sourceIdentity) && Array.isArray(analysis.visual?.scenes)
      && analysis.visual.scenes.some(bounded),
    visualReview: source?.mediaId === mediaId && source.audio === 'absent' && source.visual === 'analyzed'
      && review.missingActions?.length === 1 && review.missingActions[0] === 'nonexistent'
      && Array.isArray(review.candidates) && !review.candidates.length
      && Array.isArray(review.plan?.shots) && !review.plan.shots.length,
    planning: Array.isArray(ordinary?.shots) && ordinary.shots.length > 0
      && ordinary.shots.every(shot => matches(shot.sourceIdentity) && bounded(shot.range)),
  };
}
