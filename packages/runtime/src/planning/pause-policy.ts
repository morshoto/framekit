import type { MediaSourceIdentity, SpeechOccurrenceMapping } from "../domain/media.js";
import type { TimeRange } from "../domain/primitives.js";
import type { Clip } from "../domain/project.js";
import { parseRational } from "../timeline/rational-time.js";
import type { MusicLevelReader } from "./measured-music.js";
import { checkQuietCut, refineSpeechCut, type SpeechCutPolicy, type SpeechCutRefinement } from "./speech-cut-refinement.js";

export interface PausePolicy {
  minimumGapSeconds: number;
  targetPauseSeconds: number;
  includeHesitations?: boolean;
  /** Sequence seconds. Any overlap protects the whole pause. */
  protectedRanges?: { start: number; end: number }[];
}

export interface PauseReview {
  kind: "sentence-break" | "hesitation" | "breath" | "possible-speech" | "music" | "protected" | "uncertain";
  range: TimeRange;
  originalSeconds: number;
  removedSeconds: number;
  remainingSeconds: number;
  targetPauseSeconds: number;
}

export function validatePausePolicy(policy: PausePolicy) {
  if (!policy || !Number.isFinite(policy.minimumGapSeconds) || !Number.isFinite(policy.targetPauseSeconds)
    || policy.minimumGapSeconds > 60 || policy.targetPauseSeconds <= 0 || policy.minimumGapSeconds <= policy.targetPauseSeconds
    || (policy.includeHesitations !== undefined && typeof policy.includeHesitations !== "boolean")
    || (policy.protectedRanges !== undefined && (!Array.isArray(policy.protectedRanges) || policy.protectedRanges.length > 100
      || policy.protectedRanges.some(range => !range || !Number.isFinite(range.start) || !Number.isFinite(range.end)
        || range.start < 0 || range.end <= range.start)))) {
    throw new Error("PAUSE_POLICY_INVALID: require 0 < target pause < minimum gap ≤ 60 seconds and valid sequence ranges.");
  }
}

interface PauseResult { pause: PauseReview; rationale: string; refinement?: SpeechCutRefinement }

/** Only adjacent transcript words inside one occurrence can define a pause.
 * Never join evidence across a cut or turn a bed-only region into a removal. */
export async function planPauses(
  mapping: SpeechOccurrenceMapping, policy: PausePolicy, source: MediaSourceIdentity, clips: readonly Clip[],
  read?: MusicLevelReader, edges: SpeechCutPolicy = { guardFrames: 1, maxAdjustmentFrames: 0 },
) {
  validatePausePolicy(policy);
  const output: PauseResult[] = [];
  const frame = parseRational(mapping.sequenceFrameDuration, "PAUSE_POLICY_INVALID");
  const step = Number(frame.value) / Number(frame.timescale);
  const time = (n: number) => ({ value: String(BigInt(n) * frame.value), timescale: String(frame.timescale) });
  const seconds = (n: number) => Number(BigInt(n) * frame.value) / Number(frame.timescale);
  const words = [...mapping.words].sort((a,b) => a.sequenceRange.start - b.sequenceRange.start);
  let measured = 0;
  let limited = false;
  for (const [index, left] of words.entries()) {
    const right = words[index + 1];
    if (!right) break;
    const range = { start: left.sequenceRange.end, end: right.sequenceRange.start };
    const originalSeconds = range.end - range.start;
    if (originalSeconds + 1e-9 < policy.minimumGapSeconds || originalSeconds <= policy.targetPauseSeconds) continue;
    if (output.length >= 100) { limited = true; break; }
    // A trailing ellipsis may mark a restart or an intentional hesitation.
    const ending = left.word.text.trim().replace(/["'”’」』）)]+$/u, "").trimEnd();
    const sentence = /[。！？.!?]$/u.test(ending) && !/[.。]\s*[.。]$/u.test(ending);
    const pause: PauseReview = { kind: sentence ? "sentence-break" : "hesitation", range, originalSeconds,
      removedSeconds: 0, remainingSeconds: originalSeconds, targetPauseSeconds: policy.targetPauseSeconds };
    const hold = (kind: PauseReview["kind"], rationale: string, refinement?: SpeechCutRefinement) => {
      output.push({ pause: { ...pause, kind }, rationale, ...(refinement ? { refinement } : {}) });
    };
    const overlaps = (other: TimeRange) => range.start < other.end && other.start < range.end;
    if (policy.protectedRanges?.some(overlaps) || mapping.protectedSegments?.some(item => overlaps(item.sequenceRange))) {
      hold("protected", "A protected interval touches this pause. Keep the whole gap.");
      continue;
    }
    if (clips.some(clip => clip.enabled !== false && clip.role === "music" && overlaps({start:clip.start,end:clip.start+clip.duration}))) {
      hold("music", "Music occupies this interval. Review the mix before changing its timing.");
      continue;
    }
    const interior = [...(mapping.vadSegments??[]),...(mapping.silenceSegments??[])].filter(item => overlaps(item.sequenceRange));
    if (interior.some(item => item.segment.kind === "breath")) {
      hold("breath", "Keep the audible breath and its surrounding pause.");
      continue;
    }
    if (interior.some(item => item.segment.kind === "speech")) {
      hold("possible-speech", "VAD reports speech beyond the transcript. Listen for quiet words.");
      continue;
    }
    if (interior.some(item => item.segment.kind !== "silence" || (item.segment.confidence ?? 1) < 0.8)) {
      hold("uncertain", "Non-speech sounds or uncertain VAD evidence need review.");
      continue;
    }
    if (!sentence && !policy.includeHesitations) {
      hold("hesitation", "This pause is inside a thought. Keep it unless hesitation shortening is requested.");
      continue;
    }
    // Remove whole frames without undershooting the target, sharing any odd frame with the following onset.
    const first = Math.round(left.frameAlignedRange.end / step);
    const last = Math.round(right.frameAlignedRange.start / step);
    const count = Math.floor((originalSeconds - policy.targetPauseSeconds) / step + 1e-9);
    const offset = first + Math.floor((last - first - count) / 2);
    if (![first, last, count, offset].every(Number.isSafeInteger) || count < 1 || offset < first || offset + count > last) {
      hold("uncertain", "The requested duration does not fit the frame grid and speech edges.");
      continue;
    }
    if (measured >= 10) { limited = true; break; }
    measured++;
    const proposal = { start: seconds(offset), end: seconds(offset + count), startTime: time(offset), durationTime: time(count) };
    const refinement = await checkQuietCut(refineSpeechCut(mapping, proposal, "silence", edges), mapping, source, read);
    if (!refinement.adjusted) {
      hold("uncertain", refinement.reason, refinement);
      continue;
    }
    const removedSeconds = refinement.adjusted.end - refinement.adjusted.start;
    const remainingSeconds = originalSeconds - removedSeconds;
    if (remainingSeconds < policy.targetPauseSeconds - 1e-9 || remainingSeconds > policy.targetPauseSeconds + step + 1e-9) {
      hold("uncertain", "The safety guards do not allow the requested target within one frame.");
      continue;
    }
    output.push({ pause: { ...pause, removedSeconds, remainingSeconds }, refinement,
      rationale: sentence ? "Shorten the sentence break. Listen to both phrases before approval."
        : "Shorten the selected hesitation. Review whether the speaker intended this pause." });
  }
  return { output, limited };
}
