import { isDeepStrictEqual } from 'node:util';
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

// Run only in the configured provider session, without a prior index.
// The negative query must not manufacture a candidate from the filename.
export async function probeVisual(call, projectId, mediaId, sourceDigest, checkIndex = false) {
  const matches = identity => identity?.mediaId === mediaId && identity.sourceDigest === sourceDigest;
  const bounded = range => Number.isFinite(range?.start) && Number.isFinite(range.end)
    && range.start >= 0 && range.end > range.start && range.end <= 2;
  const analysis = await call('media.understand', { projectId, mediaId });
  const ordinary = await call('rough-cut.plan', { projectId, capabilities: ['visual'] });
  const review = await call('rough-cut.plan', {
    projectId, visualReview: { mediaIds: [mediaId], actions: ['nonexistent'] },
  });
  const source = review?.sources?.[0];
  // Recompute the runtime's provider, revision, source and coverage binding in
  // the trusted evaluator. The installed server never supplies the verifier.
  const { visualDigest } = await import('../../packages/runtime/src/application/visual-cache.ts');
  const { sameMediaSourceIdentity } = await import('../../packages/runtime/src/domain/media.ts');
  const statuses = Array.isArray(analysis?.analysis) ? analysis.analysis : [];
  const proof = statuses.find(item => item?.capability === 'visual')?.provenance;
  const revision = analysis?.analysisRevision;
  const verified = Boolean(matches(analysis?.sourceIdentity) && analysis.mediaId === mediaId
    && analysis.sourceIdentity.duration === 2 && revision?.id && Number.isSafeInteger(revision.sequence)
    && proof?.visualDigest && !/fixture|mock|testkit/i.test(proof.analyzer?.provider)
    && proof.visualDigest === visualDigest(analysis) && analysis.visual.scenes.some(bounded));
  function supported(shot) {
    const evidence = shot?.visualEvidence;
    const observations = evidence?.kind === 'scene' ? analysis.visual.scenes
      : evidence?.kind === 'subject' ? analysis.visual.subjects : [];
    return shot?.sourceIdentity && sameMediaSourceIdentity(shot.sourceIdentity, analysis.sourceIdentity)
      && bounded(shot.range) && Number.isFinite(shot.confidence) && shot.confidence > 0 && shot.confidence <= 1
      && typeof evidence?.id === 'string' && evidence.id.trim().length > 0
      && evidence.confidence === shot.confidence && isDeepStrictEqual(evidence.analyzer, proof.analyzer)
      && observations.some(item => item.id === evidence.id && item.label === evidence.label
        && item.confidence === evidence.confidence && bounded(item)
        && item.start === shot.range.start && shot.range.end === item.end);
  }
  const indexed = checkIndex && await call('rough-cut.plan', { projectId, scene: 'red' });
  const exact = shot => supported(shot) && shot.visualEvidence.kind === 'scene'
    && shot.visualEvidence.label === 'red' && shot.range.start === 0 && shot.range.end === 1;
  return {
    ...(checkIndex ? { indexed: verified && proof.analyzer.provider === 'command'
      && proof.analyzer.model === 'rgb-red-v1' && proof.analyzer.version === '1'
      && indexed?.shots?.length === 1 && exact(indexed.shots[0])
      && ordinary?.shots?.length === 1 && exact(ordinary.shots[0]) } : {}),
    analysis: verified,
    visualReview: source?.mediaId === mediaId && source.audio === 'absent' && source.visual === 'analyzed'
      && review.missingActions?.length === 1 && review.missingActions[0] === 'nonexistent'
      && Array.isArray(review.candidates) && !review.candidates.length
      && Array.isArray(review.plan?.shots) && !review.plan.shots.length,
    planning: verified && Array.isArray(ordinary?.shots) && ordinary.shots.length > 0
      && ordinary.shots.every(supported),
  };
}
