import { validVisualPng } from "./visual-png.js";
import { createHash } from "node:crypto";
import type { MediaSourceIdentity } from "./media.js";
import type { ContextRevision, RationalTime } from "./primitives.js";

/** Trusted host configuration. Never take the origin or sharing decision from an annotation. */
export interface VisualObservationTarget {
  projectId: string;
  revision: ContextRevision;
  source: MediaSourceIdentity;
  access?: { kind: "agent" | "local-review"; reviewerId: string };
}

export interface VisualFrameBounds { start: number; end: number }

export interface VisualMeasurement extends VisualFrameBounds {
  frameId: string;
  motion: number;
  contrast: number;
  cut: boolean;
  black: boolean;
  frozen: boolean;
}

/** Minimal structural port shared with local discovery. VisualFrameBounds are relative to first presentation. */
export interface VisualDiscovery {
  sourceDigest: string;
  provider: { backend: string; version: string; policy: string; maxFrames: number };
  metadata: { hasVideo: boolean; timebase: RationalTime; containerStartMicros: number; startPts: number; durationTicks: number };
  status: "complete" | "partial" | "unavailable";
  coverage: { frames: number; ranges: VisualFrameBounds[] };
  intervals: VisualMeasurement[];
  frames: (VisualFrameBounds & { id: string; mimeType: "image/png"; data: string })[];
}

export function visualFrameId(sourceDigest: string, frame: VisualFrameBounds, png: Uint8Array) {
  return "sha256:" + createHash("sha256").update(JSON.stringify([sourceDigest, frame.start, frame.end]))
    .update(png).digest("hex");
}

export type VisualObservationInput = VisualFrameBounds & {
  pageId: string;
  sourceDigest: string;
  frameId: string;
} & (
  | { kind: "interpretation"; label: string; confidence: number }
  | { kind: "unknown"; confidence: null }
);

export type VisualObservation = VisualObservationInput & {
  projectId: string;
  revision: ContextRevision;
  mediaId: string;
  origin: NonNullable<VisualObservationTarget["access"]>;
  provider: VisualDiscovery["provider"];
  timebase: RationalTime;
  containerStartMicros: number; startPts: number;
  measurement: VisualMeasurement;
};

const digest = /^sha256:[a-f0-9]{64}$/;
const safeText = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,'’()_-]{0,119}$/u;
const score = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
const ticks = (range: VisualFrameBounds, duration: number) => Number.isSafeInteger(range?.start)
  && Number.isSafeInteger(range.end) && range.start >= 0 && range.start < range.end && range.end <= duration;

export function parseVisualObservation(value: unknown): VisualObservationInput {
  const invalid = new Error("VISUAL_INVALID: expected a single frame interpretation or unknown");
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw invalid;
  const fields = ["pageId", "frameId", "sourceDigest", "start", "end", "kind", "confidence"];
  const input = value as VisualObservationInput;
  if (input.kind === "interpretation") fields.push("label");
  if (Reflect.ownKeys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))
    || typeof input.pageId !== "string" || !digest.test(input.pageId)
    || typeof input.frameId !== "string" || !digest.test(input.frameId)
    || typeof input.sourceDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.sourceDigest)
    || !ticks(input, Number.MAX_SAFE_INTEGER)) throw invalid;
  const { pageId, frameId, sourceDigest, start, end } = input;
  if (input.kind === "unknown" && input.confidence === null) {
    return { pageId, frameId, sourceDigest, start, end, kind: "unknown", confidence: null };
  }
  if (input.kind !== "interpretation" || !score(input.confidence) || typeof input.label !== "string"
    || !safeText.test(input.label) || input.label.trim() !== input.label) throw invalid;
  return { pageId, frameId, sourceDigest, start, end, kind: input.kind, label: input.label, confidence: input.confidence };
}

/** Discovery uses first-video-relative ticks. Editor source time starts at the container origin. */
export function visualSourceTime(clock: Pick<VisualObservation, "timebase" | "startPts" | "containerStartMicros">, ticks: number) {
  const scale = BigInt(clock.timebase.timescale);
  const unit = BigInt(clock.timebase.value);
  const offset = BigInt(clock.startPts) * unit * 1_000_000n - BigInt(clock.containerStartMicros) * scale;
  // ffprobe reports format.start_time to microseconds, even for fractional video clocks.
  if (offset * 2n < -scale) throw new Error("VISUAL_INVALID: video precedes source origin");
  const value = BigInt(ticks) * unit;
  return offset * 2n <= scale ? { value: String(value), timescale: String(scale) }
    : { value: String(value * 1_000_000n + offset), timescale: String(scale * 1_000_000n) };
}

export function validateVisualDiscovery(source: MediaSourceIdentity, discovery: VisualDiscovery) {
  const invalid = new Error("VISUAL_INVALID: inconsistent discovery evidence");
  const { provider, metadata, coverage, intervals, frames, sourceDigest, status } = discovery;
  if (status === "unavailable" || !metadata?.hasVideo) throw new Error("VISUAL_UNAVAILABLE: no video observations");
  const { timebase, durationTicks } = metadata;
  if (!/^[a-f0-9]{64}$/.test(sourceDigest) || sourceDigest !== source.sourceDigest?.replace(/^sha256:/, "")
    || !Number.isSafeInteger(metadata.containerStartMicros) || !Number.isSafeInteger(metadata.startPts) || !Number.isSafeInteger(durationTicks) || durationTicks <= 0
    || ![timebase?.value, timebase?.timescale].every(part => typeof part === "string" && /^[1-9]\d{0,15}$/.test(part))
    || ![provider?.backend, provider?.version, provider?.policy].every(part => typeof part === "string"
      && /^[\w.+-]{1,100}$/.test(part) && part !== "unknown")
    || !Number.isSafeInteger(provider.maxFrames) || provider.maxFrames < 2 || provider.maxFrames > 480
    || !Array.isArray(frames) || !frames.length || !Array.isArray(intervals) || frames.length !== intervals.length
    || !Number.isSafeInteger(coverage?.frames) || coverage.frames < frames.length || coverage.frames > provider.maxFrames
    || !Array.isArray(coverage.ranges) || !coverage.ranges.length || coverage.ranges.length > coverage.frames
    || !coverage.ranges.every((r, i) => ticks(r, durationTicks) && (!i || coverage.ranges[i - 1]!.end < r.start))) throw invalid;
  const complete = coverage.ranges.length === 1 && coverage.ranges[0]!.start === 0 && coverage.ranges[0]!.end === durationTicks;
  if (status !== (complete ? "complete" : "partial")) throw invalid;
  const sourceEnd = visualSourceTime(metadata, durationTicks);
  if (source.duration !== undefined && (!Number.isFinite(source.duration) || source.duration <= 0
    || Number(sourceEnd.value) / Number(sourceEnd.timescale) > source.duration)) throw invalid;
  if (frames.some(frame => !frame) || intervals.some(interval => !interval)) throw invalid;
  const byId = new Map(frames.map(frame => [frame.id, frame]));
  if (byId.size !== frames.length) throw invalid;
  const seen = new Set<string>();
  return intervals.map((interval, index) => {
    const frame = byId.get(interval.frameId);
    if (!frame || seen.has(frame.id) || !ticks(interval, durationTicks) || !ticks(frame, durationTicks)
      || (index && intervals[index - 1]!.end > interval.start)
      || frame.start < interval.start || frame.end > interval.end
      || !coverage.ranges.some(r => r.start <= interval.start && r.end >= interval.end)
      || !score(interval.motion) || !score(interval.contrast)
      || ![interval.black, interval.cut, interval.frozen].every(flag => typeof flag === "boolean")
      || frame.mimeType !== "image/png" || typeof frame.data !== "string" || frame.data.length > 196608) throw invalid;
    const bytes = Buffer.from(frame.data, "base64");
    if (bytes.toString("base64") !== frame.data || !validVisualPng(bytes)
      || visualFrameId(sourceDigest, frame, bytes) !== frame.id) throw invalid;
    seen.add(frame.id);
    const { start, end, frameId, motion, contrast, cut, black, frozen } = interval;
    return { frame, interval: { start, end, frameId, motion, contrast, cut, black, frozen } };
  });
}

export const observationActions = {
  selected: "Review the exact frame before preview. Inspect surrounding motion before extending it.",
  redundant: "Use a distinct frame or request another take.",
  excluded: "Check the requested action labels.",
  budget: "Review the shot limit or reprioritize the requested actions.",
  insufficient_context: "Review surrounding source motion before interpreting this frame.",
  contradiction: "Resolve the conflicting interpretation against the original review.",
  wrong_media: "Use the mediaId that issued this page.",
  seek_mismatch: "Repeat the original targetSeconds, not the resolved frame time.",
  stale: "Request fresh evidence for the original media and seek.",
  invalid: "Copy the exact issued frame identity and half-open ticks.",
} as const;
export type ObservationDecision = keyof typeof observationActions;
export type BatchObservation = VisualObservationInput & { mediaId?: string; targetSeconds?: number };
export interface BatchItem {
  id: string; frameId: string; targetSeconds?: number;
  validation: "accepted" | "duplicate" | "wrong_media" | "seek_mismatch" | "contradiction" | "invalid" | "stale";
}
export interface ObservationDiagnostics {
  batchId: string;
  mediaId: string;
  sourceDigest: string;
  decisions: (BatchItem & {
    decision: ObservationDecision;
    nextAction: typeof observationActions[ObservationDecision];
    relatedCandidateIds: string[];
  })[];
}
