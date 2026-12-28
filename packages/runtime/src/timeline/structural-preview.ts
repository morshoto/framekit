import { normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { MediaContext } from "../domain/media.js";
import type { RationalTime } from "../domain/primitives.js";
import type { Clip, ProjectSnapshot, StoryElement } from "../domain/project.js";
import { createTimelineTarget, type TimelineTarget } from "../domain/timeline-target.js";
import { addRationalTimes, parseRational, subtractRationalTimes } from "./rational-time.js";
import {
  comparable, previewPrimaryStorylineReorder, snapshotDigest, validatePrimaryStoryline,
  type PrimaryStorylineDestination,
} from "./reorder-preview.js";

export type PrimaryStorylineEdit =
  | { kind: "place"; occurrenceId: string; mediaId: string; name: string; role: "video";
      start: RationalTime; sourceStart: RationalTime; duration: RationalTime }
  | { kind: "split"; occurrenceId: string; rightOccurrenceId: string; at: RationalTime }
  | { kind: "reorder"; occurrenceId: string; destination: PrimaryStorylineDestination };

export interface PrimaryStorylineEditPreview {
  authorization: "not-authorized";
  target: TimelineTarget;
  snapshotDigest: string;
  edit: PrimaryStorylineEdit;
  source: Required<Pick<MediaContext, "mediaId" | "source" | "sourceRange" | "sourceDigest">>;
  affected: Clip[];
}

const invalid = "STORYLINE_INVALID";

function seconds(time: RationalTime): number {
  const { value, timescale } = parseRational(time, invalid);
  const result = Number(value) / Number(timescale);
  if (!Number.isFinite(result)) throw new Error(invalid + ": unsupported timing");
  return result;
}

function delta(a: RationalTime, b: RationalTime): bigint {
  return parseRational(subtractRationalTimes(a, b, invalid), invalid).value;
}

/** Compare the supplied locators lexically without accessing the filesystem. */
function assertConsistentSourceDigests(snapshot: ProjectSnapshot): void {
  const bySource = new Map<string, string>();
  for (const { source, sourceDigest } of snapshot.media) {
    if (sourceDigest === undefined) continue;
    if (typeof sourceDigest !== "string" || !/^[a-f0-9]{64}$/.test(sourceDigest)
      || typeof source !== "string" || !source.trim() || source !== source.trim() || source.includes("\0")) {
      throw new Error(invalid + ": malformed original source evidence");
    }
    let locator = source;
    if (/^file:/i.test(source)) {
      const url = new URL(source);
      if (!/^file:\/\//i.test(source) || /[?#]/.test(source)) throw new Error(invalid + ": unsupported original URL");
      locator = fileURLToPath(url);
      if (locator.includes("\0")) throw new Error(invalid + ": unsupported original URL");
    }
    // Relative sources share the snapshot's base. Never resolve against process.cwd().
    if (!/^[a-z][a-z0-9+.-]*:/i.test(locator)) locator = normalize(locator);
    const prior = bySource.get(locator);
    if (prior && prior !== sourceDigest) throw new Error(invalid + ": conflicting digests for one original");
    bySource.set(locator, sourceDigest);
  }
}

/** Restrict comparisons to fully covered, single-lane video with explicit source and grid observations. */
function supportedClips(snapshot: ProjectSnapshot): Clip[] {
  const clips = validatePrimaryStoryline(snapshot);
  assertConsistentSourceDigests(snapshot);
  const { frameGridOrigin, frameDuration, durationTime, duration } = snapshot.timeline;
  if (!frameGridOrigin || !frameDuration || !durationTime || duration !== seconds(durationTime)) {
    throw new Error("CAPABILITY_UNAVAILABLE: exact sequence grid and duration required");
  }
  const frame = parseRational(frameDuration, invalid);
  if (frame.value <= 0n) throw new Error(invalid + ": frame duration must be positive");
  let cursor = frameGridOrigin;
  for (const [index, clip] of clips.entries()) {
    if (snapshot.timeline.clips[index]!.id !== clip.id || snapshot.timeline.storyElements[index]!.id !== clip.id) {
      throw new Error(invalid + ": occurrence order disagrees with the primary storyline");
    }
    if (clip.role !== "video" || clip.nativeAudioRole !== undefined || clip.fadeIn !== undefined || clip.fadeOut !== undefined
      || delta(clip.startTime, cursor) !== 0n) {
      throw new Error("CAPABILITY_UNAVAILABLE: contiguous primary video without audio or fades required");
    }
    createTimelineTarget(snapshot, { occurrenceId: clip.id });
    const media = snapshot.media.find((item) => item.mediaId === clip.mediaId)!;
    if (!media.mediaId.trim() || !media.source.trim() || media.mediaKind !== "video" || !media.sourceRange
      || parseRational(media.sourceRange.start, invalid).value < 0n
      || (media.duration !== undefined && media.duration !== seconds(media.sourceRange.duration))
      || !media.sourceDigest) {
      throw new Error("CAPABILITY_UNAVAILABLE: exact video source identity and bounds required");
    }
    const offset = parseRational(subtractRationalTimes(clip.sourceStartTime!, media.sourceRange.start, invalid), invalid);
    if ((offset.value * frame.timescale) % (offset.timescale * frame.value) !== 0n) {
      throw new Error(invalid + ": source offset is off grid");
    }
    cursor = addRationalTimes(cursor, clip.durationTime, invalid);
  }
  if (delta(cursor, addRationalTimes(frameGridOrigin, durationTime, invalid)) !== 0n) {
    throw new Error(invalid + ": incomplete primary coverage");
  }
  return clips;
}

function moved(clip: Clip, startTime: RationalTime): Clip {
  return { ...clip, startTime, start: seconds(startTime) };
}

function sized(clip: Clip, durationTime: RationalTime): Clip {
  return { ...clip, durationTime, duration: seconds(durationTime) };
}

function project(before: ProjectSnapshot, edit: PrimaryStorylineEdit): { expected: ProjectSnapshot; affected: Clip[] } {
  const expected = structuredClone(before);
  const timeline = expected.timeline;
  const clips = supportedClips(expected);
  const byId = new Map(timeline.storyElements.map((element) => [element.id, element]));
  const affected: Clip[] = [];
  switch (edit.kind) {
    case "place": {
      if (edit.role !== "video" || !edit.name.trim() || !edit.occurrenceId.trim() || byId.has(edit.occurrenceId)) {
        throw new Error(invalid + ": placement requires a distinct video occurrence");
      }
      const index = clips.findIndex((clip) => delta(clip.startTime, edit.start) === 0n);
      const end = addRationalTimes(timeline.frameGridOrigin!, timeline.durationTime!, invalid);
      if (index === -1 && delta(edit.start, end) !== 0n) throw new Error(invalid + ": placement requires a cut boundary");
      const slot = index === -1 ? clips.length : index;
      const inserted: Clip = {
        id: edit.occurrenceId, mediaId: edit.mediaId, name: edit.name, track: 0, role: edit.role,
        startTime: edit.start, start: seconds(edit.start), sourceStartTime: edit.sourceStart, sourceStart: seconds(edit.sourceStart),
        durationTime: edit.duration, duration: seconds(edit.duration),
      };
      affected.push(inserted, ...clips.slice(slot).map((clip) => moved(clip, addRationalTimes(clip.startTime, edit.duration, invalid))));
      timeline.clips = [...clips.slice(0, slot), ...affected];
      timeline.durationTime = addRationalTimes(timeline.durationTime!, edit.duration, invalid);
      timeline.duration = seconds(timeline.durationTime);
      break;
    }
    case "split": {
      const index = clips.findIndex((item) => item.id === edit.occurrenceId);
      if (index < 0 || !edit.rightOccurrenceId.trim() || byId.has(edit.rightOccurrenceId)) {
        throw new Error(invalid + ": unique split occurrences required");
      }
      const clip = clips[index]!;
      const leftDuration = subtractRationalTimes(edit.at, clip.startTime, invalid);
      const rightDuration = subtractRationalTimes(clip.durationTime, leftDuration, invalid);
      const sourceStartTime = addRationalTimes(clip.sourceStartTime!, leftDuration, invalid);
      const right = {
        ...moved(sized(clip, rightDuration), edit.at), id: edit.rightOccurrenceId, sourceStartTime,
        ...(clip.sourceStart === undefined ? {} : { sourceStart: seconds(sourceStartTime) }),
      };
      affected.push(sized(clip, leftDuration), right);
      byId.set(right.id, { ...byId.get(clip.id)!, id: right.id });
      timeline.clips = [...clips.slice(0, index), ...affected, ...clips.slice(index + 1)];
      break;
    }
    case "reorder": {
      const plan = previewPrimaryStorylineReorder(before, edit.occurrenceId, edit.destination);
      if (plan.noOp) return { expected, affected };
      affected.push(...plan.after);
      const start = clips.findIndex((clip) => clip.id === plan.before[0]!.id);
      timeline.clips = [...clips.slice(0, start), ...affected, ...clips.slice(start + affected.length)];
      break;
    }
    default: throw new Error(invalid + ": unsupported edit");
  }
  timeline.storyElements = timeline.clips.map(({ id, mediaId, start, duration, startTime, durationTime }): StoryElement => ({
    ...(byId.get(id) ?? { id, mediaId, kind: "asset-clip" }), start, duration, startTime, durationTime,
  }));
  supportedClips(expected);
  return { expected, affected };
}

/** Compare supplied observations only. This cannot establish original-source provenance or authorize dispatch. */
export function previewPrimaryStorylineEdit(before: ProjectSnapshot, edit: PrimaryStorylineEdit): PrimaryStorylineEditPreview {
  const target = createTimelineTarget(before, edit.kind === "place" ? {} : { occurrenceId: edit.occurrenceId });
  const { affected } = project(before, edit);
  const mediaId = edit.kind === "place" ? edit.mediaId : target.mediaId;
  const media = before.media.find((item) => item.mediaId === mediaId);
  if (!media?.sourceRange || !media.sourceDigest) throw new Error("CAPABILITY_UNAVAILABLE: original source is missing");
  const source = { mediaId: media.mediaId, source: media.source, sourceRange: media.sourceRange, sourceDigest: media.sourceDigest };
  return structuredClone({ authorization: "not-authorized" as const, target, snapshotDigest: snapshotDigest(before), edit, source, affected });
}

export function assertPrimaryStorylineEditCurrent(plan: PrimaryStorylineEditPreview, before: ProjectSnapshot): void {
  try {
    if (!isDeepStrictEqual(plan, previewPrimaryStorylineEdit(before, plan.edit))) throw new Error("preview mismatch");
  } catch (cause) {
    throw new Error("STORYLINE_PREVIEW_STALE: baseline or projection changed", { cause });
  }
}

function assertObservation(expected: ProjectSnapshot, previous: ProjectSnapshot, observed: ProjectSnapshot, advance: boolean): void {
  supportedClips(observed);
  if (advance) {
    if (!observed.revision.id.trim() || !observed.revision.timestamp.trim() || observed.revision.id === previous.revision.id
      || observed.revision.sequence <= previous.revision.sequence) throw new Error("revision did not advance");
    expected.revision = structuredClone(observed.revision);
  }
  if (!isDeepStrictEqual(comparable(expected), comparable(observed))) throw new Error("unexpected storyline or unrelated change");
}

/** Never compensate or retry a failed observation. The owning provider must retain its recovery guard. */
export function verifyPrimaryStorylineEdit(plan: PrimaryStorylineEditPreview, before: ProjectSnapshot, after: ProjectSnapshot): void {
  try {
    assertPrimaryStorylineEditCurrent(plan, before);
    const { expected, affected } = project(before, plan.edit);
    assertObservation(expected, before, after, affected.length > 0);
  } catch (cause) {
    throw new Error("RECOVERY_REQUIRED: structural readback did not match", { cause });
  }
}

export function verifyPrimaryStorylineUndo(
  plan: PrimaryStorylineEditPreview, before: ProjectSnapshot, after: ProjectSnapshot, restored: ProjectSnapshot,
): void {
  verifyPrimaryStorylineEdit(plan, before, after);
  try {
    if (!plan.affected.length || restored.revision.id === before.revision.id) throw new Error("no edit or replayed revision");
    assertObservation(structuredClone(before), after, restored, true);
  } catch (cause) {
    throw new Error("RECOVERY_REQUIRED: structural restoration did not match", { cause });
  }
}
