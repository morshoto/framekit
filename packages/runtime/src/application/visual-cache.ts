import { createHash } from "node:crypto";
import { sameAnalyzerDescriptor, sameMediaSourceIdentity } from "../domain/media.js";
import type { AnalyzerDescriptor, MediaUnderstanding, VisualAnalysis, VisualAnalyzerIdentity } from "../domain/media.js";
import type { ContextRevision } from "../domain/primitives.js";
import type { RuntimeOptions } from "./runtime-options.js";

export function identifiedVisualProvider(value?: Partial<VisualAnalyzerIdentity>): value is VisualAnalyzerIdentity {
  return !!value && [value.id, value.provider, value.version, value.model, value.configurationDigest, value.samplingPolicy]
    .every(field => typeof field === "string" && field.trim().length > 0)
    && Number.isSafeInteger(value.schemaVersion) && value.schemaVersion! > 0;
}

export function validObservations(visual: VisualAnalysis, duration?: number): boolean {
  return validVisualPayload(visual, duration)
    && Boolean(visual.scenes.length || visual.subjects.length || visual.keyframes.length || visual.motion);
}

// A successful empty response is diagnostic information, never reusable visual evidence.
export function validVisualPayload(visual: VisualAnalysis, duration?: number): boolean {
  if (!visual) return false;
  const lower = visual.observedRange?.start ?? 0;
  const upper = visual.observedRange?.end ?? duration ?? Infinity;
  if (visual.observedRange !== undefined && (!Number.isFinite(visual.observedRange?.start)
    || !Number.isFinite(visual.observedRange?.end) || lower < 0 || lower >= upper
    || (duration !== undefined && upper > duration))) return false;
  const interval = (start: number, end: number) =>
    Number.isFinite(start) && Number.isFinite(end) && start >= lower && start < end && end <= upper;
  const confidence = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;
  return Array.isArray(visual.scenes) && Array.isArray(visual.subjects) && Array.isArray(visual.keyframes)
    && visual.scenes.every(scene => scene && typeof scene.id === "string" && interval(scene.start, scene.end)
      && (scene.label === undefined || typeof scene.label === "string")
      && (scene.confidence === undefined || confidence(scene.confidence)))
    && visual.subjects.every(subject => subject && typeof subject.id === "string" && typeof subject.label === "string" && subject.label.trim()
      && confidence(subject.confidence) && (subject.start === undefined && subject.end === undefined
        || interval(subject.start ?? lower, subject.end ?? upper)))
    && visual.keyframes.every(frame => frame && typeof frame.source === "string"
      && Number.isFinite(frame.time) && frame.time >= lower && frame.time <= upper
      && (frame.labels === undefined || (Array.isArray(frame.labels) && frame.labels.every(label => typeof label === "string"))))
    && (visual.motion === undefined || (Number.isFinite(visual.motion?.score)
      && (visual.motion.label === undefined || ["static", "low", "medium", "high"].includes(visual.motion.label))));
}

export function visualDigest(entry: MediaUnderstanding): string | undefined {
  const records = entry.analysis.filter(item => item.capability === "visual");
  const provenance = records[0]?.provenance;
  const { visual, sourceIdentity: source, analysisRevision } = entry;
  const duration = source.duration;
  if (records.length !== 1 || records[0]?.status !== "analyzed" || !provenance?.source
    || !identifiedVisualProvider(provenance.analyzer) || !sameMediaSourceIdentity(source, provenance.source)
    || !source.sourceDigest?.trim() || !duration || !Number.isFinite(duration) || duration <= 0
    || !Array.isArray(provenance.ranges) || provenance.ranges.length !== 1
    || provenance.ranges[0]?.start !== 0 || provenance.ranges[0]?.end !== duration
    || visual?.observedRange?.start !== 0 || visual.observedRange.end !== duration
    || !validObservations(visual, duration)) return undefined;
  const { analyzer, ranges } = provenance;
  return createHash("sha256").update(JSON.stringify({ source, analysisRevision, analyzer, ranges, visual })).digest("hex");
}

export function matchesVisualProvider(saved: AnalyzerDescriptor | undefined, options: RuntimeOptions): boolean {
  const current = options.visualAnalyzer?.descriptor;
  return identifiedVisualProvider(saved) && identifiedVisualProvider(current) && sameAnalyzerDescriptor(saved, current)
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
