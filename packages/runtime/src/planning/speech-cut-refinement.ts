import type { MusicLevelReader } from "./measured-music.js";
import type { MappedSpeechWord, SpeechOccurrenceMapping, MediaSourceIdentity } from "../domain/media.js";
import type { RationalTime, TimeRange } from "../domain/primitives.js";
import { parseRational } from "../timeline/rational-time.js";

export interface SpeechCutPolicy {
  /** Minimum whole frames retained beside speech and breaths. */
  guardFrames: number;
  /** Maximum movement inward at each edge of the proposed deletion. */
  maxAdjustmentFrames: number;
}

export interface SpeechCutRefinement extends SpeechCutPolicy {
  occurrenceId: string;
  original: TimeRange;
  adjusted?: TimeRange & { startTime: RationalTime; durationTime: RationalTime };
  affectedWords: { text: string; range: TimeRange; disposition: "preserve" | "requested-removal" }[];
  status: "adjusted" | "unchanged" | "review-required";
  reason: string;
  acoustic?: { peak: number; rms: number; maxPeakDbfs: number };
  verification: "unverified";
}

export function validateSpeechCutPolicy(policy: SpeechCutPolicy) {
  if (!policy || !Number.isInteger(policy.guardFrames) || policy.guardFrames < 1 || policy.guardFrames > 30
    || !Number.isInteger(policy.maxAdjustmentFrames) || policy.maxAdjustmentFrames < 0 || policy.maxAdjustmentFrames > 300) {
    throw new Error("AGENT_CUT_INVALID: expected 1–30 guard frames and a 0–300 frame inward search window");
  }
}

const overlap = (a: TimeRange, b: TimeRange) => a.start < b.end && b.start < a.end;

/** Check the full word, including any retained part of an alternative take. */
export function corroboratesWord(mapping: SpeechOccurrenceMapping, word: MappedSpeechWord) {
  return word.word.confidence >= 0.8 && !!mapping.vadSegments?.some(entry => entry.segment.kind === "speech"
    && (entry.segment.confidence ?? 1) >= 0.8
    && entry.sourceRange.start <= word.sourceRange.start && entry.sourceRange.end >= word.sourceRange.end)
    && !mapping.vadSegments.some(entry => entry.segment.kind === "silence" && overlap(entry.sourceRange, word.sourceRange))
    && !mapping.silenceSegments?.some(entry => overlap(entry.sourceRange, word.sourceRange));
}

/** The mapper has already rounded evidence outward on the selected occurrence's
 * frame grid. Keep whole requested words or abstain; never add a new removal. */
export function refineSpeechCut(
  mapping: SpeechOccurrenceMapping, original: TimeRange, intent: "silence" | "semantic" | "filler", policy: SpeechCutPolicy,
): SpeechCutRefinement {
  validateSpeechCutPolicy(policy);
  const frame = parseRational(mapping.sequenceFrameDuration, "AGENT_CUT_INVALID");
  const frames = (time?: RationalTime) => {
    if (!time || frame.value <= 0n) throw new Error("AGENT_CUT_INVALID: exact timing is required");
    const t = parseRational(time, "AGENT_CUT_INVALID");
    const numerator = t.value * frame.timescale;
    const denominator = t.timescale * frame.value;
    if (numerator < 0n || numerator % denominator !== 0n) throw new Error("AGENT_CUT_INVALID: expected aligned timing");
    return numerator / denominator;
  };
  const bounds = (range: TimeRange) => {
    const start = frames(range.startTime);
    return { start, end: start + frames(range.durationTime) };
  };
  const proposed = bounds(original);
  let { start, end } = proposed;
  const guard = BigInt(policy.guardFrames);
  const affectedWords: SpeechCutRefinement["affectedWords"] = [];
  const base = { occurrenceId: mapping.occurrenceId, original: structuredClone(original), ...policy, affectedWords, verification: "unverified" as const };
  const review = (reason: string): SpeechCutRefinement => ({ ...base, status: "review-required", reason });
  const targets = new Set<MappedSpeechWord>();
  let left: MappedSpeechWord | undefined;
  let right: MappedSpeechWord | undefined;
  for (const word of mapping.words) {
    const w = bounds(word.frameAlignedRange);
    const target = intent !== "silence" && w.start >= proposed.start && w.end <= proposed.end;
    if (target) targets.add(word);
    else if (w.start < proposed.start && (!left || word.sequenceRange.end > left.sequenceRange.end)) left = word;
    else if (w.end > proposed.end && (!right || word.sequenceRange.start < right.sequenceRange.start)) right = word;
    if (w.end + guard > proposed.start && w.start - guard < proposed.end) {
      affectedWords.push({ text: word.word.text, range: structuredClone(word.sequenceRange), disposition: target ? "requested-removal" : "preserve" });
    }
  }
  if (!mapping.vadSegments || mapping.capability !== "transcription-plus-vad") return review("Complete VAD coverage is required.");
  if (intent !== "silence" && !targets.size) return review("No whole requested word fits inside the proposed removal.");
  if (!left || !right) return review("Both neighboring words must belong to this occurrence. Check the adjacent clip.");
  const silence = [...(mapping.silenceSegments ?? []), ...mapping.vadSegments.filter(entry => entry.segment.kind === "silence")];
  for (const word of [left, right, ...targets]) {
    if (!corroboratesWord(mapping,word)) {
      return review("Low confidence or conflicting word and VAD timing. Review the adjacent speech.");
    }
  }
  // Never split a protected interval into two edits or move a deletion to another gap.
  const retain = (range: TimeRange) => {
    const segment = bounds(range);
    if (segment.start <= proposed.start) {
      if (segment.end + guard > start) start = segment.end + guard;
    } else if (segment.end >= proposed.end) {
      if (segment.start - guard < end) end = segment.start - guard;
    } else return false;
    return true;
  };
  for (const word of mapping.words) {
    if (!targets.has(word) && !retain(word.frameAlignedRange)) return review("A word inside the gap must be preserved.");
  }
  for (const segment of mapping.protectedSegments ?? []) {
    if (!retain(segment.frameAlignedRange)) return review("Protected content lies inside the proposed removal.");
  }
  const targetWords = [...targets];
  const targetSpans: TimeRange[] = [];
  for (const segment of mapping.vadSegments) {
    if (segment.segment.kind === "silence") continue;
    if (segment.segment.kind === "speech" && targetWords.some(word => overlap(segment.sourceRange, word.sourceRange))) {
      targetSpans.push(segment.frameAlignedRange);
      const span = bounds(segment.frameAlignedRange);
      if (span.start < proposed.start || span.end > proposed.end || [left,right].some(word => overlap(segment.sourceRange,word.sourceRange))) {
        return review("VAD joins the requested words to retained speech. Review the whole take.");
      }
      continue;
    }
    if (!retain(segment.frameAlignedRange)) return review("Unexpected speech, breath or other sound inside the gap.");
  }
  if (end <= start) return review("No whole frame remains after protecting both speech edges.");
  const max = BigInt(policy.maxAdjustmentFrames);
  if (start - proposed.start > max || proposed.end - end > max) return review("Required movement exceeds the allowed search window.");
  for (const range of [...targetSpans, ...targetWords.map(word => word.frameAlignedRange)]) {
    const target = bounds(range);
    if (target.start < start || target.end > end) return review("The guard would truncate an intended removal. Review the take.");
  }
  const time = (n: bigint) => ({ value:String(n * frame.value), timescale:String(frame.timescale) });
  const seconds = (n: bigint) => Number(n * frame.value) / Number(frame.timescale);
  const adjusted = { start: seconds(start), end: seconds(end), startTime: time(start), durationTime: time(end-start) };
  if (intent === "silence" && silence.length && !silence.some(s => s.sequenceRange.start <= adjusted.start && s.sequenceRange.end >= adjusted.end)) {
    return review("Reported silence does not cover the proposed interval.");
  }
  const changed = start !== proposed.start || end !== proposed.end;
  return { ...base, adjusted, status: changed ? "adjusted" : "unchanged",
    reason: changed ? "Shrank the proposed removal to protect speech, breaths and guard frames. Preview and approve this range separately."
      : "The proposal already retains the requested speech margins. Listen before approval." };
}

/** A peak can veto an apparent gap. Low energy alone cannot authorize a cut. */
export async function checkQuietCut(
  result: SpeechCutRefinement,
  mapping: SpeechOccurrenceMapping,
  source: MediaSourceIdentity,
  read?: MusicLevelReader,
): Promise<SpeechCutRefinement> {
  if (!result.adjusted) return result;
  const { adjusted, ...base } = result;
  const check = await checkQuietRange(adjusted, mapping, source, read);
  return check.reason ? { ...base, status:"review-required", ...check, reason:check.reason } : { ...result, acoustic:check.acoustic };
}

export async function checkQuietRange(
  adjusted: TimeRange, mapping: SpeechOccurrenceMapping, source: MediaSourceIdentity, read?: MusicLevelReader,
) {
  const duration = adjusted.end-adjusted.start;
  const start = mapping.sourceRange.start + (adjusted.start-mapping.sequenceRange.start);
  const signal = await read?.({source:structuredClone(source), role:"dialogue", preserveChannels:true, start, duration, windows:[{ start:0,end:duration }]});
  if (!signal || !Number.isFinite(signal.peak) || signal.peak < 0 || !Number.isFinite(signal.rms)
    || signal.rms < 0 || signal.rms > signal.peak) {
    return { reason:"Source-bound acoustic evidence is unavailable. Check the proposed gap manually." };
  }
  const acoustic = { peak:signal.peak, rms:signal.rms, maxPeakDbfs:-45 };
  if (signal.peak > 10 ** (acoustic.maxPeakDbfs / 20)) {
    return { acoustic, reason:"Decoded sound exceeds the quiet-gap ceiling. Check for breaths, soft speech or music." };
  }
  return { acoustic };
}
