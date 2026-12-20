import { createHash } from "node:crypto";
import { verifyLocalMediaSource } from "../application/local-media.js";
import type { SemanticMediaIndexStore } from "../application/semantic-media-index-store.js";
import { sameAnalyzerDescriptor, type MediaSourceIdentity, type MediaUnderstanding } from "../domain/media.js";
import type { ContextRevision, TimeRange } from "../domain/primitives.js";
import { pinAnalysisEvidence, verifyAnalysisEvidence, type AnalysisArtifactStore, type AnalysisRef } from "../planning/analysis-evidence.js";
import { rankMusic, validateMusicFeatures, type MusicSemanticAnalyzer } from "./music-search.js";

export interface MusicTrackRequest { source: MediaSourceIdentity; range?: TimeRange }

function digest(record: MediaUnderstanding) {
  return "sha256:" + createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

/** Optional, local semantic-index namespace. Reuse is independent of query and of filenames. */
export class MusicLibrary {
  private writing = Promise.resolve();
  constructor(readonly index: SemanticMediaIndexStore, readonly artifacts: AnalysisArtifactStore, readonly analyzer: MusicSemanticAnalyzer) {}

  async search(query: string, tracks: MusicTrackRequest[], revision: ContextRevision, validate: () => Promise<void>, signal?: AbortSignal) {
    const provider = await this.analyzer.descriptor(signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (!provider) return { status: "UNAVAILABLE", reason: "MUSIC_PROVIDER_MISSING", candidates: [] } as const;
    const verify = async (source: MediaSourceIdentity) => {
      signal?.throwIfAborted();
      await verifyLocalMediaSource(source, signal);
    };
    const checkProvider = async () => {
      if (!sameAnalyzerDescriptor(provider, await this.analyzer.descriptor(signal))) throw new Error("ANALYSIS_STALE_PROVIDER");
    };
    const rejected: { mediaId: string; reason: string }[] = [];
    const candidates = [];
    for (const { source, range } of tracks) {
      const { mediaId, duration } = source;
      if (source.mediaKind !== "audio" || !duration) {
        rejected.push({ mediaId, reason: "REGISTERED_AUDIO_REQUIRED" });
        continue;
      }
      const requested = range ?? { start: 0, end: duration };
      if (!(requested.start >= 0 && requested.end > requested.start && requested.end <= duration)) {
        rejected.push({ mediaId, reason: "RANGE_OUT_OF_BOUNDS" });
        continue;
      }
      await verify(source);
      const context = { kind: "musicSemantics" as const, source, provider, revision };
      const cached = await this.index.load(source);
      let features = cached?.musicSemantics;
      let ref: AnalysisRef<"musicSemantics"> | undefined;
      if (cached && features && features.requestedRange?.start === requested.start && features.requestedRange.end === requested.end) {
        const candidate = { ...context, range: features.coverage, analysisRevision: cached.analysisRevision,
          schemaVersion: 1 as const, artifactDigest: digest(cached) };
        if ((await verifyAnalysisEvidence(this.artifacts, candidate, candidate, verify)).status === "verified") ref = candidate;
      }
      const cacheHit = !!ref;
      if (!ref) {
        try {
          features = await this.analyzer.analyze(source, requested, signal);
          validateMusicFeatures(features, features.coverage);
          if (features.requestedRange.start !== requested.start || features.requestedRange.end !== requested.end) {
            throw new Error("RANGE_MISMATCH");
          }
        } catch (error) {
          await verify(source);
          rejected.push({ mediaId, reason: error instanceof Error && error.message === "INSUFFICIENT_COVERAGE"
            ? "INSUFFICIENT_COVERAGE" : "MUSIC_INFERENCE_FAILED" });
          continue;
        }
        const record: MediaUnderstanding = {
          mediaId, source: source.source, sourceIdentity: source, musicSemantics: features, analysisRevision: revision,
          analysis: [{ capability: "musicSemantics", status: "analyzed", provenance: { analyzer: provider, source, ranges: [features.coverage] } }],
          semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
        };
        const publish = this.writing.then(async () => {
          await verify(source);
          await validate();
          await checkProvider();
          signal?.throwIfAborted();
          await this.index.save(record);
          const pinned = await pinAnalysisEvidence(this.index, this.artifacts, { ...context, range: record.musicSemantics!.coverage }, verify);
          if (pinned.artifactDigest !== digest(record)) throw new Error("ANALYSIS_STALE: index changed");
          return pinned;
        });
        this.writing = publish.then(() => {}, () => {});
        ref = await publish;
      }
      if (!features) throw new Error("ANALYSIS_INVALID: missing music features");
      candidates.push({ mediaId, analysisRef: ref, cacheHit, ...rankMusic(query, features),
        requestedRange: requested, coverage: features.coverage, sampling: features.sampling, resources: features.resources,
        partial: features.coverage.start !== requested.start || features.coverage.end !== requested.end });
    }
    await checkProvider();
    for (const candidate of candidates) await verify(candidate.analysisRef.source);
    await validate();
    signal?.throwIfAborted();
    candidates.sort((a, b) => b.score - a.score || a.mediaId.localeCompare(b.mediaId));
    return { status: !candidates.some(c => c.status === "CANDIDATE") ? "UNAVAILABLE"
      : rejected.length || candidates.some(c => c.partial) ? "PARTIAL" : "AVAILABLE", candidates, rejected,
      limitations: ["Mean matched class activation, direct weight 1 or related weight 0.6. Scores are not probabilities of suitability.",
        "Listen before placement. Speech may be missed; tempo, licensing and editorial fit are not inferred."] };
  }
}
