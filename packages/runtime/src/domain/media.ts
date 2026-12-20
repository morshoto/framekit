import type { ContextRevision, RationalTime, TimeRange } from "./primitives.js";

import type { ProjectSnapshot, Clip } from "./project.js";

import type { ProjectSequence } from "./context.js";

export interface SpeechWord {
  text: string;
  start: number;
  end: number;
  confidence: number;
  filler?: boolean;
}

export type SpeechSegmentKind = "speech" | "silence" | "breath" | "laughter" | "noise";

export interface SpeechSegment {
  start: number;
  end: number;
  kind: SpeechSegmentKind;
  confidence?: number;
}

export const SPEECH_ANALYSIS_SCHEMA_VERSION = 1 as const;

export type SpeechAnalysisCapability = "transcription-only" | "transcription-plus-vad";

export interface SpeechAnalyzerCapabilities {
  transcription: boolean;
  vad: boolean;
}

export type MediaAnalysisCapability = "metadata" | "speech" | "audio" | "noise" | "visual" | "rhythm" | "musicSemantics";

export interface SemanticTag {
  value: string;
  confidence: number;
}

export interface MetadataAnalysis {
  subjects?: SemanticTag[];
  scenes?: SemanticTag[];
  environments?: SemanticTag[];
  timeOfDay?: SemanticTag[];
  moods?: SemanticTag[];
  usableRanges?: TimeRange[];
  confidence?: number;
}

export interface AnalyzerDescriptor {
  id: string;
  provider: string;
  version?: string;
  model?: string;
  /** Identity of effective provider settings, including externally pinned model data. */
  configurationDigest?: string;
}

/** Compare every declared component of an analyzer's reproducible identity. */
export function sameAnalyzerDescriptor(left: AnalyzerDescriptor, right: AnalyzerDescriptor): boolean {
  return left.id === right.id && left.provider === right.provider && left.version === right.version
    && left.model === right.model && left.configurationDigest === right.configurationDigest;
}

export interface MediaSourceIdentity {
  mediaId: string;
  source: string;
  sourceDigest?: string;
  mediaKind?: "video" | "audio";
  duration?: number;
}

export interface MediaDiscoveryProvenance {
  backend: string;
  guarantee: "observed" | "native-verified";
  source: "filesystem" | "final-cut";
  native?: {
    backend: string;
    guarantee: "none" | "native-verified";
    unavailableReason?: string;
  };
}

export interface MediaSourceMetadata {
  fileName: string;
  extension: string;
  sizeBytes: number;
  mimeType?: string;
  modifiedAt?: string;
}

export function sameMediaSourceIdentity(left: MediaSourceIdentity, right: MediaSourceIdentity): boolean {
  return left.mediaId === right.mediaId
    && left.source === right.source
    && left.sourceDigest === right.sourceDigest
    && left.mediaKind === right.mediaKind
    && left.duration === right.duration;
}

export interface AnalysisProvenance {
  analyzer: AnalyzerDescriptor;
  source: MediaSourceIdentity;
  ranges: TimeRange[];
}

export interface MediaAnalysisStatus {
  capability: MediaAnalysisCapability;
  status: "analyzed" | "available" | "unavailable";
  provenance?: AnalysisProvenance;
  reason?: string;
}

export interface MediaSemanticDescription {
  subjects: SemanticTag[];
  scenes: SemanticTag[];
  environments: SemanticTag[];
  timeOfDay: SemanticTag[];
  moods: SemanticTag[];
  motion?: VisualMotion;
  usableRanges: TimeRange[];
  transcript?: string;
  audio?: {
    present: boolean;
    integratedLufs?: number;
    truePeakDb?: number;
    silenceMs?: number;
  };
}

export interface MediaIndexEntry {
  sourceIdentity: MediaSourceIdentity;
  semantic: MediaSemanticDescription;
  analysis: MediaAnalysisStatus[];
  speech?: SpeechAnalysis;
  audio?: AudioAnalysis;
  analysisRevision?: string;
}

export interface MediaIndexQuery {
  query?: string;
  subject?: string;
  scene?: string;
  environment?: string;
  timeOfDay?: string;
  mood?: string;
  motion?: VisualMotion["label"];
  range?: TimeRange;
  capabilities?: MediaAnalysisCapability[];
}

export interface RoughCutPlanRequest extends MediaIndexQuery {
  maxShots?: number;
}

export interface RoughCutShot {
  order: number;
  sourceIdentity: MediaSourceIdentity;
  range: TimeRange;
  confidence: number;
  matchedProperties: string[];
  rationale: string;
  evidence?: RoughCutSpeechEvidence;
}

export interface RoughCutSpeechEvidence {
  kind: "speech";
  transcript: string;
  wordCount: number;
  averageWordConfidence: number;
  vad?: {
    kind: SpeechSegmentKind;
    confidence?: number;
  };
  audio?: {
    integratedLufs?: number;
    truePeakDb?: number;
    silenceMs?: number;
  };
}

export interface RoughCutPlan {
  planner: {
    id: string;
    version: number;
  };
  revision: ContextRevision;
  query: RoughCutPlanRequest;
  shots: RoughCutShot[];
  warnings: string[];
}

export interface MappedSpeechWord {
  word: SpeechWord;
  sourceRange: TimeRange;
  sequenceRange: TimeRange;
  frameAlignedRange: TimeRange;
}

export interface MappedSpeechSegment {
  segment: SpeechSegment;
  sourceRange: TimeRange;
  sequenceRange: TimeRange;
  frameAlignedRange: TimeRange;
}

export type MappedVadCoverage =
  | { sourceRange: TimeRange; sequenceRange: TimeRange; status: "available"; segments: MappedSpeechSegment[] }
  | { sourceRange: TimeRange; sequenceRange: TimeRange; status: "unavailable"; reason: string };

export interface SpeechOccurrenceMapping {
  occurrenceId: string;
  mediaId: string;
  revision: ContextRevision;
  sourceRange: TimeRange;
  sequenceRange: TimeRange;
  sourceTimebase: RationalTime;
  sequenceFrameDuration: RationalTime;
  capability: RevisionBoundSpeechAnalysis["capability"];
  words: MappedSpeechWord[];
  vadSegments?: MappedSpeechSegment[];
  vadCoverage?: MappedVadCoverage[];
  silenceSegments?: MappedSpeechSegment[];
  protectedSegments?: MappedSpeechSegment[];
}

export interface TimelineSemanticContextQuery {
  includeSpeechMappings?: boolean;
  query?: string;
  occurrenceIds?: string[];
}

export interface TimelineSemanticObservation {
  capability: "speech" | "visual" | "metadata";
  range: TimeRange;
  text?: string;
  label?: string;
  confidence?: number;
  analyzer?: AnalyzerDescriptor;
}

export interface TimelineSemanticOccurrenceContext {
  speechMapping?: SpeechOccurrenceMapping;
  occurrenceId: string;
  status: "available" | "unavailable";
  mediaId?: string;
  sourceIdentity?: MediaSourceIdentity;
  sourceRange?: TimeRange;
  reason?: string;
  observations: TimelineSemanticObservation[];
  analysis: MediaAnalysisStatus[];
  analysisRevision?: string;
}

export interface TimelineSemanticContext {
  projectId: string;
  timelineId: string;
  revision: ContextRevision;
  query: TimelineSemanticContextQuery;
  occurrences: TimelineSemanticOccurrenceContext[];
}

/** VAD observations retained for one source range, including unavailable spans. */
export type VadCoverageSpan =
  | { start: number; end: number; status: "available"; segments: SpeechSegment[] }
  | { start: number; end: number; status: "unavailable"; reason: string };

export interface SpeechAnalysis {
  /** Whether observed coverage was declared by the analyzer or inferred by the runtime. */
  coverageProvenance?: "provider" | "inferred";
  /** Provenance fields are optional for backwards-compatible provider ports. */
  schemaVersion?: typeof SPEECH_ANALYSIS_SCHEMA_VERSION;
  mediaId?: string;
  sourceIdentity?: MediaSourceIdentity;
  requestedRange?: TimeRange;
  observedRange?: TimeRange;
  revision?: ContextRevision;
  provider?: AnalyzerDescriptor;
  /** Preserves fallback clock provenance across repeated provider binding. */
  sourceTimebaseProvenance?: "provider" | "inferred";
  /** Provider timestamp clock for source-relative speech evidence, not the original media sample rate. */
  sourceTimebase?: RationalTime;
  capability?: SpeechAnalysisCapability;
  words: SpeechWord[];
  vadSegments?: SpeechSegment[];
  /** Range-scoped VAD observations; partial coverage does not authorize top-level VAD. */
  vadCoverage?: VadCoverageSpan[];
  /** Optional detector failure; transcription can remain available independently. */
  vadUnavailableReason?: string;
  silenceSegments?: SpeechSegment[];
  protectedSegments?: SpeechSegment[];
}

/** Speech evidence that is safe to use for a specific editor revision. */
export interface RevisionBoundSpeechAnalysis extends SpeechAnalysis {
  schemaVersion: typeof SPEECH_ANALYSIS_SCHEMA_VERSION;
  mediaId: string;
  sourceIdentity: MediaSourceIdentity;
  requestedRange: TimeRange;
  observedRange: TimeRange;
  revision: ContextRevision;
  provider: AnalyzerDescriptor;
  sourceTimebase: RationalTime;
  capability: SpeechAnalysisCapability;
}

export interface AudioSignalFormat {
  sampleRate: number;
  channels: number;
  channelLayout?: string;
}

export interface AudioAnalysis {
  /** Whether measured coverage was declared by the analyzer or inferred by the runtime. */
  coverageProvenance?: "provider" | "inferred";
  /** Declared source reference clock; absent means unavailable, never inferred. */
  sourceTimebase?: RationalTime;
  /** Format of the measured signal, interpreted with signalScope. */
  signalFormat?: AudioSignalFormat;
  /** Omitted legacy scope means source-file audio, never post-edit output. */
  signalScope?: "source" | "occurrence";
  /** Required when signalScope is occurrence; echoes an explicit measurement request. */
  occurrenceId?: string;
  schemaVersion?: 1;
  mediaId?: string;
  sourceIdentity?: MediaSourceIdentity;
  requestedRange?: TimeRange;
  measuredRange?: TimeRange;
  revision?: ContextRevision;
  provider?: AnalyzerDescriptor;
  integratedLufs: number;
  truePeakDb: number;
  silenceMs: number;
  audibleSamples?: number;
  analyzedDurationSeconds?: number;
  dialoguePresent?: boolean;
  valid?: boolean;
  invalidReason?: string;
}

/** Provider output for locating and reducing unwanted background noise. */
export interface NoiseAnalysis {
  noiseFloorDb: number;
  peakNoiseDb?: number;
  affectedRanges: TimeRange[];
  recommendedReductionDb: number;
  confidence: number;
  valid?: boolean;
  invalidReason?: string;
}

/** Revision-bound noise evidence for one complete timeline occurrence. */
export interface NoiseMeasurement extends NoiseAnalysis {
  mediaId: string;
  occurrenceId: string;
  requestedRange: TimeRange;
  measuredRange: TimeRange;
  revision: ContextRevision;
  provider: AnalyzerDescriptor;
}

/** Revision-bound audio evidence for one complete timeline occurrence. */
export interface AudioMeasurement {
  sourceTimebase?: RationalTime;
  signalFormat?: AudioSignalFormat;
  signalScope: "source" | "occurrence";
  sourceIdentity?: MediaSourceIdentity;
  mediaId: string;
  occurrenceId: string;
  requestedRange: TimeRange;
  measuredRange: TimeRange;
  revision: ContextRevision;
  provider: AnalyzerDescriptor;
  dialoguePresent: boolean;
  integratedLufs: number;
  truePeakDb: number;
  silenceMs: number;
  analyzedDurationSeconds: number;
  valid: boolean;
  invalidReason?: string;
}

export interface VisualScene {
  motion?: VisualMotion;
  framing?: "wide" | "medium" | "close-up";
  /** A detected discontinuity, not an editorial cut instruction. */
  cut?: boolean;
  id: string;
  start: number;
  end: number;
  label?: string;
  confidence?: number;
}

export interface VisualSubject {
  /** Normalized display coordinates, origin at top left. */
  box?: { x: number; y: number; width: number; height: number };
  /** Optional digest-addressed derived mask, never inline media. */
  maskDigest?: string;
  id: string;
  label: string;
  confidence: number;
  start?: number;
  end?: number;
}

export interface VisualKeyframe {
  time: number;
  source: string;
  labels?: string[];
}

export interface VisualMotion {
  score: number;
  label?: "static" | "low" | "medium" | "high";
}

export interface VisualQualityObservation extends TimeRange {
  kind: "setup" | "focus-hunting" | "shake" | "idle-tail" | "blur";
  confidence: number;
  reason: string;
}

export interface VisualSampling {
  /** Optional semantic cadence. Only labeled keyframes were described by a model. */
  semanticIntervalSeconds?: number;
  semanticFramesSampled?: number;
  intervalSeconds: number;
  maxFrames: number;
  framesSampled: number;
  observedRange: TimeRange;
  truncated: boolean;
  sceneChanges: boolean;
}

export interface VisualAnalysis {
  /** Sampled observations are not dense frame coverage. Legacy records remain readable. */
  coverageProvenance?: "provider";
  requestedRange?: TimeRange;
  sourceIdentity?: MediaSourceIdentity;
  sourceTimebase?: RationalTime;
  provider?: AnalyzerDescriptor;
  revision?: ContextRevision;
  sampling?: VisualSampling;
  quality?: VisualQualityObservation[];
  unavailable?: string[];
  usage?: { wallSeconds: number; peakMemoryBytes: number };
  scenes: VisualScene[];
  subjects: VisualSubject[];
  motion?: VisualMotion;
  keyframes: VisualKeyframe[];
}

export interface FrameImage {
  /** Base64-encoded image bytes. */
  data: string;
  mimeType: string;
  width?: number;
  height?: number;
}

/** Editor-native frame data before runtime context is attached. */
export interface CapturedFrameSource {
  image: FrameImage;
  timecode: string;
}

export interface TimelineFrameCapture {
  image: FrameImage;
  position: RationalTime;
  timecode: string;
  project: ProjectSequence;
  sequence: ProjectSequence;
  clip?: Pick<Clip, "id" | "mediaId" | "name" | "startTime" | "durationTime" | "track">;
  analysis?: VisualAnalysis;
}

export interface MediaContext {
  mediaId: string;
  source: string;
  /** Exact source-coordinate bounds supplied by the snapshot provider, when available. */
  sourceRange?: { start: RationalTime; duration: RationalTime };
  mediaKind?: "video" | "audio";
  duration?: number;
  sourceDigest?: string;
  sourceMetadata?: MediaSourceMetadata;
  discovery?: MediaDiscoveryProvenance;
  metadata?: MetadataAnalysis;
  analysis?: MediaAnalysisStatus[];
  semantic?: MediaSemanticDescription;
  speech?: SpeechAnalysis;
  audio?: AudioAnalysis;
  noise?: NoiseAnalysis;
  visual?: VisualAnalysis;
  /** Revision of the source context used to produce attached analysis. */
  analysisRevision?: string;
}

export interface MediaUnderstanding {
  musicSemantics?: import("../audio/music-search.js").MusicSemantics;
  rhythm?: import("../audio/music-rhythm.js").MusicRhythm;
  mediaId: string;
  source: string;
  sourceIdentity: MediaSourceIdentity;
  metadata?: MetadataAnalysis;
  speech?: SpeechAnalysis;
  audio?: AudioAnalysis;
  noise?: NoiseAnalysis;
  visual?: VisualAnalysis;
  semantic: MediaSemanticDescription;
  analysis: MediaAnalysisStatus[];
  analysisRevision: ContextRevision;
}

export interface AnalysisInput {
  /** Explicit occurrence signal request; absent for source-file analysis. */
  occurrenceId?: string;
  project: ProjectSnapshot;
  media: MediaContext;
}

export interface SpeechAnalyzer {
  analyze(input: AnalysisInput, range?: TimeRange): Promise<SpeechAnalysis>;
  /** Recheck any explicitly bound provider assets; absence does not prove model identity. */
  verifyProviderIdentity?(): Promise<void>;
  /** Revalidate physical source content before reusing persisted evidence. */
  validateSource?(input: AnalysisInput): Promise<void>;
  readonly descriptor?: AnalyzerDescriptor;
  readonly capabilities?: SpeechAnalyzerCapabilities;
}

export interface AudioAnalyzer {
  analyze(input: AnalysisInput, range?: TimeRange): Promise<AudioAnalysis>;
  /** Revalidate physical source content before reusing persisted evidence. */
  validateSource?(input: AnalysisInput): Promise<void>;
  readonly descriptor?: AnalyzerDescriptor;
}

export interface NoiseAnalyzer {
  analyze(input: AnalysisInput, range?: TimeRange): Promise<NoiseAnalysis>;
  readonly descriptor?: AnalyzerDescriptor;
}

export interface VisualAnalyzer {
  analyze(input: AnalysisInput, range?: TimeRange, signal?: AbortSignal): Promise<VisualAnalysis>;
  validateSource?(input: AnalysisInput): Promise<void>;
  verifyProviderIdentity?(): Promise<void>;
  readonly descriptor?: AnalyzerDescriptor;
}

export interface MetadataAnalyzer {
  analyze(input: AnalysisInput, range?: TimeRange): Promise<MetadataAnalysis>;
  readonly descriptor?: AnalyzerDescriptor;
}
