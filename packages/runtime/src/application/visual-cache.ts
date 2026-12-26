import { createHash } from "node:crypto";
import { sameAnalyzerDescriptor, sameMediaSourceIdentity } from "../domain/media.js";
import type { AnalyzerDescriptor, MediaUnderstanding, VisualAnalyzerIdentity } from "../domain/media.js";
import type { ContextRevision } from "../domain/primitives.js";
import type { RuntimeOptions } from "./runtime-options.js";

function identified(value?: Partial<VisualAnalyzerIdentity>): value is VisualAnalyzerIdentity {
  return !!value && [value.id, value.provider, value.version, value.model, value.configurationDigest, value.samplingPolicy]
    .every(field => typeof field === "string" && field.trim().length > 0)
    && Number.isSafeInteger(value.schemaVersion) && value.schemaVersion! > 0;
}

export function visualDigest(entry: MediaUnderstanding): string | undefined {
  const records = entry.analysis.filter(item => item.capability === "visual");
  const provenance = records[0]?.provenance;
  const { visual, sourceIdentity: source, analysisRevision } = entry;
  const duration = source.duration;
  if (records.length !== 1 || records[0]?.status !== "analyzed" || !provenance?.source
    || !identified(provenance.analyzer) || !sameMediaSourceIdentity(source, provenance.source)
    || !source.sourceDigest?.trim() || !duration || !Number.isFinite(duration) || duration <= 0
    || !Array.isArray(provenance.ranges) || provenance.ranges.length !== 1
    || provenance.ranges[0]?.start !== 0 || provenance.ranges[0]?.end !== duration
    || visual?.observedRange?.start !== 0 || visual.observedRange.end !== duration
    || !Array.isArray(visual.scenes) || !Array.isArray(visual.subjects) || !Array.isArray(visual.keyframes)
    || !(visual.scenes.length || visual.subjects.length || visual.keyframes.length || visual.motion)) return undefined;
  const { analyzer, ranges } = provenance;
  return createHash("sha256").update(JSON.stringify({ source, analysisRevision, analyzer, ranges, visual })).digest("hex");
}

export function matchesVisualProvider(saved: AnalyzerDescriptor | undefined, options: RuntimeOptions): boolean {
  const current = options.visualAnalyzer?.descriptor;
  return identified(saved) && identified(current) && sameAnalyzerDescriptor(saved, current)
    && saved.samplingPolicy === current.samplingPolicy && saved.schemaVersion === current.schemaVersion;
}

export function visualMiss(entry: MediaUnderstanding, options: RuntimeOptions, revision: ContextRevision) {
  const record = entry.analysis.find(item => item.capability === "visual");
  if (!entry.visual && record?.status !== "analyzed" && !options.visualAnalyzer) return undefined;
  if (!options.visualAnalyzer) return "provider-removed";
  if (!matchesVisualProvider(record?.provenance?.analyzer, options)) return "identity-mismatch";
  const saved = entry.analysisRevision;
  if (saved?.id !== revision.id || saved.sequence !== revision.sequence || saved.timestamp !== revision.timestamp
    || !record?.provenance?.visualDigest || record.provenance.visualDigest !== visualDigest(entry)) return "unverified-evidence";
  return undefined;
}
