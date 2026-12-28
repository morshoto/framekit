import type { SpeechSegment, SpeechWord } from "../domain/media.js";
import type { TimeRange } from "../domain/primitives.js";
import type { AnalysisRef } from "./analysis-evidence.js";

export interface SpeechEvidencePolicy {
  minimumUncoveredSeconds?: number;
  minimumCrossingSeconds?: number;
}

interface Conflict {
  reason: "untranscribed-speech" | "partial-transcript" | "word-outside-speech" | "word-crosses-gap";
  sourceRange: TimeRange;
  wordIndex?: number;
  vadIndex?: number;
}

export interface ReviewedSpeech {
  digest: string;
  originalArtifactDigest: string;
  previousReviewDigest?: string;
  reviewedPlanDigest: string;
  words: SpeechWord[] | null;
}

export interface SpeechEvidenceDecision {
  kind: "speech-evidence";
  reviewRequired: true;
  support: "unavailable";
  occurrenceId: string;
  analysisRef: AnalysisRef;
  sourceRange: TimeRange;
  words: SpeechWord[];
  vadSegments: SpeechSegment[];
  conflicts: Conflict[];
  unresolvedInterruptions: { wordIndex: number; sourceRange: TimeRange }[];
  correction?: ReviewedSpeech;
  providerConflicts?: Conflict[];
  reviewedVadSegments?: SpeechSegment[];
  rationale: string;
  actions: ("inspect-source" | "review-words" | "reanalyze")[];
}

/** Both lists have already passed binding, ordering and coverage validation.
 * A gap is disagreement only inside a word or inside observed speech. VAD
 * cannot establish the presence, absence, or meaning of a particular word. */
export function speechConflicts(words: SpeechWord[], segments: SpeechSegment[], policy: SpeechEvidencePolicy) {
  const uncovered = policy.minimumUncoveredSeconds ?? 0.35;
  const crossing = policy.minimumCrossingSeconds ?? 0.5;
  if (!Number.isFinite(uncovered) || uncovered < 0.05 || uncovered > 0.35
      || !Number.isFinite(crossing) || crossing < 0.05 || crossing > 0.5) {
    throw new Error("TAKE_REVIEW_INVALID: thresholds may only tighten the speech evidence defaults.");
  }
  const conflicts: Conflict[] = [];
  const speech = segments.flatMap((s,i) => s.kind === "speech" ? [{...s,vadIndex:i}] : []);
  let first = 0;
  for (const {start,end,vadIndex} of speech) {
    while (first < words.length && words[first]!.end <= start) first++;
    let cursor = start;
    for (let i = first; i < words.length && words[i]!.start < end; i++) {
      const word = words[i]!;
      if (word.start - cursor + 1e-9 >= uncovered) {
        conflicts.push({reason:"partial-transcript",sourceRange:{start:cursor,end:word.start},vadIndex});
      }
      cursor = word.end;
    }
    if (end - cursor + 1e-9 >= uncovered) {
      conflicts.push({reason:cursor === start ? "untranscribed-speech" : "partial-transcript",sourceRange:{start:cursor,end},vadIndex});
    }
  }
  first = 0;
  for (const [wordIndex,{start,end}] of words.entries()) {
    while (first < speech.length && speech[first]!.end <= start) first++;
    if (first === speech.length || speech[first]!.start >= end) {
      conflicts.push({reason:"word-outside-speech",sourceRange:{start,end},wordIndex});
      continue;
    }
    // Include the leading and trailing parts of a word that overlaps just
    // one region. A long quiet overhang can itself hide a missed restart.
    let cursor = start;
    let i = first;
    while (i < speech.length && speech[i]!.start < end) {
      const region = speech[i++]!;
      if (region.start - cursor + 1e-9 >= crossing) {
        conflicts.push({reason:"word-crosses-gap",sourceRange:{start:cursor,end:region.start},wordIndex,vadIndex:region.vadIndex});
      }
      cursor = region.end;
    }
    if (end - cursor + 1e-9 >= crossing) {
      conflicts.push({reason:"word-crosses-gap",sourceRange:{start:cursor,end},wordIndex,vadIndex:speech[i-1]!.vadIndex});
    }
  }
  return conflicts.sort((a,b)=>a.sourceRange.start-b.sourceRange.start);
}

/** A reviewed word may extend a detected edge by at most 350 ms. Never
 * shrink a region, create a new one, bridge regions or promote confidence.
 * Keep the provider intervals when other observations contradict an edge. */
export function reviewedSpeechBounds(words: SpeechWord[], segments: SpeechSegment[], protectedRanges: TimeRange[]) {
  const result = structuredClone(segments);
  let first = 0;
  for (const [index,segment] of segments.entries()) {
    if (segment.kind !== "speech") continue;
    while (first < words.length && words[first]!.end <= segment.start) first++;
    for (let i = first; i < words.length && words[i]!.start < segment.end; i++) {
      const {start,end} = words[i]!;
      if (segment.start - start > 0.35 + 1e-9 || end - segment.end > 0.35 + 1e-9
        || start < (segments[index-1]?.end ?? 0) || end > (segments[index+1]?.start ?? Infinity)
        || protectedRanges.some(range => range.start < end && start < range.end)) continue;
      const expanded = result[index]!;
      expanded.start = Math.min(expanded.start,start);
      expanded.end = Math.max(expanded.end,end);
    }
  }
  return result;
}
