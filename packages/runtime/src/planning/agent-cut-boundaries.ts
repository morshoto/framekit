import type { MappedSpeechSegment, MappedSpeechWord } from "../domain/media.js";
import type { RationalTime } from "../domain/primitives.js";
import { DEFAULT_FILLER_VOCABULARY } from "../speech/filler-detector.js";
import { addRationalTimes, parseRational } from "../timeline/rational-time.js";

type ExactRange = { startTime: RationalTime; durationTime: RationalTime };
type Parts = ReturnType<typeof parseRational>;
type Kind = "partial-word" | "complete-filler-candidate" | "semantic-removal-candidate" | "untranscribed-speech-uncertain" | "silence-candidate-uncertain";
interface BoundaryWord { text: string; startTime: RationalTime; durationTime: RationalTime }
interface BoundaryContext { insideWord: boolean; precedingWord?: BoundaryWord; followingWord?: BoundaryWord }

export interface AgentCutBoundaryAssessment {
  kind: Kind;
  start: BoundaryContext;
  end: BoundaryContext;
  verification: "unverified";
}

function compare(a: Parts, b: Parts): number {
  const difference = a.value * b.timescale - b.value * a.timescale;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function exact(range: { startTime?: RationalTime; durationTime?: RationalTime }): [Parts, Parts] {
  if (!range.startTime || !range.durationTime) throw new Error("AGENT_CUT_BOUNDARY_UNAVAILABLE: exact word timing is required");
  return [parseRational(range.startTime, "AGENT_CUT_BOUNDARY_UNAVAILABLE"), parseRational(addRationalTimes(range.startTime, range.durationTime), "AGENT_CUT_BOUNDARY_UNAVAILABLE")];
}

/** Compare both edges against provider word times without frame rounding. This does not verify acoustic truth. */
export function assessAgentCutBoundaries(range: ExactRange, words: MappedSpeechWord[], vad: MappedSpeechSegment[]): AgentCutBoundaryAssessment {
  const [start, end] = exact(range);
  const timed = words.map((item) => ({ item, bounds: exact(item.sequenceRange) }));
  const boundary = (point: Parts): BoundaryContext => {
    const insideWord = timed.some(({ bounds: [a, b] }) => compare(a, point) < 0 && compare(point, b) < 0);
    const preceding = timed.filter(({ bounds: [, b] }) => compare(b, point) <= 0).sort((a, b) => compare(b.bounds[1], a.bounds[1]))[0];
    const following = timed.filter(({ bounds: [a] }) => compare(a, point) >= 0).sort((a, b) => compare(a.bounds[0], b.bounds[0]))[0];
    const describe = (item: MappedSpeechWord): BoundaryWord => ({ text: item.word.text,
      startTime: structuredClone(item.sequenceRange.startTime!), durationTime: structuredClone(item.sequenceRange.durationTime!) });
    return { insideWord, ...(preceding ? { precedingWord: describe(preceding.item) } : {}), ...(following ? { followingWord: describe(following.item) } : {}) };
  };
  const left = boundary(start); const right = boundary(end);
  const contained = timed.filter(({ bounds: [a, b] }) => compare(a, end) < 0 && compare(b, start) > 0);
  const speech = vad.some((item) => {
    if (item.segment.kind !== "speech") return false;
    const [a, b] = exact(item.sequenceRange);
    return compare(a, end) < 0 && compare(b, start) > 0;
  });
  const fillers = new Set<string>(DEFAULT_FILLER_VOCABULARY);
  const isFiller = (item: MappedSpeechWord) => item.word.filler === true || fillers.has(item.word.text.trim().toLowerCase().replace(/[.,!?;:]+$/u, ""));
  const kind: Kind = left.insideWord || right.insideWord ? "partial-word" : contained.length
    ? contained.every(({ item }) => isFiller(item)) ? "complete-filler-candidate" : "semantic-removal-candidate"
    : speech ? "untranscribed-speech-uncertain" : "silence-candidate-uncertain";
  return { kind, start: left, end: right, verification: "unverified" };
}
