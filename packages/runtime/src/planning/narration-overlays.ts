import type { RationalTime } from "../domain/primitives.js";
import type { TimelineIr, TimelineIrOccurrence } from "../timeline/editing-session.js";
import { addRationalTimes, subtractRationalTimes } from "../timeline/rational-time.js";
import { storyboardPanels, storyboardTickBounds } from "./storyboard.js";

interface Span { startFrame: number; endFrame: number }
export interface SpokenInterval extends Span { occurrenceId: string; text: string; requirement: string }
export interface ProtectedInterval extends Span { reason: string }

function overlaps(a: Span, b: Span) {
  return a.startFrame < b.endFrame && b.startFrame < a.endFrame;
}

function before(a: RationalTime, b: RationalTime) {
  return BigInt(subtractRationalTimes(a, b).value) < 0n;
}

/** Annotated sequence frames are half-open. Never shorten speech or move a conflict elsewhere. */
export function planNarrationOverlays(timeline: TimelineIr, plan: Parameters<typeof storyboardPanels>[0],
  narration: SpokenInterval[], protectedIntervals: ProtectedInterval[],
  protectedScenes: { start: RationalTime; end: RationalTime; sceneId: string }[] = []) {
  const { sequence, resources } = timeline;
  const { frameDuration: grid, occurrences } = sequence;
  const time = (frames: number) => ({ value: String(BigInt(frames) * BigInt(grid.value)), timescale: grid.timescale });
  for (const span of [...narration, ...protectedIntervals]) {
    if (!Number.isSafeInteger(span.startFrame) || !Number.isSafeInteger(span.endFrame) || span.startFrame < 0 ||
        span.endFrame <= span.startFrame || before(sequence.durationTime, time(span.endFrame))) {
      throw new Error("INVALID_NARRATION: expected a nonempty sequence frame range");
    }
  }
  const panels = storyboardPanels(plan);
  const occupied = [...(sequence.titles ?? []), ...sequence.captions, ...sequence.storyElements,
    ...occurrences.filter(item => item.track > 0 && item.role !== "audio")];
  const gaps: { speech: SpokenInterval; reason: string; protection?: ProtectedInterval | typeof protectedScenes[number] }[] = [];
  const operations: { type: "insert-occurrence"; occurrence: TimelineIrOccurrence }[] = [];
  const placements: { speech: SpokenInterval; sceneId?: string; evidence: NonNullable<typeof panels[number]["evidence"]>; overlayId: string }[] = [];
  for (const [index, speech] of narration.entries()) {
    const startTime = time(speech.startFrame);
    const end = time(speech.endFrame);
    const anchor = occurrences.find(item => item.id === speech.occurrenceId);
    const primary = resources.find(item => item.id === anchor?.mediaId);
    if (!anchor || anchor.track !== 0 || anchor.enabled === false || primary?.mediaKind !== "video" ||
        !primary.metadata?.streams.some(stream => stream.kind === "audio") || before(startTime, anchor.startTime) ||
        before(addRationalTimes(anchor.startTime, anchor.durationTime), end)) {
      throw new Error("INVALID_NARRATION: speech must lie inside its primary dialogue clip");
    }
    const protection = protectedIntervals.find(span => overlaps(span, speech))
      ?? protectedScenes.find(scene => before(scene.start, end) && before(startTime, scene.end));
    if (protection) {
      gaps.push({ speech, reason: "protected", protection });
      continue;
    }
    if (narration.some((other, i) => i !== index && overlaps(other, speech)) ||
        occupied.some(item => before(item.startTime, end) && before(startTime, addRationalTimes(item.startTime, item.durationTime)))) {
      gaps.push({ speech, reason: "occupied" });
      continue;
    }
    if (sequence.transitions?.length) {
      gaps.push({ speech, reason: "unsupported-transition" });
      continue;
    }
    const panel = panels.find(item => item.requirement === speech.requirement);
    const evidence = panel?.evidence;
    if (!evidence) {
      gaps.push({ speech, reason: panel?.status ?? "missing" });
      continue;
    }
    const source = resources.find(item => item.id === evidence.sourceId);
    const streams = source?.metadata?.streams;
    const rate = streams?.[0]?.frameRate;
    if (source?.mediaKind !== "video" || !source.sourceDigest ||
        source.sourceDigest.replace(/^sha256:/, "") !== evidence.sourceDigest?.replace(/^sha256:/, "") ||
        streams?.length !== 1 || streams[0]?.kind !== "video" || !rate ||
        BigInt(rate.value) * BigInt(grid.value) !== BigInt(rate.timescale) * BigInt(grid.timescale)) {
      gaps.push({ speech, reason: "unsupported-source" });
      continue;
    }
    const bounds = storyboardTickBounds(evidence, { timebase: grid, startPts: 0, containerStartMicros: 0 });
    const frames = speech.endFrame - speech.startFrame;
    if (bounds.end - bounds.start < frames) {
      gaps.push({ speech, reason: "insufficient-coverage" });
      continue;
    }
    const overlayId = `broll-${timeline.revision.sequence}-${index}`;
    placements.push({ speech, sceneId: panel.sceneId, evidence, overlayId });
    operations.push({ type: "insert-occurrence", occurrence: {
      id: overlayId, name: speech.requirement, role: "video", track: 1, attachedTo: anchor.id, mediaId: source.id,
      startTime, durationTime: time(frames), sourceStartTime: time(bounds.start),
    } });
  }
  return { placements, gaps, operations };
}
