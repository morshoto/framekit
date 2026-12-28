import type { ContextRevision, ProjectEditPreview, RationalTime, TimelineIr, TimelineIrEditOperation } from "@framekit/runtime";
import { reviewedCutOperations, reviewedPrimaryStoryline } from "./headless-decision-cut.js";

export interface ReviewFeedback {
  projectId: string;
  sequenceId: string;
  expectedRevision: ContextRevision;
  renderId: string;
  artifactDigest: string;
  occurrenceId: string;
  mediaId: string;
  sourceDigest: string;
  startFrame: number;
  endFrame: number;
  reason: string;
  decision: "keep" | "reject" | "adjust";
  priorFeedbackUndoId?: string;
  change?:
    | { type: "shorten-pause"; retainFrames: number }
    | { type: "restore-onset"; frames: number }
    | { type: "keep-take"; retainedOccurrenceId: string }
    | { type: "music-gain"; gainDb: number }
    | { type: "caption-duration"; titleId: string; durationFrames: number };
}

function requireTarget(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Error("HEADLESS_FEEDBACK_TARGET: " + message);
}

function grid(timeline: TimelineIr) {
  const unit = timeline.sequence.frameDuration;
  requireTarget(unit && BigInt(unit.value) > 0n && BigInt(unit.timescale) > 0n, "exact frame duration required");
  function frame(time?: RationalTime): number {
    if (!time) return 0;
    const n = BigInt(time.value) * BigInt(unit!.timescale);
    const d = BigInt(time.timescale) * BigInt(unit!.value);
    requireTarget(d > 0n && n >= 0n && n % d === 0n && Number.isSafeInteger(Number(n / d)), "nonnegative frame-aligned timing required");
    return Number(n / d);
  }
  function time(index: number) {
    requireTarget(Number.isSafeInteger(index) && index >= 0, "frame is outside the supported range");
    return { value: String(BigInt(index) * BigInt(unit!.value)), timescale: unit!.timescale };
  }
  requireTarget(!frame(timeline.sequence.frameGridOrigin) && !frame(timeline.sequence.timecodeStart), "zero-origin sequence required");
  return { frame, time };
}

/** Only explicit, deterministic corrections. Free text never selects an edit or a target. */
export function planReviewFeedback(timeline: TimelineIr, intent: ReviewFeedback, digest: string): TimelineIrEditOperation[] {
  const { sequence } = timeline;
  const { frame, time } = grid(timeline);
  const { occurrenceId, startFrame, endFrame, change } = intent;
  const matches = sequence.occurrences.filter(item => item.id === occurrenceId);
  const clip = matches[0];
  const resources = timeline.resources.filter(media => media.id === intent.mediaId);
  requireTarget(clip && matches.length === 1 && clip.enabled !== false && clip.mediaId === intent.mediaId
    && resources.length === 1 && resources[0]?.sourceKind === "local-file" && resources[0].sourceDigest === intent.sourceDigest,
  "choose one enabled occurrence and its exact registered source");
  const start = frame(clip.startTime), duration = frame(clip.durationTime);
  requireTarget(Number.isSafeInteger(startFrame) && Number.isSafeInteger(endFrame)
    && start <= startFrame && startFrame < endFrame && endFrame <= start + duration, "select a nonempty interval inside the occurrence");
  if (intent.decision !== "adjust" && change) throw new Error("HEADLESS_FEEDBACK_CONFLICT: only adjust may request a change");
  if (!change) return [];
  const entire = start === startFrame && endFrame === start + duration;
  if (change.type === "music-gain") {
    requireTarget(entire && clip.role === "music" && Number.isFinite(change.gainDb)
      && change.gainDb >= -60 && change.gainDb <= 0 && change.gainDb < (clip.gainDb ?? 0), "select the entire music bed and a lower gain in dB");
    return [{ type: "set-gain", occurrenceId, gainDb: change.gainDb }];
  }
  if (change.type === "caption-duration") {
    const titles = sequence.titles ?? [];
    const title = titles.find(item => item.id === change.titleId);
    const end = startFrame + change.durationFrames;
    requireTarget(clip.role === "video" && clip.track === 0 && title && frame(title.startTime) === startFrame
      && startFrame + frame(title.durationTime) === endFrame && end > endFrame && end <= start + duration,
    "select an exact placed title and extend within its primary clip");
    requireTarget(!titles.some(other => other !== title && frame(other.startTime) < end
      && frame(other.startTime) + frame(other.durationTime) > startFrame), "extension overlaps another visible title");
    return [{ type: "remove-title", titleId: title.id }, { type: "add-title", title: { ...title, durationTime: time(change.durationFrames) } }];
  }
  const { clips } = reviewedPrimaryStoryline(timeline, occurrenceId);
  const source = frame(clip.sourceStartTime);
  if (change.type === "shorten-pause") {
    const length = endFrame - startFrame - change.retainFrames;
    requireTarget(Number.isSafeInteger(change.retainFrames) && change.retainFrames >= 0 && length > 0, "retain fewer frames than the selected pause");
    const cut = startFrame + Math.floor(change.retainFrames / 2);
    const seconds = (index: number) => Number(time(index).value) / Number(time(index).timescale);
    const range = (index: number) => ({ start: seconds(index), end: seconds(index + length), startTime: time(index), durationTime: time(length) });
    return reviewedCutOperations(timeline, { occurrenceId, sourceRange: range(source + cut - start), sequenceRange: range(cut) }, digest);
  }
  const ripple = (delta: number) => clips.slice(clips.indexOf(clip) + 1).map((item): TimelineIrEditOperation => ({
    type: "move-occurrence", occurrenceId: item.id, startTime: time(frame(item.startTime) + delta),
  }));
  if (change.type === "keep-take") {
    requireTarget(entire && clips.some(item => item !== clip && item.enabled !== false && item.id === change.retainedOccurrenceId),
      "select the full discarded occurrence and identify the distinct take to keep");
    return [{ type: "remove-occurrence", occurrenceId }, ...ripple(-duration)];
  }
  requireTarget(change.type === "restore-onset" && startFrame === start && Number.isSafeInteger(change.frames)
    && change.frames > 0 && change.frames <= source, "select the clip onset and an available source handle");
  const restored = source - change.frames;
  const sameSource = new Set(timeline.resources.filter(media => media.sourceDigest === intent.sourceDigest).map(media => media.id));
  requireTarget(!clips.some(other => other !== clip && other.mediaId && sameSource.has(other.mediaId)
    && frame(other.sourceStartTime) < source && frame(other.sourceStartTime) + frame(other.durationTime) > restored),
  "restored source frames are already present");
  return [{ type: "trim-occurrence", occurrenceId, sourceStartTime: time(restored), durationTime: time(duration + change.frames) },
    ...ripple(change.frames)];
}

/** A ripple can invalidate a different selection or the take the reviewer explicitly asked to retain. */
export function affectsFeedbackTarget(operations: TimelineIrEditOperation[], target: ReviewFeedback) {
  const kept = target.change?.type === "keep-take" ? target.change.retainedOccurrenceId : undefined;
  return operations.some(operation => "occurrenceId" in operation
    && (operation.occurrenceId === target.occurrenceId || operation.occurrenceId === kept));
}

export function feedbackDifference({ before, after, diff }: ProjectEditPreview) {
  const { frame } = grid(before.timeline);
  const scoped = ({ sequence }: TimelineIr) => ({
    occurrences: sequence.occurrences.filter(item => diff.changedOccurrenceIds.includes(item.id)),
    titles: sequence.titles?.filter(title => diff.changedTitleIds.includes(title.id)) ?? [],
  });
  const previous = scoped(before.timeline), next = scoped(after.timeline);
  const downstream = previous.occurrences.flatMap(item => {
    const moved = next.occurrences.find(other => other.id === item.id);
    const beforeStartFrame = frame(item.startTime);
    return moved && frame(moved.startTime) !== beforeStartFrame
      ? [{ occurrenceId: item.id, beforeStartFrame, afterStartFrame: frame(moved.startTime) }] : [];
  });
  return { before: previous, after: next, diff, downstream,
    durationDeltaFrames: frame(after.timeline.sequence.durationTime) - frame(before.timeline.sequence.durationTime) };
}
