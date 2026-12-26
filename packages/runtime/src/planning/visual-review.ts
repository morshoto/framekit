import { sameMediaSourceIdentity, type MediaUnderstanding, type RoughCutPlan } from "../domain/media.js";
import type { ContextRevision, RationalTime } from "../domain/primitives.js";
import type { TimelineIrMediaMetadata } from "../timeline/editing-session.js";

interface Selection {
  mediaId: string;
  sourceDigest: string;
  action: string;
  startFrame: number;
  endFrame: number;
}

interface Candidate extends Selection {
  confidence: number | null;
  frameRate: RationalTime;
}

/** Host-side options for an already interpreted brief. This does not parse user prose. */
export interface VisualReviewPolicy {
  targetSeconds?: number;
  optionalActions?: readonly string[];
  excludedLabels?: readonly string[];
}

interface Sequence {
  shots: (Candidate & { position: number })[];
  required: number;
  uncertain: number;
  duration: number;
  confidence: number;
}

const seconds = (shot: Candidate) => (shot.endFrame - shot.startFrame)
  * Number(shot.frameRate.timescale) / Number(shot.frameRate.value);
const singleFrame = (shot: Candidate) => shot.endFrame - shot.startFrame === 1;
const uncertain = (shot: Candidate) => singleFrame(shot) || !shot.confidence;
const digest = (shot: Candidate) => shot.sourceDigest.replace(/^sha256:/, "");
const overlaps = (a: Candidate, b: Candidate) => digest(a) === digest(b)
  && a.startFrame < b.endFrame && b.startFrame < a.endFrame;

// Keep a bounded set of alternatives so a high-ranked early take cannot routinely
// consume the only observation for a later action. Keep whole observed ranges.
function chooseTakes(actions: string[], candidates: Candidate[], policy: VisualReviewPolicy) {
  const target = policy.targetSeconds;
  const deviation = (s: Sequence) => target === undefined ? 0 : Math.abs(s.duration - target);
  const compare = (a: Sequence, b: Sequence) => b.required - a.required
    || a.uncertain - b.uncertain
    || deviation(a) - deviation(b)
    || b.shots.length - a.shots.length
    || b.confidence - a.confidence;
  const width = 64;
  let beam: Sequence[] = [{ shots: [], required: 0, uncertain: 0, duration: 0, confidence: 0 }];
  // Reserve required takes before considering cutaways. Start with the fewest
  // alternatives so pruning cannot discard a rare action for an abundant one.
  const groups = actions.map((action, position) => ({ position, required: !policy.optionalActions?.includes(action),
    options: candidates.filter(c => c.action === action) }));
  groups.sort((a, b) => Number(b.required) - Number(a.required) || a.options.length - b.options.length);
  for (const { position, required, options } of groups) {
    const next = [...beam];
    for (const prior of beam) {
      for (const take of options) {
        // Periodic pruning bounds temporary storage even for dense observations.
        if (next.length >= width * 4) next.sort(compare).length = width;
        if (prior.shots.some(other => overlaps(other, take))) continue;
        next.push({ shots: [...prior.shots, { ...take, position }], required: prior.required + Number(required),
          uncertain: prior.uncertain + Number(uncertain(take)), duration: prior.duration + seconds(take),
          confidence: prior.confidence + (take.confidence ?? 0) });
      }
    }
    beam = next.sort(compare).slice(0, width);
  }
  return beam[0]!.shots.sort((a, b) => a.position - b.position);
}

function frameTime(frame: number, rate: RationalTime): RationalTime {
  return { value: String(BigInt(frame) * BigInt(rate.timescale)), timescale: rate.value };
}

/** Only timed observations can support an action. File-wide tags do not locate a shot. */
export function planVisualReview(
  inputs: { understanding: MediaUnderstanding; metadata: TimelineIrMediaMetadata }[],
  revision: ContextRevision,
  actions: string[],
  selections?: Selection[],
  policy: VisualReviewPolicy = {},
) {
  if (policy.targetSeconds !== undefined && (!Number.isFinite(policy.targetSeconds) || policy.targetSeconds <= 0)) {
    throw new Error("INVALID_VISUAL_REVIEW: expected a positive target duration");
  }
  const ranked: Candidate[] = [];
  const blocked: Candidate[] = [];
  const excluded = new Set(policy.excludedLabels?.map(label => label.trim().toLowerCase()));
  const sources = inputs.map(({ understanding, metadata }) => {
    const { mediaId, sourceIdentity, visual, semantic } = understanding;
    const rate = metadata.streams.find(stream => stream.kind === "video")?.frameRate;
    const audio = metadata.streams.some(stream => stream.kind === "audio")
      ? semantic.audio ?? "unanalyzed" : "absent";
    const fps = rate && Number(rate.value) / Number(rate.timescale);
    const analyzed = understanding.analysis.find(a => a.capability === "visual" && a.status === "analyzed")?.provenance;
    const current = analyzed && sameMediaSourceIdentity(analyzed.source, sourceIdentity)
      && sourceIdentity.mediaId === mediaId && understanding.analysisRevision.id === revision.id
      && understanding.analysisRevision.sequence === revision.sequence
      && understanding.analysisRevision.timestamp === revision.timestamp;
    const status = !rate || !fps || fps <= 0 || !Number.isFinite(fps) || metadata.stillImage
      ? "unsupported-frame-rate" : !visual || !current ? "unavailable" : "analyzed";
    if (status === "analyzed" && visual && analyzed && rate && fps && sourceIdentity.sourceDigest) {
      const observations = [...visual.scenes, ...visual.subjects];
      for (const item of observations) {
        const action = actions.find(value => value.toLowerCase() === item.label?.trim().toLowerCase());
        if (item.start === undefined || item.end === undefined || item.end <= item.start || !Number.isFinite(item.start)
          || !Number.isFinite(item.end) || item.start < 0 || item.end > (sourceIdentity.duration ?? 0)
          || (item.confidence !== undefined && (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1))) continue;
        if (analyzed.ranges.length && !analyzed.ranges.some(r => r.start <= item.start! && item.end! <= r.end)) continue;
        const label = item.label?.trim().toLowerCase();
        if (label && excluded.has(label)) {
          // Protect every touched frame, across all registrations of these bytes.
          blocked.push({ mediaId, sourceDigest: sourceIdentity.sourceDigest, action: label,
            startFrame: Math.floor(item.start * fps + 1e-8), endFrame: Math.ceil(item.end * fps - 1e-8),
            frameRate: rate, confidence: item.confidence ?? null });
        }
        if (!action) continue;
        // Round inward so a proposed cut never extends past the analyzed interval.
        const startFrame = Math.max(0, Math.ceil(item.start * fps - 1e-8));
        const endFrame = Math.floor(item.end * fps + 1e-8);
        if (endFrame <= startFrame || !Number.isSafeInteger(endFrame)) continue;
        ranked.push({ mediaId, sourceDigest: sourceIdentity.sourceDigest, action, startFrame, endFrame,
          frameRate: rate, confidence: item.confidence ?? null });
      }
    }
    return { mediaId, audio, visual: status, motion: visual?.motion ?? null };
  });
  ranked.sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1)
    || digest(a).localeCompare(digest(b)) || a.startFrame - b.startFrame || a.endFrame - b.endFrame
    || a.mediaId.localeCompare(b.mediaId));
  const candidates: Candidate[] = [];
  for (const shot of ranked) {
    if (blocked.some(span => overlaps(span, shot))) continue;
    if (candidates.some(other => digest(other) === digest(shot) && other.action === shot.action
      && Math.min(other.endFrame, shot.endFrame) - Math.max(other.startFrame, shot.startFrame)
        >= 0.9 * Math.max(other.endFrame - other.startFrame, shot.endFrame - shot.startFrame))) continue;
    candidates.push(shot);
  }
  const missingActions = actions.filter(action => !candidates.some(c => c.action === action));
  const chosen = selections ? selections.map(selection => {
    const match = candidates.find(c => c.mediaId === selection.mediaId && c.sourceDigest === selection.sourceDigest
      && c.action === selection.action && c.startFrame <= selection.startFrame && selection.endFrame <= c.endFrame);
    if (!match || !Number.isSafeInteger(selection.startFrame) || !Number.isSafeInteger(selection.endFrame)
      || selection.startFrame >= selection.endFrame) throw new Error("INVALID_VISUAL_SELECTION: select a nonempty interval within a current candidate");
    return { ...match, startFrame: selection.startFrame, endFrame: selection.endFrame };
  }) : chooseTakes(actions, candidates, policy);
  const warnings = missingActions.map(action => `Missing visual evidence for ${action}`);
  const remaining = chosen.map(shot => shot.action);
  for (const action of actions) {
    const index = remaining.indexOf(action);
    if (index >= 0) remaining.splice(index, 1);
    else if (!missingActions.includes(action)) {
      warnings.push(`No selected take for ${action}. Review alternatives or request another distinct interval.`);
    }
  }
  for (const take of chosen) {
    if (uncertain(take)) warnings.push(`Uncertain ${take.action}. Inspect adjoining frames before inferring action boundaries.`);
  }
  const duration = chosen.reduce((sum, shot) => sum + seconds(shot), 0);
  if (policy.targetSeconds !== undefined && Math.abs(duration - policy.targetSeconds) > 1e-8) {
    warnings.push(`Selected duration ${duration.toFixed(3)}s vs requested ${policy.targetSeconds}s. Review alternate takes or adjust the target.`);
  }
  const plan: RoughCutPlan = {
    planner: { id: "framekit.visual-review", version: 1 }, revision, query: { capabilities: ["visual"] },
    warnings,
    shots: chosen.map(({ mediaId, action, startFrame, endFrame, frameRate, confidence }, index) => {
      const { sourceIdentity } = inputs.find(input => input.understanding.mediaId === mediaId)!.understanding;
      const seconds = Number(frameRate.timescale) / Number(frameRate.value);
      return { order: index + 1, sourceIdentity, matchedProperties: [action], confidence: confidence ?? 0,
        rationale: `${action} (timed visual label, confidence ${confidence ?? "unknown"}). `
          + (selections ? "Selected within a reviewed take." : "Distinct source interval in requested action order."),
        range: { start: startFrame * seconds, end: endFrame * seconds,
          startTime: frameTime(startFrame, frameRate), durationTime: frameTime(endFrame - startFrame, frameRate) } };
    }),
  };
  return { candidates, sources, missingActions, plan };
}
