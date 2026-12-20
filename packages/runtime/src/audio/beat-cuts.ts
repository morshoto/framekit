import type { RationalTime } from "../domain/primitives.js";
import type { TimelineIr, TimelineIrEditOperation } from "../timeline/editing-session.js";
import { addRationalTimes, parseRational, subtractRationalTimes } from "../timeline/rational-time.js";
import { mapMusicBeats, type MusicRhythm } from "./music-rhythm.js";

export interface BeatCutRequest {
  musicOccurrenceId: string;
  leftId: string;
  rightId: string;
  maxShiftFrames: number;
  protectedRanges: { startFrame: number; endFrame: number; kind: "speech" | "action" }[];
}

const zero = { value: "0", timescale: "1" };
const positive = (time: RationalTime) => BigInt(time.value) > 0n;
const skipped = (reason: string) => ({ status: "skipped" as const, reason });

/** Roll a hard cut between two adjacent video-only shots. A soundtrack
 * stays fixed, as do both outer boundaries and every other occurrence. */
export function planBeatCut(timeline: TimelineIr, rhythm: MusicRhythm, input: BeatCutRequest) {
  const seq = timeline.sequence;
  const left = seq.occurrences.find(o => o.id === input.leftId);
  const right = seq.occurrences.find(o => o.id === input.rightId);
  const music = seq.occurrences.find(o => o.id === input.musicOccurrenceId);
  if (!music || music.role !== "music" || music.enabled === false || music.track === 0 || !music.mediaId
    || !left || !right || left === right || left.track !== 0 || right.track !== 0
    || seq.occurrences.some(o => o.enabled === false || o.attachedTo || (o.track > 0 && o.role !== "music"))
    || seq.storyElements.length || seq.captions.length || seq.transitions?.length || seq.titles?.length
    || BigInt(seq.frameGridOrigin?.value ?? "0") !== 0n) return skipped("UNSUPPORTED_LAYOUT");
  const bed = timeline.resources.find(r => r.id === music.mediaId);
  if (!bed || BigInt(bed.sourceRange?.start.value ?? "0") !== 0n) return skipped("UNSUPPORTED_RESOURCE_ORIGIN");
  if (rhythm.confidence < 0.8 || !rhythm.beats.length) return skipped("UNRELIABLE_PULSE");
  if (!Number.isSafeInteger(input.maxShiftFrames) || input.maxShiftFrames < 1 || input.maxShiftFrames > 120
    || input.protectedRanges.some(r => !Number.isSafeInteger(r.startFrame) || !Number.isSafeInteger(r.endFrame)
      || r.startFrame < 0 || r.endFrame <= r.startFrame)) return skipped("INVALID_CONSTRAINTS");
  const videos = [left, right].map(clip => timeline.resources.find(r => r.id === clip.mediaId));
  if (videos.some(r => r?.sourceKind !== "local-file" || !r.sourceDigest || r.mediaKind !== "video"
    || r.metadata?.streams.length !== 1 || r.metadata.streams[0]!.kind !== "video"
    || BigInt(r.sourceRange?.start.value ?? "0") !== 0n)) return skipped("SPEECH_OR_SOURCE_UNVERIFIED");
  const unit = parseRational(seq.frameDuration, "ANALYSIS_INVALID");
  const asFrame = (time: RationalTime) => {
    const t = parseRational(time, "ANALYSIS_INVALID");
    const n = t.value * unit.timescale;
    const d = t.timescale * unit.value;
    if (d <= 0n || n < 0n || n % d || n / d > BigInt(Number.MAX_SAFE_INTEGER)) return -1;
    return Number(n / d);
  };
  const originalFrame = asFrame(right.startTime);
  const primary = seq.occurrences.filter(o => o.track === 0).sort((a, b) => asFrame(a.startTime) - asFrame(b.startTime));
  let cursor = 0;
  for (const clip of primary) {
    if (asFrame(clip.startTime) !== cursor || asFrame(clip.durationTime) < 1 || clip.role && clip.role !== "video") return skipped("NONCONTIGUOUS_PRIMARY");
    cursor += asFrame(clip.durationTime);
  }
  if (primary[primary.indexOf(left) + 1] !== right) return skipped("NOT_ADJACENT");
  const musicEnd = addRationalTimes(music.startTime, music.durationTime);
  const candidates = mapMusicBeats(rhythm, seq.frameDuration, [music]).map(beat => {
    const shift = beat.frameIndex - originalFrame;
    const delta = subtractRationalTimes(beat.frameTime, right.startTime);
    const duration = addRationalTimes(left.durationTime, delta);
    const nextDuration = subtractRationalTimes(right.durationTime, delta);
    const rightIn = addRationalTimes(right.sourceStartTime ?? zero, delta);
    const leftOut = addRationalTimes(left.sourceStartTime ?? zero, duration);
    const rightOut = addRationalTimes(rightIn, nextDuration);
    const protectedRange = input.protectedRanges.find(r => r.startFrame < Math.max(originalFrame, beat.frameIndex)
      && r.endFrame > Math.min(originalFrame, beat.frameIndex));
    const reason = !shift ? "ALREADY_ALIGNED" : Math.abs(shift) > input.maxShiftFrames ? "TOO_FAR"
      : beat.confidence < 0.8 ? "WEAK_BEAT"
      : positive(subtractRationalTimes(music.startTime, beat.frameTime)) || !positive(subtractRationalTimes(musicEnd, beat.frameTime)) ? "OUTSIDE_MUSIC"
      : protectedRange ? protectedRange.kind === "speech" ? "PROTECTED_SPEECH" : "PROTECTED_ACTION"
      : !positive(duration) || !positive(nextDuration) || BigInt(rightIn.value) < 0n
        || positive(subtractRationalTimes(leftOut, videos[0]!.metadata!.durationTime))
        || positive(subtractRationalTimes(rightOut, videos[1]!.metadata!.durationTime)) ? "INSUFFICIENT_HANDLES" : "ELIGIBLE";
    return { ...beat, shift, reason, duration, nextDuration, rightIn };
  }).sort((a, b) => Math.abs(a.shift) - Math.abs(b.shift) || b.confidence - a.confidence);
  const selected = candidates.find(c => c.reason === "ELIGIBLE");
  if (!selected || candidates[0]?.reason === "ALREADY_ALIGNED") return skipped(candidates[0]?.reason ?? "NO_VISIBLE_BEAT");
  const operations: TimelineIrEditOperation[] = [
    { type: "trim-occurrence", occurrenceId: left.id, durationTime: selected.duration },
    { type: "trim-occurrence", occurrenceId: right.id, sourceStartTime: selected.rightIn, durationTime: selected.nextDuration },
    { type: "move-occurrence", occurrenceId: right.id, startTime: selected.frameTime },
  ];
  return { status: "preview" as const, originalFrame, originalTime: right.startTime, selected, operations,
    alternatives: candidates.filter(c => c !== selected).slice(0, 5), reason: "Nearest verified pulse with sufficient handles and no protected range lost." };
}
