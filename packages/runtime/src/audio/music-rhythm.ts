import type { AnalyzerDescriptor, MediaSourceIdentity } from "../domain/media.js";
import type { RationalTime, TimeRange } from "../domain/primitives.js";
import type { Clip } from "../domain/project.js";
import { addRationalTimes, isWithinClip, parseRational, subtractRationalTimes } from "../timeline/rational-time.js";

export interface MusicTransient {
  time: RationalTime;
  confidence: number;
}

export interface MusicRhythm {
  sourceTimebase: RationalTime;
  coverage: TimeRange;
  beats: MusicTransient[];
  onsets: MusicTransient[];
  confidence: number;
  tempoBpm?: number;
  limitations: string[];
  sampling: string;
  resources: { decodedSamples: number; elapsedMs: number };
}

export interface RhythmAnalyzer {
  descriptor(signal?: AbortSignal): Promise<AnalyzerDescriptor>;
  analyze(source: MediaSourceIdentity, signal?: AbortSignal): Promise<MusicRhythm>;
}

export function validateRhythm(rhythm: MusicRhythm | undefined, coverage: TimeRange): asserts rhythm is MusicRhythm {
  const valid = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
  if (!rhythm || !valid(rhythm.confidence) || !rhythm.sampling || !Array.isArray(rhythm.limitations)
    || !Number.isSafeInteger(rhythm.resources?.decodedSamples) || rhythm.resources.decodedSamples <= 0
    || !Number.isFinite(rhythm.resources.elapsedMs) || rhythm.resources.elapsedMs < 0
    || !Array.isArray(rhythm.beats) || !Array.isArray(rhythm.onsets)
    || rhythm.coverage?.start !== coverage.start || rhythm.coverage?.end !== coverage.end
    || !Number.isFinite(coverage.end) || coverage.start !== 0 || coverage.end <= 0
    || (rhythm.tempoBpm !== undefined && (!(rhythm.tempoBpm > 0) || !Number.isFinite(rhythm.tempoBpm) || !rhythm.beats.length))) {
    throw new Error("ANALYSIS_INVALID: invalid music rhythm");
  }
  const clock = parseRational(rhythm.sourceTimebase, "ANALYSIS_INVALID");
  if (clock.value <= 0n) throw new Error("ANALYSIS_INVALID: invalid rhythm clock");
  for (const events of [rhythm.onsets, rhythm.beats]) {
    let last = -1;
    for (const event of events) {
      const time = parseRational(event.time, "ANALYSIS_INVALID");
      const seconds = Number(time.value) / Number(time.timescale);
      if (!valid(event.confidence) || !Number.isFinite(seconds) || seconds < 0 || seconds <= last || seconds >= coverage.end
        || (time.value * clock.timescale) % (clock.value * time.timescale) !== 0n) throw new Error("ANALYSIS_INVALID: invalid rhythm event");
      last = seconds;
    }
  }
}

/** A frame conversion is a separate observation. Never replace an onset with a rounded timestamp. */
export function mapMusicBeats(rhythm: MusicRhythm, frameDuration: RationalTime, occurrences?: Pick<Clip, "id" | "startTime" | "sourceStart" | "sourceStartTime" | "durationTime" | "enabled">[],
  gridOrigin: RationalTime = { value: "0", timescale: "1" }) {
  const frame = parseRational(frameDuration, "ANALYSIS_INVALID");
  if (frame.value <= 0n) throw new Error("ANALYSIS_INVALID: nonpositive frame duration");
  const zero = { value: "0", timescale: "1" };
  return (occurrences ?? [undefined]).flatMap(clip => rhythm.beats.flatMap(({ time, confidence }, beatIndex) => {
    const start = clip?.sourceStartTime ?? zero;
    if (clip?.sourceStart !== undefined && clip.sourceStart !== Number(start.value) / Number(start.timescale)) {
      throw new Error("ANALYSIS_INVALID: contradictory or missing rational source start");
    }
    if (clip && (clip.enabled === false || !isWithinClip(parseRational(time, "ANALYSIS_INVALID"), start, clip.durationTime))) return [];
    const timelineTime = addRationalTimes(clip?.startTime ?? zero, subtractRationalTimes(time, start));
    const exact = parseRational(subtractRationalTimes(timelineTime, gridOrigin), "ANALYSIS_INVALID");
    const numerator = exact.value * frame.timescale;
    const denominator = frame.value * exact.timescale;
    if (numerator < 0n) return [];
    const nearest = (2n * numerator + denominator) / (2n * denominator);
    if (nearest > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ANALYSIS_INVALID: frame index out of range");
    const frameTime = addRationalTimes(gridOrigin, { value: String(nearest * frame.value), timescale: String(frame.timescale) });
    return [{ beatIndex, confidence, sourceTime: time, ...(clip ? { occurrenceId: clip.id, timelineTime } : {}),
      frameIndex: Number(nearest), frameTime, error: subtractRationalTimes(frameTime, timelineTime),
      tolerance: { value: String(frame.value), timescale: String(2n * frame.timescale) } }];
  }));
}
