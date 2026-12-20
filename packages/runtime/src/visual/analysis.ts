import { sameAnalyzerDescriptor, sameMediaSourceIdentity } from "../domain/media.js";
import type { AnalyzerDescriptor, MediaSourceIdentity, VisualAnalysis, VisualMotion } from "../domain/media.js";
import type { ContextRevision, TimeRange } from "../domain/primitives.js";
import { validateAudioAnalysisRange } from "../audio/analysis.js";

function fail(): never {
  throw new Error("ANALYSIS_INVALID: visual observations, sampling or provenance are inconsistent");
}
const unit = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 1024;
const motion = (value: VisualMotion) => unit(value.score) && (value.label === undefined || ["static", "low", "medium", "high"].includes(value.label));

/** Require a declared sampling policy and source-local support before reusing or pinning visual evidence. */
export function validateVisualAnalysis(visual: VisualAnalysis, source: MediaSourceIdentity, provider: AnalyzerDescriptor, revision: ContextRevision): void {
  const { sampling, requestedRange, sourceTimebase, usage } = visual;
  if (visual.coverageProvenance !== "provider" || !visual.provider || !sameAnalyzerDescriptor(visual.provider, provider)
    || !visual.sourceIdentity || !sameMediaSourceIdentity(visual.sourceIdentity, source)
    || !visual.revision || visual.revision.id !== revision.id || visual.revision.sequence !== revision.sequence || visual.revision.timestamp !== revision.timestamp
    || !sourceTimebase || !/^[1-9]\d{0,15}$/.test(sourceTimebase.value) || !/^[1-9]\d{0,15}$/.test(sourceTimebase.timescale)
    || !sampling || !requestedRange || !sampling.observedRange || !Number.isFinite(sampling.intervalSeconds) || sampling.intervalSeconds <= 0
    || !Number.isSafeInteger(sampling.maxFrames) || !Number.isSafeInteger(sampling.framesSampled) || sampling.framesSampled < 1
    || (sampling.semanticIntervalSeconds !== undefined && (!Number.isFinite(sampling.semanticIntervalSeconds) || sampling.semanticIntervalSeconds <= 0))
    || (sampling.semanticFramesSampled !== undefined && (!Number.isSafeInteger(sampling.semanticFramesSampled)
      || sampling.semanticFramesSampled < 0 || sampling.semanticFramesSampled > sampling.framesSampled))
    || sampling.framesSampled > sampling.maxFrames || typeof sampling.sceneChanges !== "boolean"
    || !Array.isArray(visual.keyframes) || visual.keyframes.length !== sampling.framesSampled
    || !Array.isArray(visual.scenes) || !Array.isArray(visual.subjects)
    || (visual.unavailable !== undefined && (!Array.isArray(visual.unavailable) || !visual.unavailable.every(text)))
    || (visual.quality !== undefined && !Array.isArray(visual.quality))
    || (visual.motion !== undefined && !motion(visual.motion))
    || (usage !== undefined && (!Number.isFinite(usage.wallSeconds) || usage.wallSeconds < 0 || !Number.isSafeInteger(usage.peakMemoryBytes) || usage.peakMemoryBytes < 0))) fail();
  const range = sampling.observedRange;
  validateAudioAnalysisRange(requestedRange, "visual request");
  validateAudioAnalysisRange(range, "visual observation");
  if (range.start < requestedRange.start || range.end > requestedRange.end || (source.duration !== undefined && requestedRange.end > source.duration)
    || sampling.truncated !== (range.start > requestedRange.start || range.end < requestedRange.end)) fail();
  const within = (item: TimeRange) => Number.isFinite(item.start) && Number.isFinite(item.end)
    && item.start >= range.start && item.end > item.start && item.end <= range.end;
  for (const [index, key] of visual.keyframes.entries()) {
    if (!Number.isFinite(key.time) || key.time < range.start || key.time >= range.end || !text(key.source)
      || (index > 0 && key.time <= visual.keyframes[index - 1]!.time) || (key.labels !== undefined && (!Array.isArray(key.labels) || !key.labels.every(text)))) fail();
  }
  for (const scene of visual.scenes) {
    if (!text(scene.id) || !within(scene) || !unit(scene.confidence) || (scene.label !== undefined && !text(scene.label))
      || (scene.framing !== undefined && !["wide", "medium", "close-up"].includes(scene.framing))
      || (scene.cut !== undefined && typeof scene.cut !== "boolean") || (scene.motion !== undefined && !motion(scene.motion))) fail();
  }
  for (const subject of visual.subjects) {
    const { box, start, end } = subject;
    if (!text(subject.id) || !text(subject.label) || start === undefined || end === undefined || !within({ start, end }) || !unit(subject.confidence)
      || (subject.maskDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(subject.maskDigest))
      || (box !== undefined && (!unit(box.x) || !unit(box.y) || !unit(box.width) || !unit(box.height) || box.width <= 0 || box.height <= 0
        || box.x + box.width > 1 || box.y + box.height > 1))) fail();
  }
  for (const item of visual.quality ?? []) {
    if (!within(item) || !unit(item.confidence) || !text(item.reason) || !["setup", "focus-hunting", "shake", "idle-tail", "blur"].includes(item.kind)) fail();
  }
}
