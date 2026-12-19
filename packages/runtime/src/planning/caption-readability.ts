import type { RationalTime, TimeRange } from "../domain/primitives.js";
import type { Clip } from "../domain/project.js";
import { addRationalTimes, parseRational } from "../timeline/rational-time.js";
import type { CaptionGroup, CaptionWord } from "./caption-planning.js";

export interface CaptionReadabilityPolicy {
  language: "en" | "ja";
  maxCharactersPerSecond: number;
  minDurationSeconds: number;
  minGapSeconds: number;
  /** Only explicitly selected titles that still match the original cue. */
  retimeExisting?: boolean;
}
export interface CaptionReadabilityReview {
  originalRange: TimeRange;
  characters: number;
  charactersPerSecond: number;
  requiredFrames: number;
  gapFrames?: number;
  reasons: string[];
  unmet: (keyof CaptionReadabilityPolicy)[];
}

export function validReadability(policy: CaptionReadabilityPolicy): boolean {
  return !!policy && ["en", "ja"].includes(policy.language)
    && Number.isFinite(policy.maxCharactersPerSecond) && policy.maxCharactersPerSecond >= 1 && policy.maxCharactersPerSecond <= 100
    && Number.isFinite(policy.minDurationSeconds) && policy.minDurationSeconds > 0 && policy.minDurationSeconds <= 10
    && Number.isFinite(policy.minGapSeconds) && policy.minGapSeconds >= 0 && policy.minGapSeconds <= 2
    && (policy.retimeExisting === undefined || typeof policy.retimeExisting === "boolean");
}

const graphemes = new Intl.Segmenter("ja", { granularity: "grapheme" });
const japaneseWords = new Intl.Segmenter("ja", { granularity: "word" });
const count = (text: string) => [...graphemes.segment(text)].length;

/** Prefer a balanced phrase break. English wraps between words, Japanese
 * prefers lexical boundaries and keeps closing punctuation on its line. */
export function readableLines(words: CaptionWord[], separator: string, maxChars: number, maxLines: number, language: "ja" | "en"): string[] | undefined {
  const text = words.map((word) => word.text).join(separator);
  const units = [...graphemes.segment(text)];
  const length = units.length;
  if (length <= maxChars) return [text];
  if (maxLines < 2 || length > maxChars * 2 + 1) return;
  const japanese = language === "ja";
  const boundaries = new Set<number>();
  if (japanese) {
    for (const item of japaneseWords.segment(text)) boundaries.add(item.index);
  } else {
    let index = 0;
    for (const word of words) {
      boundaries.add(index);
      index += word.text.length + separator.length;
    }
  }
  let best: string[] | undefined;
  let cost = Infinity;
  for (const [unit, { index }] of units.entries()) {
    if (index === 0 || (!japanese && !boundaries.has(index))) continue;
    const gap = separator === " " && text[index - 1] === " " ? 1 : 0;
    const first = text.slice(0, index - gap);
    const second = text.slice(index);
    if (/^[\s、。，．！？：；）】」』ぁぃぅぇぉっゃゅょァィゥェォッャュョー,.!?:;]/u.test(second)
      || /[（【「『(]$/u.test(first)) continue;
    const left = unit - gap, right = length - unit;
    if (!left || left > maxChars || right > maxChars) continue;
    const score = Math.abs(left - right) + (boundaries.has(index) ? 0 : maxChars)
      - (/[、，。！？,;:.!?]$/u.test(first) ? maxChars / 2 : 0);
    if (score < cost) { best = [first, second]; cost = score; }
  }
  return best;
}

/** Anchor cue onset to existing speech evidence. Extend into unused frames
 * only. Never truncate a spoken span to satisfy a dwell or gap target. */
export function reviewCaptionTiming(groups: CaptionGroup[], clip: Clip, frame: RationalTime, policy: CaptionReadabilityPolicy, separator: string) {
  const step = parseRational(frame, "CAPTION_FRAME_INVALID");
  const stepSeconds = Number(step.value) / Number(step.timescale);
  if (step.value <= 0n || !(stepSeconds > 0 && Number.isFinite(stepSeconds))) throw new Error("CAPTION_FRAME_INVALID: positive frame duration required");
  const index = (time: RationalTime) => {
    const value = parseRational(time, "CAPTION_FRAME_INVALID");
    const numerator = value.value * step.timescale, denominator = value.timescale * step.value;
    const frameIndex = Number(numerator / denominator);
    if (numerator % denominator !== 0n || !Number.isSafeInteger(frameIndex)) throw new Error("CAPTION_FRAME_INVALID: clip and cue times must be frame-aligned");
    return frameIndex;
  };
  const frames = (seconds: number) => Math.ceil(seconds / stepSeconds - 1e-9);
  const clipStart = index(clip.startTime), clipEnd = index(addRationalTimes(clip.startTime, clip.durationTime));
  const gap = frames(policy.minGapSeconds);
  for (const [i, group] of groups.entries()) {
    const originalRange = structuredClone(group.sequenceRange);
    const start = index(originalRange.startTime!), duration = index(originalRange.durationTime!);
    const next = groups[i + 1];
    const limit = next ? index(next.sequenceRange.startTime!) : clipEnd;
    if (start < clipStart || duration <= 0 || start + duration > limit || limit > clipEnd) throw new Error("CAPTION_FRAME_INVALID: cue is outside its occurrence or overlaps another cue");
    const characters = count(group.insertion?.text.replaceAll("\n", "") ?? group.words.map((word) => word.text).join(separator));
    const dwell = frames(policy.minDurationSeconds), reading = frames(characters / policy.maxCharactersPerSecond);
    const requiredFrames = Math.max(dwell, reading);
    const available = limit - start - (next ? gap : 0);
    const actual = group.insertion ? duration : Math.max(duration, Math.min(requiredFrames, available));
    const unmet: CaptionReadabilityReview["unmet"] = [];
    const reasons: string[] = [];
    if (group.insertion) reasons.push("Keep the exact reviewed insertion text, line breaks and duration.");
    if (group.words.slice(0, -1).some(({ text }) => /[.!?。！？]$/u.test(text))) reasons.push("Short phrases share a cue to avoid rapid changes.");
    if (!group.insertion && group.lines.length > 1) reasons.push(policy.language === "ja" ? "Japanese line break respecting punctuation." : "Wrapped between English words.");
    if (duration < dwell) reasons.push("Minimum dwell requires more display time.");
    if (duration < reading) reasons.push("Reading speed requires more display time.");
    if (actual < dwell) unmet.push("minDurationSeconds");
    if (actual < reading) unmet.push("maxCharactersPerSecond");
    if (next && limit - start - actual < gap) unmet.push("minGapSeconds");
    if (unmet.length && !group.insertion) reasons.push(next ? "Next cue limits display time or gap." : "Occurrence end limits display time.");
    if (actual > duration) {
      const durationTime = { value: String(BigInt(actual) * step.value), timescale: String(step.timescale) };
      const endTime = addRationalTimes(originalRange.startTime!, durationTime);
      group.sequenceRange = { ...originalRange, durationTime, end: Number(endTime.value) / Number(endTime.timescale) };
    }
    if (!reasons.length) reasons.push("Existing timing and line length meet the policy.");
    group.readability = { originalRange, characters, requiredFrames, charactersPerSecond: characters * Number(step.timescale) / (actual * Number(step.value)),
      ...(next ? { gapFrames: limit - start - actual } : {}), reasons, unmet };
  }
}
