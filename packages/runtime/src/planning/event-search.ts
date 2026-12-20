import type { VisualAnalysis } from "../domain/media.js";
import type { RationalTime, TimeRange } from "../domain/primitives.js";
import type { AnalysisRef } from "./analysis-evidence.js";

/** Immutable observations already checked against the current project and local bytes. */
export interface EventEvidence {
  ref: Omit<AnalysisRef, "kind"> & { kind: "visual" };
  visual: VisualAnalysis & {
    sourceTimebase: RationalTime;
    sampling: { intervalSeconds: number; framesSampled: number; observedRange: TimeRange; truncated: boolean };
  };
}

const unsupported = /\b(no|not|without|never|unclear|unknown|absent|none)\b/i;
const stop = new Set("a an the of for from in on by with to into as is are and at show me find footage video shot clips".split(" "));
function terms(text: string) {
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter(word => !stop.has(word)).map(word => {
    if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3).replace(/([bdfgmnprt])\1$/, "$1");
    if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
    if (word.length > 3 && !word.endsWith("ss")) return word.replace(/s$/, "");
    return word;
  }));
}

/** Match an agent's event phrases to local model descriptions. Never inspect media names. */
export function searchVisualEvents(inputs: readonly EventEvidence[], queries: readonly string[], k: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (inputs.length > 32 || !queries.length || queries.length > 12 || !Number.isInteger(k) || k < 1 || k > 10)
    throw new Error("EVENT_QUERY_INVALID: expected up to 32 sources, 1–12 events and k=1–10");
  const work = inputs.reduce((sum, { visual }) => sum + visual.scenes.length * (1 + visual.subjects.length), 0);
  if (work * queries.length > 2_000_000)
    throw new Error("EVENT_QUERY_BUDGET: reduce source collection or event count");
  return queries.map(query => {
    const required = terms(query);
    if (!required.size || query.length > 160) throw new Error("EVENT_QUERY_INVALID: use a concise event phrase");
    let incomplete = !inputs.length;
    const candidates = [];
    for (const { ref, visual } of inputs) {
      signal?.throwIfAborted();
      const { sampling, sourceTimebase } = visual;
      const { sourceDigest, mediaId, duration } = ref.source;
      const coverage = sampling.observedRange;
      if (!sourceDigest || visual.scenes.length > 2048 || visual.subjects.length > 4096) {
        incomplete = true;
        continue;
      }
      const subjects = visual.subjects.filter(subject => subject.confidence >= 0.7 && !unsupported.test(subject.label) && subject.start !== undefined && subject.end !== undefined)
        .map(subject => ({ subject, words: terms(subject.label) }));
      let through = coverage.start;
      for (const scene of [...visual.scenes].sort((a, b) => a.start - b.start)) {
        const { start, end, label, confidence } = scene;
        if (start > through) incomplete = true;
        if (!label?.trim() || confidence === undefined || confidence < 0.5 || unsupported.test(label)) {
          incomplete = true;
          continue;
        }
        through = Math.max(through, end);
        const observed = terms(label);
        const missing = [...required].filter(term => !observed.has(term));
        if (missing.length === required.size) continue;
        // A single co-visible subject may supply object detail. Do not join separate moments.
        const support = missing.length ? subjects.find(({ subject, words }) => subject.start! < end && subject.end! > start
          && missing.every(term => words.has(term)))?.subject : undefined;
        if (missing.length && !support) continue;
        const specificity = (required.size - missing.length) / observed.size;
        const matchConfidence = Math.min(confidence, support?.confidence ?? 1);
        const score = 0.85 * matchConfidence + 0.15 * specificity;
        candidates.push({
          mediaId, sourceDigest, start: Math.max(start, support?.start ?? start), end: Math.min(end, support?.end ?? end),
          sourceTimebase, ref, sampling, score, confidence: matchConfidence,
          observation: scene, ...(support ? { subject: support } : {}), matchedTerms: [...required], uncertainty: [
            "Sampled model description. Verify action boundaries before trimming.",
            ...(sampling.truncated ? ["Incomplete sampling"] : []),
          ],
          explanation: support ? "Scene “" + label + "” overlaps the observed subject “" + support.label + "”. Review their relationship."
            : "All query terms occur in the same scene description: " + label,
        });
      }
      if (sampling.truncated || coverage.start > 0 || through < coverage.end || duration === undefined || coverage.end < duration) incomplete = true;
    }
    candidates.sort((a, b) => b.score - a.score || a.sourceDigest.localeCompare(b.sourceDigest)
      || a.start - b.start || a.end - b.end || a.mediaId.localeCompare(b.mediaId));
    const seen = new Set<string>();
    const results = candidates.filter(item => {
      const key = JSON.stringify([item.sourceDigest.replace(/^sha256:/, ""), item.start, item.end]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, k);
    return { query, status: results.length ? "matched" : incomplete ? "insufficient-evidence" : "no-match",
      coverage: incomplete ? "partial" : "sampled", results };
  });
}
