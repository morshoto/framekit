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

export type MediaAnalysisCapability = "metadata" | "speech" | "audio" | "noise" | "visual";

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

/** Public provider identity. Never put credentials or raw configuration in these fields. */
export interface VisualAnalyzerIdentity extends Required<AnalyzerDescriptor> {
  samplingPolicy: string;
  schemaVersion: number;
}

export interface AnalysisProvenance {
  /** Binds visual observations to the original source, revision, coverage and provider. */
  visualDigest?: string;
  analyzer: AnalyzerDescriptor;
  source: MediaSourceIdentity;
  ranges: TimeRange[];
}

export const analysisOutcomes = [
  "unconfigured", "implementation_unavailable", "configured", "dependency_missing",
  "no_relevant_stream", "timeout", "invalid_output", "failed", "successful_empty",
  "partial", "analyzed", "stale",
] as const;
export type AnalysisOutcome = typeof analysisOutcomes[number];

export interface MediaAnalysisStatus {
  /** Optional for previously stored analysis records. */
  outcome?: AnalysisOutcome;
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
  visual?: Pick<VisualAnalysis, "scenes" | "subjects">;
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
  visualEvidence?: {
    kind: "scene" | "subject";
    id: string;
    label?: string;
    confidence: number | null;
    analyzer: AnalyzerDescriptor & Partial<VisualAnalyzerIdentity>;
  };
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

export const analysisRequirements = {
  silentVisual: ["visual"], transcription: ["speech"], loudness: ["audio"],
  noiseReduction: ["noise"], semanticTags: ["metadata"],
} as const satisfies Record<string, readonly MediaAnalysisCapability[]>;

export interface EmptyPlanDiagnostics {
  counts: { input: number; indexed: number; filtered: number; candidates: number };
  cause: "wrong_context" | "unsupported_media" | "stale_evidence" | "no_query_matches" | "no_ranges";
  missingEvidence: ("project_media" | "video" | "current_analysis" | "matching_entries" | "usable_ranges")[];
  nextAction: "check_project" | "import_video" | "analyze_source" | "change_query" | "configure_provider"
    | "repair_provider" | "review_footage";
  requirements: typeof analysisRequirements;
  readiness: Record<MediaAnalysisCapability, AnalysisOutcome>;
}

export interface RoughCutPlan {
  observationDiagnostics?: import("./visual-observations.js").ObservationDiagnostics;
  diagnostics?: EmptyPlanDiagnostics;
  candidateDiagnostics?: {
    inputCount: number;
    indexedCount: number;
    filteredCount: number;
    candidateCount: number;
    rejected: { audioOnly: number; retrievalOnly: number; noRange: number; duplicate: number; noMatch: number; stale: number };
    missingActions: string[];
  };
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

export interface VisualScene extends TimeRange {
  id: string;
  label?: string;
  confidence?: number;
}

export interface VisualSubject extends Partial<TimeRange> {
  id: string;
  label: string;
  confidence: number;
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

export interface VisualAnalysis {
  /** Explicit coverage, independent of the intervals where subjects were detected. */
  observedRange?: TimeRange;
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
  validateSource?(input: AnalysisInput): Promise<void>;
  analyze(input: AnalysisInput, range?: TimeRange): Promise<VisualAnalysis>;
  readonly descriptor?: AnalyzerDescriptor & Partial<VisualAnalyzerIdentity>;
}

export interface MetadataAnalyzer {
  analyze(input: AnalysisInput, range?: TimeRange): Promise<MetadataAnalysis>;
  readonly descriptor?: AnalyzerDescriptor;
}
