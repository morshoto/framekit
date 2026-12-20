import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { pinAnalysisEvidence, sameAnalyzerDescriptor, searchVisualEvents, timelineIrDigest,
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
      inputs.push({ ref: { ...ref, kind: "visual" }, visual: {
        ...visual, sampling: visual.sampling, sourceTimebase: visual.sourceTimebase,
      } });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error) || !/^(MEDIA_|ANALYSIS_|local source|source bytes)/.test(error.message)) throw error;
      unavailable.push({ mediaId, reason: "invalid-or-stale-evidence" });
    }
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
  const currentProvider = await storage?.currentProvider("visual");
  if (inputs.length && (!provider || !currentProvider || !sameAnalyzerDescriptor(provider, currentProvider)))
    throw new Error("ANALYSIS_STALE_PROVIDER: refresh visual analysis");
  const final = (await projects.open(projectId)).timeline;
  if (!isDeepStrictEqual(final.revision, expectedRevision) || timelineIrDigest(final) !== before)
    throw new Error("STALE_CONTEXT: project changed during event search");
  signal.throwIfAborted();
  return { projectId, sequenceId, revision: expectedRevision, events, unavailable };
}
