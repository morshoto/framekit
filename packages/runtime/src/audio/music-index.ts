import { createHash } from "node:crypto";
import { verifyLocalMediaSource } from "../application/local-media.js";
import type { SemanticMediaIndexStore } from "../application/semantic-media-index-store.js";
import { sameAnalyzerDescriptor, type MediaSourceIdentity, type MediaUnderstanding } from "../domain/media.js";
import type { ProjectSnapshot } from "../domain/project.js";
import { pinAnalysisEvidence, verifyAnalysisEvidence, type AnalysisArtifactStore, type AnalysisRef } from "../planning/analysis-evidence.js";
import { mapMusicBeats, validateRhythm, type RhythmAnalyzer } from "./music-rhythm.js";

function digest(record: MediaUnderstanding) {
  return "sha256:" + createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

/** Separate semantic index namespace. A cache hit must match previously pinned bytes. */
export class MusicRhythmIndex {
  private writing = Promise.resolve();
  constructor(readonly index: SemanticMediaIndexStore, readonly artifacts: AnalysisArtifactStore, readonly analyzer: RhythmAnalyzer) {}

  async readPinned(source: MediaSourceIdentity, revision: ProjectSnapshot["revision"], artifactDigest: string) {
    const record = await this.index.load(source);
    if (!record?.rhythm || digest(record) !== artifactDigest) throw new Error("ANALYSIS_STALE: rhythm index changed");
    const context = { kind: "rhythm" as const, source, provider: await this.analyzer.descriptor(), revision, range: record.rhythm.coverage };
    const ref: AnalysisRef<"rhythm"> = { ...context, analysisRevision: record.analysisRevision, schemaVersion: 1, artifactDigest };
    const verified = await verifyAnalysisEvidence(this.artifacts, ref, context, verifyLocalMediaSource);
    if (verified.status !== "verified") throw new Error("ANALYSIS_STALE: " + verified.reason);
    return { ref, rhythm: record.rhythm };
  }

  async analyze(project: ProjectSnapshot, source: MediaSourceIdentity, validate: () => Promise<void>, signal?: AbortSignal) {
    const check = async () => {
      signal?.throwIfAborted();
      await verifyLocalMediaSource(source, signal);
      await validate();
      signal?.throwIfAborted();
    };
    if (source.mediaKind !== "audio" || !source.duration) return { status: "UNAVAILABLE", reason: "REGISTERED_AUDIO_REQUIRED" } as const;
    const provider = await this.analyzer.descriptor(signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (!provider) return { status: "UNAVAILABLE", reason: "RHYTHM_PROVIDER_MISSING" } as const;
    await check();
    const cached = await this.index.load(source);
    const context = { kind: "rhythm" as const, source, provider, revision: project.revision };
    let ref: AnalysisRef<"rhythm"> | undefined;
    let rhythm = cached?.rhythm;
    if (cached && rhythm) {
      const candidate = { ...context, range: rhythm.coverage, analysisRevision: cached.analysisRevision,
        schemaVersion: 1 as const, artifactDigest: digest(cached) };
      if ((await verifyAnalysisEvidence(this.artifacts, candidate, candidate, check)).status === "verified") ref = candidate;
    }
    const cacheHit = !!ref;
    if (!ref) {
      try {
        rhythm = await this.analyzer.analyze(source, signal);
      } catch (error) {
        await check();
        return { status: "FAILED", reason: (error as { killed?: boolean })?.killed ? "DECODE_TIMEOUT" : "RHYTHM_DECODE_FAILED" } as const;
      }
      validateRhythm(rhythm, rhythm.coverage);
      if (rhythm.coverage.end > source.duration) throw new Error("ANALYSIS_INVALID: coverage exceeds registered duration");
      const record: MediaUnderstanding = {
        mediaId: source.mediaId, source: source.source, sourceIdentity: source, rhythm, analysisRevision: project.revision,
        analysis: [{ capability: "rhythm", status: "analyzed", provenance: { analyzer: provider, source, ranges: [rhythm.coverage] } }],
        semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
      };
      const publish = this.writing.then(async () => {
        await check();
        if (!sameAnalyzerDescriptor(provider, await this.analyzer.descriptor(signal))) throw new Error("ANALYSIS_STALE_PROVIDER");
        await this.index.save(record);
        const pinned = await pinAnalysisEvidence(this.index, this.artifacts, { ...context, range: record.rhythm!.coverage }, check);
        if (pinned.artifactDigest !== digest(record)) throw new Error("ANALYSIS_STALE: index changed");
        return pinned;
      });
      this.writing = publish.then(() => {}, () => {});
      ref = await publish;
    }
    await check();
    if (!rhythm || !sameAnalyzerDescriptor(provider, await this.analyzer.descriptor(signal))) throw new Error("ANALYSIS_STALE_PROVIDER");
    const frameDuration = project.timeline.frameDuration;
    const occurrences = project.timeline.clips.filter(clip => clip.mediaId === source.mediaId);
    return { status: !rhythm.beats.length ? "UNAVAILABLE" : rhythm.coverage.end < source.duration ? "PARTIAL" : "AVAILABLE",
      ...(!rhythm.beats.length ? { reason: "NO_STABLE_PULSE" } : {}),
      projectId: project.projectId, sequenceId: project.timeline.id, analysisRef: ref, cacheHit, rhythm,
      requestedRange: { start: 0, end: source.duration },
      mapping: frameDuration ? { frameDuration, sourceFrames: mapMusicBeats(rhythm, frameDuration),
        occurrenceFrames: mapMusicBeats(rhythm, frameDuration, occurrences, project.timeline.frameGridOrigin) } : { reason: "FRAME_CLOCK_UNAVAILABLE" } };
  }
}
