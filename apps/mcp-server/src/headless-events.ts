import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { protectOnset, proposeActionRange, activityDigest, type ActivityAnalyzer, type ActivityEvidence, type TimeRange, type AnalysisRef, pinAnalysisEvidence, sameAnalyzerDescriptor, searchVisualEvents, timelineIrDigest,
  verifyLocalMediaSource, type ContextRevision, type EventEvidence } from "@framekit/runtime";
import type { HeadlessProjectWorkflow } from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";
import type { McpServerOptions } from "./server.js";

interface EventQuery {
  projectId: string;
  sequenceId: string;
  expectedRevision: ContextRevision;
  mediaIds: string[];
  queries: string[];
  k: number;
  selectRanges?: boolean;
  activity?: ActivityAnalyzer;
  completePhrases?: Set<string>;
  excludedContent?: readonly string[];
}

/** Query only indexed evidence. The agent chooses when to pay for inference. */
export async function queryHeadlessEvents(projects: HeadlessProjectWorkflow, storage: McpServerOptions["analysisEvidence"],
  request: EventQuery, signal: AbortSignal) {
  const { projectId, sequenceId, expectedRevision } = request;
  const { timeline } = await projects.open(projectId);
  if (timeline.project.id !== projectId || timeline.sequence.id !== sequenceId || !isDeepStrictEqual(timeline.revision, expectedRevision))
    throw new Error("STALE_CONTEXT: event search target changed");
  const before = timelineIrDigest(timeline);
  const sources = projectSnapshotFromTimelineIr(timeline).media;
  const provider = await storage?.currentProvider("visual");
  const inputs: EventEvidence[] = [];
  const protection = new Map<string, { spans: TimeRange[]; ref: AnalysisRef }>();
  const unavailable: { mediaId: string; reason: string }[] = [];
  for (const mediaId of [...new Set(request.mediaIds)].sort()) {
    signal.throwIfAborted();
    const resources = timeline.resources.filter(resource => resource.id === mediaId);
    const matches = sources.filter(source => source.mediaId === mediaId);
    const source = matches[0];
    if (resources.length !== 1 || resources[0]?.sourceKind !== "local-file" || matches.length !== 1
      || !source?.sourceDigest || source.mediaKind !== "video") {
      unavailable.push({ mediaId, reason: "unregistered-or-unsupported" });
      continue;
    }
    if (request.selectRanges && BigInt(resources[0].sourceRange?.start.value ?? "0") !== 0n) {
      unavailable.push({ mediaId, reason: "nonzero-resource-origin" });
      continue;
    }
    if (!storage || !provider) {
      unavailable.push({ mediaId, reason: "provider-unavailable" });
      continue;
    }
    const record = await storage.index.load(source);
    const visual = record?.visual;
    if (!visual?.sampling || !visual.sourceTimebase || !visual.provider || !sameAnalyzerDescriptor(provider, visual.provider)) {
      unavailable.push({ mediaId, reason: visual ? "stale-or-incomplete-analysis" : "analysis-required" });
      continue;
    }
    try {
      const ref = await pinAnalysisEvidence(storage.index, storage.artifacts, {
        kind: "visual", source, provider, revision: expectedRevision, range: visual.sampling.observedRange,
      }, identity => verifyLocalMediaSource(identity, signal));
      if (ref.artifactDigest !== "sha256:" + createHash("sha256").update(JSON.stringify(record)).digest("hex"))
        throw new Error("ANALYSIS_STALE: index changed");
      if (request.selectRanges && record?.speech) {
        const speech = record.speech;
        const configured = await storage.currentProvider("speech");
        if (!configured || !speech.provider || !sameAnalyzerDescriptor(configured, speech.provider)
          || !source.duration || !speech.observedRange || speech.observedRange.start > 0 || speech.observedRange.end < source.duration) {
          unavailable.push({ mediaId, reason: "speech-verification-required" });
          continue;
        }
        const speechRef = await pinAnalysisEvidence(storage.index, storage.artifacts, {
          kind: speech.capability === "transcription-plus-vad" ? "vad" : "speech", source, provider: configured,
          revision: expectedRevision, range: { start: 0, end: source.duration },
        }, identity => verifyLocalMediaSource(identity, signal));
        if (speechRef.artifactDigest !== ref.artifactDigest) throw new Error("ANALYSIS_STALE: speech index changed");
        protection.set(mediaId, { ref: speechRef, spans: [...speech.words, ...(speech.protectedSegments ?? []),
          ...(speech.vadSegments ?? []).filter(segment => segment.kind !== "silence")].map(({ start, end }) => ({ start, end })) });
      }
      inputs.push({ ref: { ...ref, kind: "visual" }, visual: {
        ...visual, sampling: visual.sampling, sourceTimebase: visual.sourceTimebase,
      } });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error) || !/^(MEDIA_|ANALYSIS_|local source|source bytes)/.test(error.message)) throw error;
      unavailable.push({ mediaId, reason: "invalid-or-stale-evidence" });
    }
  }
  let activity: ActivityEvidence | undefined;
  if (request.activity && inputs.length === 1) {
    const source = inputs[0]!.ref.source;
    activity = await request.activity.analyze(source, signal);
    if (!isDeepStrictEqual(activity.source, source) || activityDigest(activity) !== activity.digest
      || activity.coverage.start !== 0 || !source.duration || Math.abs(activity.coverage.end - source.duration) > 0.00000051)
      throw new Error("STALE_ACTIVITY: incomplete or mismatched source");
  }
  const events = searchVisualEvents(inputs, request.queries, request.k, signal);
  if (unavailable.length) for (const event of events) {
    event.coverage = "partial";
    if (!event.results.length) event.status = "insufficient-evidence";
  }
  for (const { ref } of inputs) {
    const current = await storage!.index.load(ref.source);
    if (!current || "sha256:" + createHash("sha256").update(JSON.stringify(current)).digest("hex") !== ref.artifactDigest)
      throw new Error("ANALYSIS_STALE: index changed during event search");
    await verifyLocalMediaSource(ref.source, signal);
  }
  if (protection.size) {
    const speech = await storage?.currentProvider("speech");
    if (!speech || [...protection.values()].some(entry => !sameAnalyzerDescriptor(speech, entry.ref.provider)))
      throw new Error("ANALYSIS_STALE_PROVIDER: refresh speech analysis");
  }
  const currentProvider = await storage?.currentProvider("visual");
  if (inputs.length && (!provider || !currentProvider || !sameAnalyzerDescriptor(provider, currentProvider)))
    throw new Error("ANALYSIS_STALE_PROVIDER: refresh visual analysis");
  const final = (await projects.open(projectId)).timeline;
  if (!isDeepStrictEqual(final.revision, expectedRevision) || timelineIrDigest(final) !== before)
    throw new Error("STALE_CONTEXT: project changed during event search");
  signal.throwIfAborted();
  const reviewed = events.map(event => ({ ...event, results: event.results.map(hit => {
    if (!request.selectRanges) return hit;
    const { visual, ref } = inputs.find(item => item.ref.source.mediaId === hit.mediaId)!;
    const voice = protection.get(hit.mediaId);
    const origin = timeline.sequence.frameGridOrigin;
    const complete = request.completePhrases?.has(event.query);
    const selection = (origin && BigInt(origin.value) !== 0n) || !ref.source.duration || visual.sampling.truncated
      || ref.range.start !== 0 || ref.range.end < ref.source.duration
      ? { status: "review", reviewRequired: true, reason: "Full source coverage and a zero-origin frame grid are required." }
      : proposeActionRange({ action: hit.observation, activity, ...(complete ? { onset: protectOnset(hit.start, visual.sampling.semanticIntervalSeconds ?? visual.sampling.intervalSeconds, visual.scenes) } : {}), scenes: visual.scenes, duration: ref.source.duration,
          frame: timeline.sequence.frameDuration, margin: Math.min(0.5, Math.max(0.125, visual.sampling.intervalSeconds)),
          quality: visual.quality ?? [], speech: voice?.spans });
    if ("range" in selection && selection.range) {
      const { start, end } = selection.range;
      const excluded = request.excludedContent?.map(term => term.trim().toLowerCase()).filter(Boolean);
      if (excluded?.length && [...visual.scenes, ...visual.subjects].some(item => (item.start ?? 0) < end && (item.end ?? Infinity) > start
        && excluded.some(term => item.label?.toLowerCase().includes(term)))) {
        return { ...hit, selection: { status: "review", reviewRequired: true, reason: "Excluded content overlaps the proposed range." } };
      }
    }
    return { ...hit, selection, ...(activity ? { activity } : {}), ...(voice ? { speechRef: voice.ref } : {}) };
  }) }));
  return { projectId, sequenceId, revision: expectedRevision, events: reviewed, unavailable };
}
