import type { MediaUnderstanding, RoughCutPlan } from "../domain/media.js";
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

function frameTime(frame: number, rate: RationalTime): RationalTime {
  return { value: String(BigInt(frame) * BigInt(rate.timescale)), timescale: rate.value };
}

/** Only timed observations can support an action. File-wide tags do not locate a shot. */
export function planVisualReview(
  inputs: { understanding: MediaUnderstanding; metadata: TimelineIrMediaMetadata }[],
  revision: ContextRevision,
  actions: string[],
  selections?: Selection[],
) {
  const ranked: Candidate[] = [];
  const sources = inputs.map(({ understanding, metadata }) => {
    const { mediaId, sourceIdentity, visual, semantic } = understanding;
    const rate = metadata.streams.find(stream => stream.kind === "video")?.frameRate;
    const audio = metadata.streams.some(stream => stream.kind === "audio")
      ? semantic.audio ?? "unanalyzed" : "absent";
    const fps = rate && Number(rate.value) / Number(rate.timescale);
    const status = !rate || !fps || fps <= 0 || !Number.isFinite(fps) || metadata.stillImage
      ? "unsupported-frame-rate" : !visual ? "unavailable" : "analyzed";
    if (status === "analyzed" && visual && rate && fps && sourceIdentity.sourceDigest) {
      for (const item of [...visual.scenes, ...visual.subjects]) {
        const action = actions.find(value => value.toLowerCase() === item.label?.trim().toLowerCase());
        if (!action || item.start === undefined || item.end === undefined || !Number.isFinite(item.start)
          || !Number.isFinite(item.end) || item.start < 0 || item.end > (sourceIdentity.duration ?? 0)
          || (item.confidence !== undefined && (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1))) continue;
        // Round inward so a proposed cut never extends past the analyzed interval.
        const startFrame = Math.ceil(item.start * fps - 1e-8);
        const endFrame = Math.floor(item.end * fps + 1e-8);
        if (endFrame <= startFrame || !Number.isSafeInteger(endFrame)) continue;
        ranked.push({ mediaId, sourceDigest: sourceIdentity.sourceDigest, action, startFrame, endFrame,
          frameRate: rate, confidence: item.confidence ?? null });
      }
    }
    return { mediaId, audio, visual: status, motion: visual?.motion ?? null };
  });
  ranked.sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1)
    || a.mediaId.localeCompare(b.mediaId) || a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  const candidates: Candidate[] = [];
  for (const shot of ranked) {
    if (candidates.some(other => other.sourceDigest === shot.sourceDigest && other.action === shot.action
      && Math.min(other.endFrame, shot.endFrame) - Math.max(other.startFrame, shot.startFrame)
        >= 0.9 * Math.max(other.endFrame - other.startFrame, shot.endFrame - shot.startFrame))) continue;
    candidates.push(shot);
  }
  const missingActions = actions.filter(action => !candidates.some(c => c.action === action));
  const chosen = selections ? selections.map(selection => {
    const match = candidates.find(c => c.mediaId === selection.mediaId && c.sourceDigest === selection.sourceDigest
      && c.action === selection.action && c.startFrame <= selection.startFrame && selection.endFrame <= c.endFrame);
    if (!match || selection.startFrame >= selection.endFrame) throw new Error("INVALID_VISUAL_SELECTION: select a nonempty interval within a current candidate");
    return { ...match, ...selection };
  }) : actions.flatMap(action => candidates.filter(c => c.action === action).slice(0, 1));
  const plan: RoughCutPlan = {
    planner: { id: "framekit.visual-review", version: 1 }, revision, query: { capabilities: ["visual"] },
    warnings: missingActions.map(action => `Missing visual evidence for ${action}`),
    shots: chosen.map(({ mediaId, action, startFrame, endFrame, frameRate, confidence }, index) => {
      const { sourceIdentity } = inputs.find(input => input.understanding.mediaId === mediaId)!.understanding;
      const seconds = Number(frameRate.timescale) / Number(frameRate.value);
      return { order: index + 1, sourceIdentity, matchedProperties: [action], confidence: confidence ?? 0,
        rationale: confidence === null ? `${action} (confidence unknown)` : action,
        range: { start: startFrame * seconds, end: endFrame * seconds,
          startTime: frameTime(startFrame, frameRate), durationTime: frameTime(endFrame - startFrame, frameRate) } };
    }),
  };
  return { candidates, sources, missingActions, plan };
}
