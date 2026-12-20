import type { VisualAnalysis, VisualSubject } from "../domain/media.js";
import type { RationalTime } from "../domain/primitives.js";
import type { AnalysisRef } from "../planning/analysis-evidence.js";
import type { TimelineIr } from "../timeline/editing-session.js";
import { addRationalTimes as add, parseRational, subtractRationalTimes as sub } from "../timeline/rational-time.js";
import { validateVisualAnalysis } from "./analysis.js";

export type CropAspectRatio = "9:16" | "4:5" | "1:1";
type Box = NonNullable<VisualSubject["box"]>;
interface CropSegment {
  occurrenceId?: string;
  sourceStart: RationalTime;
  sourceEnd: RationalTime;
  timelineStart?: RationalTime;
  timelineEnd?: RationalTime;
  frame?: { time: RationalTime; index: number; error: RationalTime; tolerance: RationalTime };
  warnings: string[];
  subject?: VisualSubject;
  crop?: Box;
  contextAlternative?: { crop: Box; evidence: VisualSubject; reason: string };
  reason: string;
}
const zero = { value: "0", timescale: "1" };
function parts(value: RationalTime) { return parseRational(value, "CROP_CLOCK_UNKNOWN"); }
function compare(a: RationalTime, b: RationalTime) {
  const difference = parts(sub(a, b)).value;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}
function seconds(value: number, timebase?: RationalTime): RationalTime {
  // Recover a provider's clock tick when JS decimal transport lost only
  // floating-point precision, without snapping arbitrary user ranges.
  if (timebase) {
    const ticks = value * Number(timebase.timescale) / Number(timebase.value);
    if (Number.isSafeInteger(Math.round(ticks)) && Math.abs(ticks - Math.round(ticks)) <= Number.EPSILON * Math.max(1, ticks) * 4) {
      return add(zero, { value: String(BigInt(Math.round(ticks)) * BigInt(timebase.value)), timescale: timebase.timescale });
    }
  }
  const [coefficient, power] = String(value).split("e");
  const scale = (coefficient!.split(".")[1]?.length ?? 0) - Number(power ?? 0);
  const digits = BigInt(coefficient!.replace(".", ""));
  return add(zero, { value: String(digits * 10n ** BigInt(Math.max(0, -scale))), timescale: String(10n ** BigInt(Math.max(0, scale))) });
}
const later = (a: RationalTime, b: RationalTime) => compare(a, b) >= 0 ? a : b;
const earlier = (a: RationalTime, b: RationalTime) => compare(a, b) <= 0 ? a : b;

/** Round inward. A frame outside the supported half-open interval cannot carry a proposal. */
function supportedFrame(start: RationalTime, end: RationalTime, origin: RationalTime, duration: RationalTime) {
  const delta = parts(sub(start, origin));
  const step = parts(duration);
  if (step.value <= 0n) return undefined;
  const n = delta.value * step.timescale;
  const d = delta.timescale * step.value;
  const index = n > 0n ? (n + d - 1n) / d : n / d;
  if (!Number.isSafeInteger(Number(index))) return undefined;
  const time = add(origin, { value: String(index * step.value), timescale: String(step.timescale) });
  if (compare(time, end) >= 0) return undefined;
  return { time, index: Number(index), error: sub(time, start), tolerance: duration };
}

/** Read-only, unit-speed proposals. Caller pins and verifies the supplied source artifact first. */
export function previewSubjectCrops(timeline: TimelineIr, ref: AnalysisRef, visual: VisualAnalysis, aspectRatio: CropAspectRatio) {
  const { sequence, revision } = timeline;
  const sources = timeline.resources.filter(resource => resource.id === ref.source.mediaId);
  const source = sources[0];
  if (ref.kind !== "visual" || sources.length !== 1 || source?.mediaKind !== "video" || source.sourceKind !== "local-file"
    || source.source !== ref.source.source || !source.sourceDigest || source.sourceDigest !== ref.source.sourceDigest
    || revision.id !== ref.revision.id || revision.timestamp !== ref.revision.timestamp || revision.sequence !== ref.revision.sequence) {
    throw new Error("CROP_STALE: visual identity or revision changed");
  }
  validateVisualAnalysis(visual, ref.source, ref.provider, ref.analysisRevision);
  const observed = visual.sampling!.observedRange;
  if (ref.range.start < observed.start || ref.range.end > observed.end || !(ref.range.start < ref.range.end)) {
    throw new Error("CROP_STALE: source range exceeds visual evidence");
  }
  const video = source.metadata?.streams.filter(stream => stream.kind === "video");
  const stream = video?.[0];
  const preview = { previewOnly: true as const, execution: "UNSUPPORTED_ANIMATED_TRANSFORM", aspectRatio, analysisRef: ref,
    projectId: timeline.project.id, sequenceId: sequence.id, sampling: visual.sampling, segments: [] as CropSegment[] };
  const unavailable = (reason: string) => ({ ...preview, status: "UNAVAILABLE" as const, reason });
  if (video?.length !== 1 || !stream?.width || !stream.height || stream.width <= 0 || stream.height <= 0) return unavailable("SOURCE_GEOMETRY_UNKNOWN");
  const ratio = { "9:16": 9/16, "4:5": 4/5, "1:1": 1 }[aspectRatio];
  const factor = ratio * stream.height / stream.width;
  const width = Math.min(1, factor), height = Math.min(1, 1 / factor);
  const occurrences = sequence.occurrences.filter(item => item.mediaId === source.id && item.enabled !== false)
    .sort((a, b) => compare(a.startTime, b.startTime));
  if (occurrences.length > 128 || visual.subjects.length > 2048 || visual.scenes.length > 2048
    || Math.max(1, occurrences.length) * (visual.subjects.length + visual.scenes.length) > 8000) return unavailable("PREVIEW_BUDGET_EXCEEDED");
  const tracks = visual.subjects.map(subject => ({ start: seconds(subject.start!, visual.sourceTimebase), end: seconds(subject.end!, visual.sourceTimebase), subject }));
  tracks.sort((a, b) => compare(a.start, b.start));
  const cuts = visual.scenes.filter(scene => scene.cut).map(scene => seconds(scene.start, visual.sourceTimebase)).sort(compare);
  const requestedStart = ref.range.startTime ?? seconds(ref.range.start, visual.sourceTimebase);
  const requestedEnd = ref.range.durationTime ? add(requestedStart, ref.range.durationTime) : seconds(ref.range.end, visual.sourceTimebase);
  const cutKeys = new Set(cuts.map(time => time.value + "/" + time.timescale));
  let transformed = 0, unsupportedFrame = 0;
  for (const clip of occurrences.length ? occurrences : [undefined]) {
    // Timeline trims use the resource clock. The provider decodes from local zero.
    const start = clip ? sub(clip.sourceStartTime ?? zero, source.sourceRange?.start ?? zero) : zero;
    const left = later(start, requestedStart);
    const right = clip ? earlier(add(start, clip.durationTime), requestedEnd) : requestedEnd;
    if (compare(left, right) >= 0) continue;
    const boundaries = [left, right, ...tracks.flatMap(track => [track.start, track.end]), ...cuts]
      .filter(point => compare(point, left) >= 0 && compare(point, right) <= 0).sort(compare)
      .filter((point, i, list) => !i || compare(point, list[i-1]!) !== 0);
    const clock = clip ? sequence.frameDuration : stream.frameRate && { value: stream.frameRate.timescale, timescale: stream.frameRate.value };
    const origin = clip ? sequence.frameGridOrigin ?? zero : zero;
    let cursor = 0, cut = 0;
    let candidates: typeof tracks = [];
    for (let i = 0; i+1 < boundaries.length; i++) {
      const sourceStart = boundaries[i]!, sourceEnd = boundaries[i+1]!;
      const map = (time: RationalTime) => clip ? add(clip.startTime, sub(time, start)) : time;
      const a = map(sourceStart), b = map(sourceEnd);
      const warnings: string[] = [];
      const segment: CropSegment = { sourceStart, sourceEnd, warnings, reason: "Review the original framing.",
        ...(clip ? { occurrenceId: clip.id, timelineStart: a, timelineEnd: b } : {}) };
      preview.segments.push(segment);
      if (!clip) warnings.push("SOURCE_ONLY");
      if (clip?.transform) warnings.push("EXISTING_TRANSFORM");
      const normalized = add(zero, sourceStart);
      if (cutKeys.has(normalized.value + "/" + normalized.timescale)) warnings.push("SHOT_CHANGE");
      if (clock) segment.frame = supportedFrame(a, b, origin, clock);
      if (!segment.frame) warnings.push("NO_SUPPORTED_FRAME");
      else if (parts(segment.frame.error).value !== 0n) warnings.push("FRAME_ALIGNED_INWARD");
      while (cursor < tracks.length && compare(tracks[cursor]!.start, sourceStart) <= 0) candidates.push(tracks[cursor++]!);
      candidates = candidates.filter(track => compare(sourceStart, track.end) < 0);
      while (cut < cuts.length && compare(cuts[cut]!, sourceStart) <= 0) cut++;
      const subject = candidates[0]?.subject;
      if (candidates.length > 1) warnings.push("MULTIPLE_SUBJECTS");
      else if (!subject?.box) warnings.push("TRACK_GAP_OR_OCCLUSION");
      else if (cut && compare(candidates[0]!.start, cuts[cut-1]!) < 0) warnings.push("TRACK_CROSSES_CUT");
      else if (subject.confidence < .65) warnings.push("LOW_CONFIDENCE");
      else if (clip?.transform) transformed++;
      else if (!segment.frame) unsupportedFrame++;
      else {
        segment.subject = subject;
        const box = subject.box;
        const place = (center: number, extent: number) => Math.max(0, Math.min(1-extent, center - extent/2));
        const x = place(box.x + box.width/2, width), y = place(box.y + box.height/2, height);
        if (box.x < x + width*.05 || box.x + box.width > x + width*.95
          || box.y < y + height*.05 || box.y + box.height > y + height*.95) warnings.push("SAFE_ZONE_EXCEEDED");
        segment.crop = { x, y, width, height };
        segment.reason = "Center the sampled subject within the source bounds. Check the 5% inset before use.";
        // A tight box may omit the person handling an object. A different
        // subject in the next sample can suggest space to inspect, never a
        // track in the gap or an assertion of simultaneous visibility.
        const next = tracks[cursor];
        const other = next?.subject;
        if (box.width > width*.9 && visual.sampling!.sceneChanges && next && other?.box
          && other.confidence >= .65 && other.label.toLowerCase() !== subject.label.toLowerCase()
          && compare(next.start, candidates[0]!.end) >= 0 && compare(next.end, right) <= 0
          && compare(next.start, add(candidates[0]!.start, seconds(1))) <= 0
          && (!cuts[cut] || compare(next.end, cuts[cut]!) <= 0)
          && (!tracks[cursor+1] || compare(next.end, tracks[cursor+1]!.start) <= 0)
          && other.box.y < box.y + box.height && box.y < other.box.y + other.box.height
          && other.box.x < box.x + box.width && box.x < other.box.x + other.box.width) {
          const primary = box.x + box.width/2, context = other.box.x + other.box.width/2;
          const shifted = place((primary + context)/2, width);
          const inside = (center: number, start: number, extent: number) =>
            center >= start + extent*.05 && center <= start + extent*.95;
          if (Math.abs(shifted - x) >= width*.05 && [box, other.box].every(sample =>
            inside(sample.x + sample.width/2, shifted, width) && inside(sample.y + sample.height/2, y, height))) {
            segment.contextAlternative = {
              crop: { x: shifted, y, width, height }, evidence: other,
              reason: "Compare both sampled centers. The next subject may not be visible yet. Check clipped edges.",
            };
          }
        }
      }
    }
  }
  if (!preview.segments.some(segment => segment.crop)) {
    // Count only reliable subject samples. Gaps cannot explain why a valid sample was blocked.
    if (transformed > 0 && transformed >= unsupportedFrame) return unavailable("EXISTING_TRANSFORM");
    if (unsupportedFrame > 0) return unavailable("NO_SUPPORTED_FRAME");
    return unavailable("NO_SUPPORTED_SUBJECT");
  }
  return { ...preview, status: preview.segments.some(s => !s.crop || s.warnings.length) ? "PARTIAL" as const : "AVAILABLE" as const };
}
