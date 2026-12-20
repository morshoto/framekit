import type { AnalyzerDescriptor, MediaSourceIdentity } from "../domain/media.js";
import type { RationalTime, TimeRange } from "../domain/primitives.js";

export interface MusicFeatures {
  classes: string[];
  /** Mean classifier activations, in the provider's versioned class order. */
  embedding: number[];
  speechPeak: number;
}

export interface MusicSemantics extends MusicFeatures {
  sourceTimebase: RationalTime;
  requestedRange: TimeRange;
  coverage: TimeRange;
  sampling: string;
  resources: { windows: number; elapsedMs: number };
}

export interface MusicSemanticAnalyzer {
  descriptor(signal?: AbortSignal): Promise<AnalyzerDescriptor>;
  analyze(source: MediaSourceIdentity, requested: TimeRange, signal?: AbortSignal): Promise<MusicSemantics>;
}

export function validateMusicFeatures(features: MusicSemantics | undefined, range: TimeRange): asserts features is MusicSemantics {
  const valid = (x: number) => Number.isFinite(x) && x >= 0 && x <= 1;
  if (!features || !Array.isArray(features.embedding) || !Array.isArray(features.classes)
    || !features.classes.includes("Music") || !features.classes.includes("Speech") || features.classes.length > 2048
    || features.classes.some(x => typeof x !== "string" || !x.trim() || x.length > 150)
    || new Set(features.classes).size !== features.classes.length || features.classes.length !== features.embedding.length
    || !features.embedding.every(valid) || !valid(features.speechPeak)
    || !Number.isSafeInteger(features.resources?.windows) || features.resources.windows <= 0
    || !Number.isFinite(features.resources.elapsedMs) || features.resources.elapsedMs < 0
    || !features.sampling || features.coverage?.start !== range.start || features.coverage?.end !== range.end
    || !(features.requestedRange?.start <= range.start && features.requestedRange.end >= range.end)
    || !/^[1-9]\d*$/.test(features.sourceTimebase?.value) || !/^[1-9]\d*$/.test(features.sourceTimebase?.timescale)) {
    throw new Error("ANALYSIS_INVALID: invalid music embedding, classes or coverage");
  }
}

const related = new Map<string, string[]>([
  ["orchestral", ["orchestra", "bowed string instrument", "string section", "brass instrument", "classical music"]],
  ["cinematic", ["soundtrack music", "orchestra", "string section", "bowed string instrument"]],
  ["relaxing", ["ambient music", "tender music", "lullaby", "new-age music"]],
  ["quiet", ["ambient music", "tender music", "lullaby"]],
  ["calm", ["ambient music", "tender music", "lullaby"]],
  ["warm", ["tender music", "soul music"]],
  ["energetic", ["exciting music", "dance music", "electronic dance music"]],
  ["electronic", ["synthesizer", "electronica", "techno", "dubstep", "house music", "drum and bass"]],
  ["strings", ["bowed string instrument", "string section", "violin, fiddle"]],
]);

/** Sparse label-space text projection. Scores expose class evidence; unsupported adjectives remain visible. */
export function rankMusic(query: string, features: MusicFeatures) {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter(term => !["music", "a", "an", "with", "for", "the", "and", "track"].includes(term));
  const contributions: { term: string; label: string; activation: number; weight: number }[] = [];
  const unmatched: string[] = [];
  for (const term of terms) {
    const matches = features.classes.flatMap((label, index) => {
      const normalized = label.toLowerCase();
      const weight = normalized.split(/[^\p{L}\p{N}]+/u).includes(term) ? 1 : related.get(term)?.includes(normalized) ? 0.6 : 0;
      return weight ? [{ term, label, activation: features.embedding[index]!, weight }] : [];
    });
    const best = matches.sort((a, b) => b.activation * b.weight - a.activation * a.weight)[0];
    if (best) contributions.push(best);
    else unmatched.push(term);
  }
  const music = features.embedding[features.classes.indexOf("Music")] ?? 0;
  const score = contributions.reduce((sum, item) => sum + item.activation * item.weight, 0) / Math.max(1, contributions.length);
  const status = !contributions.length ? "UNSUPPORTED_QUERY" : features.speechPeak >= 0.4 ? "POSSIBLE_DIALOGUE"
    : unmatched.length > 0 || score < 0.025 || music < 0.25 ? "LOW_CONFIDENCE" : "CANDIDATE";
  return { score, status, music, speechPeak: features.speechPeak, contributions, unmatched };
}
