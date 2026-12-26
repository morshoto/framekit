import {
  analysisRequirements,
  analysisOutcomes,
  type AnalysisOutcome,
  type EmptyPlanDiagnostics,
  type MediaAnalysisCapability,
  type MediaIndexEntry,
  type RoughCutPlan,
  type MediaSourceIdentity,
} from "../domain/media.js";

export function explainEmptyPlan(
  sources: MediaSourceIdentity[],
  indexed: MediaIndexEntry[],
  matched: MediaIndexEntry[],
  planner: NonNullable<RoughCutPlan["candidateDiagnostics"]>,
  configured: Record<MediaAnalysisCapability, boolean>,
): EmptyPlanDiagnostics {
  function readinessFor(capability: MediaAnalysisCapability): AnalysisOutcome {
    const outcomes = new Set<AnalysisOutcome>();
    for (const entry of matched) {
      const record = entry.analysis.find(item => item.capability === capability);
      // Stored JSON may predate the contract or describe a previous setup.
      if (record?.status !== "analyzed" && (!configured[capability]
        || record?.outcome === "unconfigured" || record?.outcome === "implementation_unavailable")) {
        outcomes.add(defaultState(capability));
      } else if (record?.outcome && analysisOutcomes.includes(record.outcome)) outcomes.add(record.outcome);
      else if (record?.status === "analyzed") outcomes.add("analyzed");
      else if (record?.status === "available") outcomes.add("configured");
      else if (configured[capability] && record) outcomes.add("failed");
      else outcomes.add(defaultState(capability));
    }
    if (outcomes.size < 2) return [...outcomes][0] ?? defaultState(capability);
    if (outcomes.has("stale")) return "stale";
    if (outcomes.has("analyzed") || outcomes.has("successful_empty") || outcomes.has("partial")) return "partial";
    if (outcomes.has("configured")) return "configured";
    return "failed";
  }

  function defaultState(capability: MediaAnalysisCapability): AnalysisOutcome {
    if (configured[capability]) return "configured";
    return capability === "noise" ? "implementation_unavailable" : "unconfigured";
  }

  const readiness = {
    visual: readinessFor("visual"), metadata: readinessFor("metadata"), audio: readinessFor("audio"),
    speech: readinessFor("speech"), noise: readinessFor("noise"),
  };
  const hasEvidence = (entry: MediaIndexEntry) => entry.analysis.some(record => record.status === "analyzed"
    || record.outcome === "successful_empty" || record.outcome === "partial")
    || entry.semantic.usableRanges.length > 0;
  const counts = {
    input: planner.inputCount,
    indexed: indexed.filter(hasEvidence).length,
    filtered: indexed.filter(entry => hasEvidence(entry) && !matched.some(match =>
      match.sourceIdentity.mediaId === entry.sourceIdentity.mediaId)).length,
    candidates: planner.candidateCount,
  };
  function result(cause: EmptyPlanDiagnostics["cause"], missing: EmptyPlanDiagnostics["missingEvidence"][number],
    nextAction: EmptyPlanDiagnostics["nextAction"]): EmptyPlanDiagnostics {
    return { counts, cause, missingEvidence: [missing], nextAction, readiness, requirements: structuredClone(analysisRequirements) };
  }

  if (!sources.length) return result("wrong_context", "project_media", "check_project");
  if (sources.every(source => source.mediaKind === "audio")) return result("unsupported_media", "video", "import_video");
  if (planner.rejected.stale || Object.values(readiness).includes("stale")) return result("stale_evidence", "current_analysis", "analyze_source");
  // noMatch also counts unrelated sources. Only timed observations from a selected
  // video can turn a metadata match into a rejected visual query.
  const visualMiss = planner.rejected.noMatch && matched.some(entry => entry.sourceIdentity.mediaKind !== "audio"
    && (entry.visual?.scenes.length || entry.visual?.subjects.some(item => item.start !== undefined && item.end !== undefined)));
  if ((counts.filtered && !matched.length)
    || (!planner.rejected.noRange && (visualMiss || (planner.rejected.retrievalOnly && matched.some(hasEvidence))))) {
    return result("no_query_matches", "matching_entries", "change_query");
  }
  if (matched.length && matched.every(entry => entry.sourceIdentity.mediaKind === "audio")) {
    return result("unsupported_media", "video", "import_video");
  }
  const providers = [readiness.visual, readiness.metadata, readiness.speech];
  if (providers.includes("configured")) return result("no_ranges", "usable_ranges", "analyze_source");
  if (providers.some(state => ["analyzed", "successful_empty", "partial"].includes(state))) {
    return result("no_ranges", "usable_ranges", "review_footage");
  }
  return result("no_ranges", "usable_ranges", providers.some(state =>
    ["dependency_missing", "timeout", "invalid_output", "failed"].includes(state)) ? "repair_provider" : "configure_provider");
}
