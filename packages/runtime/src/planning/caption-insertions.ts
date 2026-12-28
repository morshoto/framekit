import type { RationalTime, TimeRange } from "../domain/primitives.js";
import type { Clip } from "../domain/project.js";
import { addRationalTimes, parseRational, subtractRationalTimes } from "../timeline/rational-time.js";
import type { AnalysisRef } from "./analysis-evidence.js";
import type { CaptionGroup, CaptionPlanRequest, CaptionWord } from "./caption-planning.js";

export interface CaptionInsertionRequest {
  text: string;
  sourceStartTime: RationalTime;
  sequenceStartTime: RationalTime;
  durationTime: RationalTime;
  uncertaintySeconds: number;
  reviewed: true;
}

export interface CaptionInsertionEvidence {
  origin: "reviewer";
  text: string;
  occurrenceId: string;
  mediaId: string;
  sourceDigest: string;
  artifactDigest: string;
  sourceRange: TimeRange;
  sequenceRange: TimeRange;
  uncertaintySeconds: number;
  review: "caller-asserted";
}

const invalid = (reason: string): never => { throw new Error("CAPTION_INSERTION_INVALID: " + reason); };
function compare(left: RationalTime, right: RationalTime): bigint {
  const a = parseRational(left, "CAPTION_INSERTION_INVALID"), b = parseRational(right, "CAPTION_INSERTION_INVALID");
  return a.value * b.timescale - b.value * a.timescale;
}
function range(startTime: RationalTime, durationTime: RationalTime): TimeRange {
  const seconds = (time: RationalTime) => Number(time.value) / Number(time.timescale);
  const start = seconds(startTime), end = seconds(addRationalTimes(startTime, durationTime));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) invalid("Invalid exact caption range.");
  return { startTime, durationTime, start, end };
}
function overlaps(left: TimeRange, right: TimeRange): boolean {
  return compare(left.startTime!, addRationalTimes(right.startTime!, right.durationTime!)) < 0n
    && compare(right.startTime!, addRationalTimes(left.startTime!, left.durationTime!)) < 0n;
}

/** Manual cues are separate from recognized words, even if a word was omitted. */
export function bindCaptionInsertions(request: CaptionPlanRequest, ref: AnalysisRef, clip: Clip, words: CaptionWord[]): CaptionGroup[] {
  if (request.insertions === undefined) return [];
  if (!Array.isArray(request.insertions) || request.insertions.length > 100) invalid("Supply at most 100 reviewed spans.");
  const frame = parseRational(request.snapshot.timeline.frameDuration!, "CAPTION_INSERTION_INVALID");
  if (frame.value <= 0n || !ref.source.sourceDigest || clip.enabled === false) return invalid("Verified source, enabled occurrence and frame grid required.");
  const aligned = (time: RationalTime) => {
    const value = parseRational(time, "CAPTION_INSERTION_INVALID");
    return value.value * frame.timescale % (value.timescale * frame.value) === 0n;
  };
  const groups: CaptionGroup[] = [];
  for (const item of request.insertions) {
    if (!item || item.reviewed !== true || !Number.isFinite(item.uncertaintySeconds) || item.uncertaintySeconds < 0
      || typeof item.text !== "string" || item.text.length > 400 || /[\u0000-\u0009\u000b-\u001f\u007f]/u.test(item.text)) {
      invalid("Supply reviewed text, timing and nonnegative boundary uncertainty.");
    }
    const lines = item.text.split("\n");
    if (lines.length > request.maxLines || lines.some((line) => !line.trim() || line.trim() !== line || Array.from(line).length > request.maxCharsPerLine)) {
      invalid("Manual text must fit the requested lines without truncation.");
    }
    const { sourceStartTime, sequenceStartTime, durationTime } = item;
    if (![sourceStartTime, sequenceStartTime, durationTime].every((time) => /^\d{1,30}$/.test(time?.value) && /^[1-9]\d{0,29}$/.test(time?.timescale))
      || !aligned(sequenceStartTime) || !aligned(durationTime) || BigInt(durationTime.value) <= 0n) invalid("Supply positive duration and frame-aligned sequence timing.");
    const offset = subtractRationalTimes(sequenceStartTime, clip.startTime);
    const expected = addRationalTimes(clip.sourceStartTime ?? { value: "0", timescale: "1" }, offset);
    if (BigInt(offset.value) < 0n || compare(addRationalTimes(offset, durationTime), clip.durationTime) > 0n
      || compare(sourceStartTime, expected) !== 0n) invalid("Reviewed source and sequence times must map exactly inside the target occurrence.");
    const sourceRange = range(sourceStartTime, durationTime), sequenceRange = range(sequenceStartTime, durationTime);
    if (words.some((word) => overlaps(word.frameAlignedRange, sequenceRange)) || groups.some((group) => overlaps(group.sequenceRange, sequenceRange))) {
      invalid("Manual timing conflicts with a transcript word or another insertion.");
    }
    groups.push({ lines, sequenceRange, words: [], emphasis: [], insertion: {
      origin: "reviewer", text: item.text, occurrenceId: clip.id, mediaId: ref.source.mediaId, sourceDigest: ref.source.sourceDigest,
      artifactDigest: ref.artifactDigest, sourceRange, sequenceRange, uncertaintySeconds: item.uncertaintySeconds, review: "caller-asserted",
    } });
  }
  return groups.sort((a, b) => a.sequenceRange.start - b.sequenceRange.start);
}

/** A transcript group must never bridge a separately reviewed insertion. */
export function spansInsertion(words: CaptionWord[], manual: CaptionGroup[]): boolean {
  if (!manual.length || words.length < 2) return false;
  const start = words[0]!.frameAlignedRange.startTime!;
  const last = words.at(-1)!.frameAlignedRange;
  const end = addRationalTimes(last.startTime!, last.durationTime!);
  return manual.some((group) => compare(group.sequenceRange.startTime!, start) >= 0n && compare(group.sequenceRange.startTime!, end) < 0n);
}
