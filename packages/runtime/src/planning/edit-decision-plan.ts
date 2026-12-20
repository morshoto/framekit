import { reviewVisualAlternatives } from "./visual-ranking.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sameAnalyzerDescriptor, sameMediaSourceIdentity } from "../domain/media.js";
import type { MediaSourceIdentity, MediaUnderstanding, SpeechOccurrenceMapping } from "../domain/media.js";
import type { ContextRevision, RationalTime, TimeRange } from "../domain/primitives.js";
import type { ProjectSnapshot } from "../domain/project.js";
import { bindSpeechAnalysis } from "../speech/analysis.js";
import { FillerDetector } from "../speech/filler-detector.js";
import { paceSelectedTake, type PostEditPacing } from "./post-edit-pacing.js";
import { planPauses, validatePausePolicy, type PausePolicy, type PauseReview } from "./pause-policy.js";
import { reviewedSpeechBounds, speechConflicts, type SpeechEvidenceDecision, type ReviewedSpeech } from "./speech-evidence.js";
import { compareTakes, type TakeReviewGroup, type TakeReviewRequest } from "./take-review.js";
import { checkQuietCut, refineSpeechCut, validateSpeechCutPolicy, type SpeechCutPolicy, type SpeechCutRefinement } from "./speech-cut-refinement.js";
import { assessAgentCutBoundaries } from "./agent-cut-boundaries.js";
import type { AgentCutBoundaryAssessment } from "./agent-cut-boundaries.js";
import type { FillerReasonCode } from "../speech/filler-detector.js";
import { mapSpeechAnalysisToOccurrence } from "../speech/mapping.js";
import { assertCurrentAcceptedBrief } from "../application/creative-brief-store.js";
import type { CreativeBriefStore } from "../application/creative-brief-store.js";
import { addRationalTimes, parseRational, subtractRationalTimes } from "../timeline/rational-time.js";
import { verifyAnalysisEvidence } from "./analysis-evidence.js";
import type { AnalysisArtifactStore, AnalysisEvidenceContext, AnalysisRef, AnalysisSourceVerifier } from "./analysis-evidence.js";
import { planCaptionGroups } from "./caption-planning.js";
import type { CaptionGroup, CaptionPlanRequest, CaptionWord } from "./caption-planning.js";
import { assertBriefBinding, assertBriefSourceCoverage } from "./creative-brief.js";
import type { AcceptedCreativeBrief, CreativeBrief } from "./creative-brief.js";
import type { MusicLevelReader } from "./measured-music.js";
import { planMusic, planMeasuredMusic } from "./music-planning.js";
import type { MusicPlan, MusicPlanRequest } from "./music-planning.js";
import { rankNarrativeCutsWithEvidence } from "./narrative-cuts.js";
import type { NarrativeCutCandidate } from "./narrative-cuts.js";

export interface EditDecisionPlanRequest {
  snapshot: ProjectSnapshot;
  projectId: string;
  timelineId: string;
  revision: ContextRevision;
  occurrenceId: string;
  brief: CreativeBrief;
  accepted: AcceptedCreativeBrief;
  visualRef?: AnalysisRef;
  visualContext?: AnalysisEvidenceContext;
  speechRef?: AnalysisRef;
  vadRef?: AnalysisRef;
  audioRef?: AnalysisRef;
  speechContext?: AnalysisEvidenceContext;
  vadContext?: AnalysisEvidenceContext;
  audioContext?: AnalysisEvidenceContext;
  pauseMarginSeconds?: number;
  pausePolicy?: PausePolicy;
  includeFillerObservations?: boolean;
  takeReview?: TakeReviewRequest;
  /** Loaded by the project service, never accepted from planning arguments. */
  reviewedSpeech?: ReviewedSpeech;
  cutRefinement?: SpeechCutPolicy;
  agentCutProposals?: { startTime: RationalTime; durationTime: RationalTime; rationale: string; intent: "silence" | "filler" | "semantic" }[];
  caption: Omit<CaptionPlanRequest, "snapshot" | "projectId" | "timelineId" | "revision" | "occurrenceId">;
  music: Omit<MusicPlanRequest, "snapshot" | "projectId" | "timelineId" | "revision" | "brief" | "accepted"> & { measuredGain?: { targetDifferenceDb?: number } };
}
export type EditDecision =
  | SpeechEvidenceDecision
  | { kind: "agent-cut"; support: "unavailable"; rationale: string; reviewRequired: true; range: TimeRange; candidate: NarrativeCutCandidate; analysisRef: AnalysisRef; boundaryAssessment: AgentCutBoundaryAssessment; refinement?: SpeechCutRefinement; takeGroupId?: string; pacing?: PostEditPacing }
  | { kind: "take-review"; support: "unavailable"; rationale: string; group: TakeReviewGroup; reviewRequired: true; analysisRef: AnalysisRef }
  | { kind: "filler-observation"; support: "unavailable"; rationale: string; reviewRequired: true; reasonCodes: FillerReasonCode[]; confidenceStatus: "meets-threshold" | "below-threshold"; protection: "overlaps-protected" | "not-evaluated"; range: TimeRange; sourceRange: TimeRange; word: { text: string; start: number; end: number; confidence: number }; analysisRef: AnalysisRef }
  | { kind: "filler-unavailable"; support: "unavailable"; rationale: string }
  | { kind: "cut"; support: "unavailable"; rationale: string; range: TimeRange; candidate: NarrativeCutCandidate; analysisRef: AnalysisRef; refinement?: SpeechCutRefinement; pause?: PauseReview }
  | { kind: "caption"; support: "unavailable"; rationale: string; range: TimeRange; group: CaptionGroup; analysisRef: AnalysisRef }
  | { kind: "cut-unavailable"; support: "unavailable"; rationale: string; refinement?: SpeechCutRefinement; pause?: PauseReview }
  | { kind: "caption-unavailable"; support: "unavailable"; rationale: string }
  | { kind: "caption-word-omission"; support: "unavailable"; rationale: string; word: CaptionWord; analysisRef: AnalysisRef }
  | { kind: "caption-omission"; support: "no-op"; rationale: string }
  | { kind: "caption-clarification"; support: "unavailable"; rationale: string }
  | { kind: "music-omission"; support: "no-op"; rationale: string; musicPlan: MusicPlan; audioRef?: AnalysisRef }
  | { kind: "music-proposal"; support: "unavailable"; rationale: string; musicPlan: MusicPlan; range?: TimeRange; audioRef?: AnalysisRef; vadRef?: AnalysisRef };
export interface EditDecisionPlan {
  projectId: string;
  timelineId: string;
  occurrenceId: string;
  source: MediaSourceIdentity;
  revision: ContextRevision;
  acceptedBrief: AcceptedCreativeBrief;
  inputDigest: string;
  planDigest: string;
  reviewRequired: true;
  visualRanking?: ReturnType<typeof reviewVisualAlternatives>;
  decisions: EditDecision[];
  warnings: string[];
}
export type EditDecisionPlanResult =
  | { status: "available"; plan: EditDecisionPlan }
  | { status: "unavailable"; reason: string; code?: "EMPTY_TIMELINE"; nextStep?: string };
export type EditDecisionPlanValidity = { status: "current" } | { status: "stale"; reason: string };

function sameRevision(a: ContextRevision, b: ContextRevision): boolean {
  return !!a && !!b && a.id === b.id && a.sequence === b.sequence && a.timestamp === b.timestamp;
}

type CoverageFraction = { value: bigint; timescale: bigint };
function coverageCompare(a: CoverageFraction, b: CoverageFraction): number {
  const delta = a.value * b.timescale - b.value * a.timescale;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}
function coverageAdd(a: CoverageFraction, b: CoverageFraction): CoverageFraction {
  return { value: a.value * b.timescale + b.value * a.timescale, timescale: a.timescale * b.timescale };
}
function coverageDecimal(n: number): CoverageFraction {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(n));
  if (!match) throw new Error("invalid coverage time");
  const value = BigInt(match[1]! + (match[2] ?? ""));
  const exponent = Number(match[3] ?? 0) - (match[2]?.length ?? 0);
  return exponent >= 0 ? { value: value * 10n ** BigInt(exponent), timescale: 1n }
    : { value, timescale: 10n ** BigInt(-exponent) };
}

/** Withhold cuts unless every removed required source interval survives elsewhere. */
function preservesRequiredCoverage(candidate: NarrativeCutCandidate, request: EditDecisionPlanRequest, source: MediaSourceIdentity): boolean {
  const required = request.brief.sourceCoverage.filter((item) => item.sourceId === source.mediaId);
  if (!required.length) return true;
  try {
    const fraction = (time: NonNullable<TimeRange["startTime"]>) => parseRational(time, "COVERAGE_UNAVAILABLE");
    if (!candidate.sourceRange.startTime || !candidate.sourceRange.durationTime) return false;
    const cutStart = fraction(candidate.sourceRange.startTime);
    const cutEnd = coverageAdd(cutStart, fraction(candidate.sourceRange.durationTime));
    for (const requirement of required) {
      const start = coverageDecimal(requirement.start); const end = coverageDecimal(requirement.end);
      const removedStart = coverageCompare(cutStart, start) > 0 ? cutStart : start;
      const removedEnd = coverageCompare(cutEnd, end) < 0 ? cutEnd : end;
      if (coverageCompare(removedStart, removedEnd) >= 0) continue;
      const timelineEnd = request.snapshot.timeline.durationTime;
      if (!timelineEnd) return false;
      const sequenceEnd = fraction(timelineEnd);
      const ids = request.snapshot.timeline.clips.map((clip) => clip.id);
      if (new Set(ids).size !== ids.length) return false;
      const selected = request.snapshot.timeline.clips.find((clip) => clip.id === candidate.occurrenceId);
      if (!selected?.role || (selected.role !== "video" && selected.role !== "audio")) return false;
      const retained = request.snapshot.timeline.clips.flatMap((clip) => {
        if (clip.id === candidate.occurrenceId || clip.mediaId !== source.mediaId || clip.enabled === false || clip.role !== selected.role
          || !clip.startTime || !clip.durationTime || (!clip.sourceStartTime && (clip.sourceStart ?? 0) !== 0)) return [];
        try {
          const sequenceStart = fraction(clip.startTime); const duration = fraction(clip.durationTime);
          if (sequenceStart.value < 0n || duration.value <= 0n || coverageCompare(coverageAdd(sequenceStart, duration), sequenceEnd) > 0) return [];
          const sourceStart = fraction(clip.sourceStartTime ?? { value: "0", timescale: "1" });
          return [{ start: sourceStart, end: coverageAdd(sourceStart, duration) }];
        } catch { return []; }
      }).sort((a, b) => coverageCompare(a.start, b.start));
      let cursor = removedStart;
      for (const range of retained) {
        if (coverageCompare(range.end, cursor) <= 0) continue;
        if (coverageCompare(range.start, cursor) > 0) break;
        cursor = range.end;
        if (coverageCompare(cursor, removedEnd) >= 0) break;
      }
      if (coverageCompare(cursor, removedEnd) < 0) return false;
    }
    return true;
  } catch { return false; }
}
function digest(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return `sha256:${createHash("sha256").update(encoded).digest("hex")}`;
}

/** Check that the plan content matches its digest; this does not authenticate approval. */
export function hasValidEditDecisionPlanDigest(plan: EditDecisionPlan): boolean {
  try {
    if (!plan || typeof plan !== "object" || typeof plan.planDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(plan.planDigest)) return false;
    const { planDigest, ...content } = plan;
    return digest(content) === planDigest;
  } catch { return false; }
}

/** Integrate verified proposals without executing or silently switching editor backends. */
export async function createEditDecisionPlan(request: EditDecisionPlanRequest, artifacts: AnalysisArtifactStore, verifySource: AnalysisSourceVerifier, briefStore: CreativeBriefStore, readMusicLevels?: MusicLevelReader): Promise<EditDecisionPlanResult> {
  try {
    request = structuredClone(request);
    if (typeof verifySource === "function") {
      const delegate = verifySource;
      verifySource = (source) => delegate(structuredClone(source));
    }
    if (!briefStore) return { status: "unavailable", reason: "Authoritative creative brief store is required." };
    if (request.pauseMarginSeconds !== undefined && (!Number.isFinite(request.pauseMarginSeconds)
      || request.pauseMarginSeconds < 0.1 || request.pauseMarginSeconds > 0.2)) {
      return { status: "unavailable", reason: "Pause margin must be between 0.1 and 0.2 seconds." };
    }
    if (request.includeFillerObservations !== undefined && typeof request.includeFillerObservations !== "boolean") return { status: "unavailable", reason: "Filler observation option must be boolean." };
    assertBriefBinding(request.accepted, request.brief);
    await assertCurrentAcceptedBrief(briefStore, request.projectId, request.accepted);
    const snapshot = request.snapshot;
    if (!snapshot || snapshot.projectId !== request.projectId || snapshot.timeline.id !== request.timelineId
      || !sameRevision(snapshot.revision, request.revision)
      || Boolean(request.visualRef) !== Boolean(request.visualContext)
      || Boolean(request.speechRef) !== Boolean(request.speechContext) || Boolean(request.vadRef) !== Boolean(request.vadContext)
      || Boolean(request.audioRef) !== Boolean(request.audioContext)) {
      return { status: "unavailable", reason: "Target, revision or analysis reference pair is invalid." };
    }
    assertBriefSourceCoverage(request.accepted, request.brief, snapshot.media);
    if (typeof verifySource !== "function") return { status: "unavailable", reason: "Source verification is required." };
    const coveredSources = [...new Set(request.brief.sourceCoverage.map((coverage) => coverage.sourceId))]
      .map((id) => snapshot.media.find((source) => source.mediaId === id)!);
    for (const source of coveredSources) await verifySource(source);
    if (snapshot.timeline.frameGridOrigin && parseRational(snapshot.timeline.frameGridOrigin, "ANALYSIS_INVALID").value !== 0n) {
      return { status: "unavailable", reason: "Nonzero sequence frame-grid origins are not supported by the current planners." };
    }
    if (snapshot.timeline.clips.length === 0) {
      if (request.visualRef) return { status: "unavailable", reason: "Visual ranking requires a current occurrence." };
      const speechContext = request.speechContext;
      const vadContext = request.vadContext;
      const audioContext = request.audioContext;
      const hasRegisteredSource = (context: AnalysisEvidenceContext | undefined) => !context
        || snapshot.media.filter((entry) => sameMediaSourceIdentity(entry, context.source)).length === 1;
      if ((speechContext && (speechContext.kind !== "speech" || !sameRevision(speechContext.revision, request.revision)))
        || (vadContext && (vadContext.kind !== "vad" || !sameRevision(vadContext.revision, request.revision)))
        || (audioContext && (audioContext.kind !== "audio" || !sameRevision(audioContext.revision, request.revision)))
        || !hasRegisteredSource(speechContext) || !hasRegisteredSource(vadContext) || !hasRegisteredSource(audioContext)
        || (request.speechRef && request.speechRef.kind !== "speech")
        || (request.vadRef && request.vadRef.kind !== "vad")
        || (request.audioRef && request.audioRef.kind !== "audio")
        || (speechContext && vadContext && (!sameAnalyzerDescriptor(speechContext.provider, vadContext.provider)
          || !sameMediaSourceIdentity(speechContext.source, vadContext.source)
          || request.speechRef!.artifactDigest !== request.vadRef!.artifactDigest))) {
        return { status: "unavailable", reason: "Current source, revision or speech/VAD identity conflicts." };
      }
      for (const [label, ref, context] of [
        ["Speech", request.speechRef, speechContext],
        ["VAD", request.vadRef, vadContext],
        ["Audio", request.audioRef, audioContext],
      ] as const) {
        if (!ref || !context) continue;
        const evidence = await verifyAnalysisEvidence(artifacts, ref, context, verifySource);
        if (evidence.status !== "verified") return { status: "unavailable", reason: `${label} evidence: ${evidence.reason}` };
      }
      await assertCurrentAcceptedBrief(briefStore, request.projectId, request.accepted);
      return {
        status: "unavailable",
        code: "EMPTY_TIMELINE",
        reason: "EMPTY_TIMELINE: decision planning requires an existing placed occurrence on the timeline, but this timeline is empty.",
        nextStep: snapshot.media.length > 0
          ? "Place registered source media on the timeline via an approved edit, then re-accept the brief if needed, re-pin analysis for the new revision, and rerun decision planning."
          : "Register source media and place an initial occurrence on the timeline via an approved edit, then re-accept the brief if needed, pin analysis for the new revision, and rerun decision planning.",
      };
    }
    const clips = snapshot.timeline.clips.filter((clip) => clip.id === request.occurrenceId);
    const clip = clips.length === 1 ? clips[0] : undefined;
    const media = snapshot.media.filter((entry) => entry.mediaId === clip?.mediaId);
    const source = media.length === 1 ? media[0] : undefined;
    if (!clip || !source?.sourceDigest || !clip.startTime || !clip.durationTime || !snapshot.timeline.frameDuration
      || (clip.sourceStart !== undefined && clip.sourceStart !== 0 && !clip.sourceStartTime)) {
      return { status: "unavailable", reason: "Exact unique occurrence and source identity are required." };
    }
    const speechContext = request.speechContext;
    const vadContext = request.vadContext;
    if ((speechContext && (speechContext.kind !== "speech" || !sameRevision(speechContext.revision, request.revision) || !sameMediaSourceIdentity(source, speechContext.source)))
      || (vadContext && (vadContext.kind !== "vad" || !sameRevision(vadContext.revision, request.revision) || !sameMediaSourceIdentity(source, vadContext.source)))
      || (request.speechRef && request.speechRef.kind !== "speech") || (request.vadRef && request.vadRef.kind !== "vad")
      || (speechContext && vadContext && (!sameAnalyzerDescriptor(speechContext.provider, vadContext.provider)
        || request.speechRef!.artifactDigest !== request.vadRef!.artifactDigest))) {
      return { status: "unavailable", reason: "Current source, revision or speech/VAD identity conflicts." };
    }
    const rejectedVisual: { candidate: NarrativeCutCandidate; excluded: string }[] = [];
    let visual: MediaUnderstanding["visual"];
    if (request.visualRef && request.visualContext) {
      const context = request.visualContext;
      if (context.kind !== "visual" || !sameRevision(context.revision, request.revision) || !sameMediaSourceIdentity(source, context.source))
        return { status: "unavailable", reason: "Visual evidence source or revision conflicts." };
      const verified = await verifyAnalysisEvidence(artifacts, request.visualRef, context, verifySource);
      if (verified.status !== "verified") return { status: "unavailable", reason: "Visual evidence: " + verified.reason };
      const bytes = await artifacts.get(request.visualRef.artifactDigest);
      if (!bytes || "sha256:" + createHash("sha256").update(bytes).digest("hex") !== request.visualRef.artifactDigest)
        return { status: "unavailable", reason: "Visual artifact changed." };
      visual = (JSON.parse(Buffer.from(bytes).toString("utf8")) as MediaUnderstanding).visual;
    }
    if (request.audioRef && request.audioContext) {
      const audio = request.audioContext;
      const sourceStart = clip.sourceStart ?? 0;
      if (audio.kind !== "audio" || !sameRevision(audio.revision, request.revision)
        || !sameMediaSourceIdentity(source, audio.source) || audio.range.start > sourceStart
        || audio.range.end < sourceStart + clip.duration) {
        return { status: "unavailable", reason: "Audio evidence does not cover the current source occurrence." };
      }
      const evidence = await verifyAnalysisEvidence(artifacts, request.audioRef, audio, verifySource);
      if (evidence.status !== "verified") return { status: "unavailable", reason: `Audio evidence: ${evidence.reason}` };
    }
    if (request.speechRef && speechContext) {
      const speechEvidence = await verifyAnalysisEvidence(artifacts, request.speechRef, speechContext, verifySource);
      if (speechEvidence.status !== "verified") return { status: "unavailable", reason: `Speech evidence: ${speechEvidence.reason}` };
    }
    const fillerDecisions: EditDecision[] = [];
    const fillerWarnings: string[] = [];
    if (request.includeFillerObservations === true) {
      const sourceStart = clip.sourceStart ?? 0;
      const sourceEnd = sourceStart + clip.duration;
      if (!request.speechRef || !speechContext || speechContext.range.start > sourceStart || speechContext.range.end < sourceEnd) {
        fillerDecisions.push({ kind: "filler-unavailable", support: "unavailable", rationale: "Complete pinned speech evidence for the occurrence is required." });
      } else {
        const bytes = await artifacts.get(request.speechRef.artifactDigest);
        if (!bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== request.speechRef.artifactDigest) return { status: "unavailable", reason: "Filler speech artifact changed or disappeared." };
        const record = JSON.parse(Buffer.from(bytes).toString("utf8")) as MediaUnderstanding;
        if (!record.speech) return { status: "unavailable", reason: "Filler speech artifact is missing speech analysis." };
        const bound = bindSpeechAnalysis(record.speech, { input: { project: { ...snapshot, revision: request.speechRef.analysisRevision }, media: source }, provider: speechContext.provider });
        if (bound.requestedRange.start > sourceStart || bound.requestedRange.end < sourceEnd || bound.observedRange.start > sourceStart || bound.observedRange.end < sourceEnd) {
          fillerDecisions.push({ kind: "filler-unavailable", support: "unavailable", rationale: "Complete speech coverage for the occurrence is required." });
        } else {
          const candidates = new FillerDetector().detect({ previewId: request.speechRef.artifactDigest,
            analysis: bound, targetRange: { start: clip.start, end: clip.start + clip.duration }, revisionId: request.revision.id,
            occurrence: { occurrenceId: clip.id, mediaId: source.mediaId, sourceRange: { start: sourceStart, end: sourceEnd }, sequenceRange: { start: clip.start, end: clip.start + clip.duration } } });
          fillerDecisions.push(...candidates.map((candidate): EditDecision => ({ kind: "filler-observation", support: "unavailable", reviewRequired: true,
            reasonCodes: structuredClone(candidate.reasonCodes), confidenceStatus: candidate.eligible ? "meets-threshold" : "below-threshold", protection: bound.protectedSegments?.some((segment) => segment.start < candidate.sourceRange.end && candidate.sourceRange.start < segment.end) ? "overlaps-protected" : "not-evaluated",
            rationale: "Potential filler observation only; this is not a safe removal or an executable edit.", range: structuredClone(candidate.sequenceRange),
            sourceRange: structuredClone(candidate.sourceRange), word: { text: candidate.word.text, start: candidate.word.start, end: candidate.word.end, confidence: candidate.word.confidence }, analysisRef: structuredClone(request.speechRef!) })));
          fillerWarnings.push("Filler observations are not safe removals; review speech, protection and context separately before any edit.");
          fillerWarnings.push("Transcription may omit fillers; observations do not establish that all fillers were found.");
        }
      }
    }
    const agentDecisions: EditDecision[] = [];
    const agentWarnings: string[] = [];
    let cutMapping: SpeechOccurrenceMapping | undefined;
    if (request.cutRefinement !== undefined) validateSpeechCutPolicy(request.cutRefinement);
    if (request.pausePolicy !== undefined) {
      validatePausePolicy(request.pausePolicy);
      if (request.pauseMarginSeconds !== undefined || request.agentCutProposals?.length) {
        throw new Error("PAUSE_POLICY_INVALID: use a separate plan for manual removals or legacy pause margins.");
      }
    }
    if (request.takeReview !== undefined && (!request.takeReview || typeof request.takeReview !== "object"
      || Array.isArray(request.takeReview) || request.agentCutProposals?.length || request.pauseMarginSeconds !== undefined || request.pausePolicy)) {
      throw new Error("TAKE_SELECTION_INVALID: use a separate plan for manual cuts and pauses.");
    }
    if (request.agentCutProposals !== undefined || request.cutRefinement || request.takeReview || request.pausePolicy) {
      const proposals = request.agentCutProposals === undefined ? [] : request.agentCutProposals;
      if (!Array.isArray(proposals) || proposals.length > 10 || clip.enabled === false
        || !request.speechRef || !speechContext || !request.vadRef || !vadContext) {
        return { status: "unavailable", reason: "Agent cut proposals require pinned speech and VAD evidence." };
      }
      const verified = await verifyAnalysisEvidence(artifacts, request.vadRef, vadContext, verifySource);
      if (verified.status !== "verified") return { status: "unavailable", reason: `Agent cut VAD evidence: ${verified.reason}` };
      const bytes = await artifacts.get(request.speechRef.artifactDigest);
      if (!bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== request.speechRef.artifactDigest) return { status: "unavailable", reason: "Agent cut speech artifact changed or disappeared." };
      const record = JSON.parse(Buffer.from(bytes).toString("utf8")) as MediaUnderstanding;
      if (!record.speech) return { status: "unavailable", reason: "Agent cut speech artifact is missing analysis." };
      const bound = bindSpeechAnalysis(record.speech, { input: { project: { ...snapshot, revision: request.speechRef.analysisRevision }, media: source }, provider: speechContext.provider });
      const sourceStart = clip.sourceStart ?? 0;
      const sourceStartTime = clip.sourceStartTime ?? { value: "0", timescale: "1" };
      if (speechContext.range.start > sourceStart || speechContext.range.end < sourceStart + clip.duration
        || vadContext.range.start > sourceStart || vadContext.range.end < sourceStart + clip.duration) {
        return { status: "unavailable", reason: "Agent cut proposals require complete pinned evidence coverage." };
      }
      const coverage = bound.vadCoverage ?? (bound.vadSegments ? [{ ...bound.observedRange, status: "available" as const, segments: bound.vadSegments }] : undefined);
      const occurrence = {
        occurrenceId: clip.id, mediaId: source.mediaId, revision: request.revision,
        sourceRange: { start: sourceStart, end: sourceStart + clip.duration, startTime: sourceStartTime, durationTime: clip.durationTime },
        sequenceRange: { start: clip.start, end: clip.start + clip.duration, startTime: clip.startTime, durationTime: clip.durationTime },
      };
      const sequenceFrameDuration = snapshot.timeline.frameDuration;
      const map = (words: typeof bound.words, segments?: typeof bound.vadSegments) => mapSpeechAnalysisToOccurrence({
        ...bound, words, revision: request.revision, vadSegments: segments ?? bound.vadSegments,
        vadCoverage: segments ? undefined : coverage,
      }, occurrence, { sequenceFrameDuration });
      let mapping = map(bound.words);
      const providerWords = mapping.words.map(entry => entry.word);
      const providerVad = mapping.vadSegments?.map(entry => entry.segment);
      const correction = request.takeReview && request.reviewedSpeech;
      if (correction?.words && providerVad) {
        const reviewed = bindSpeechAnalysis({ ...bound, words: correction.words }, {
          input: { project: { ...snapshot, revision: request.speechRef.analysisRevision }, media: source }, provider: speechContext.provider,
        });
        const guards = [...(bound.protectedSegments ?? []),...(bound.silenceSegments ?? [])];
        mapping = map(reviewed.words,reviewedSpeechBounds(reviewed.words,providerVad,guards));
        if (!reviewed.words.length || mapping.words.length !== reviewed.words.length) {
          throw new Error("SPEECH_REVIEW_INVALID: supply all words within the reviewed occurrence.");
        }
      }
      if (mapping.capability !== "transcription-plus-vad" || !mapping.vadSegments
        || bound.requestedRange.start > sourceStart || bound.requestedRange.end < sourceStart + clip.duration) {
        return { status: "unavailable", reason: "Agent cut proposals require complete speech and VAD coverage." };
      }
      const seconds = (time: RationalTime) => { const part = parseRational(time, "AGENT_CUT_INVALID"); const n = Number(part.value) / Number(part.timescale); if (!Number.isFinite(n)) throw new Error("AGENT_CUT_INVALID: time out of range"); return n; };
      const frame = parseRational(snapshot.timeline.frameDuration, "AGENT_CUT_INVALID");
      const clipStart = parseRational(clip.startTime, "AGENT_CUT_INVALID");
      const clipEnd = coverageAdd(clipStart, parseRational(clip.durationTime, "AGENT_CUT_INVALID"));
      cutMapping = mapping;
      const edgePolicy = request.cutRefinement ?? (request.takeReview ? { guardFrames:1,maxAdjustmentFrames:0 } : undefined);
      let selected = proposals;
      if (request.takeReview && edgePolicy) {
        const vadSegments = mapping.vadSegments.map(entry => entry.segment);
        const conflicts = speechConflicts(mapping.words.map(entry => entry.word),vadSegments,request.takeReview);
        const { groups, proposal, unresolvedInterruptions } = compareTakes(mapping,source.sourceDigest,correction?.digest ?? request.speechRef.artifactDigest,request.takeReview,
          request.brief.sourceCoverage.filter(item=>item.sourceId === source.mediaId),edgePolicy,conflicts.length > 0);
        agentDecisions.push({kind:"speech-evidence",reviewRequired:true,support:"unavailable",occurrenceId:clip.id,
          sourceRange:mapping.sourceRange,analysisRef:structuredClone(request.speechRef),unresolvedInterruptions,words:providerWords,vadSegments:providerVad!,conflicts,
          ...(correction ? {correction,reviewedVadSegments:vadSegments,providerConflicts:speechConflicts(providerWords,providerVad!,request.takeReview)} : {}),
          actions:["inspect-source","review-words","reanalyze"],
          rationale:conflicts.length ? "Possible missing speech or inaccurate timing. Listen before correcting. All take removals are withheld."
            : unresolvedInterruptions.length ? "Possible interruption without a matching restart. Inspect the source and retain unconfirmed speech."
            : "No timing conflict detected. This does not verify the transcript or intent."});
        for (const group of groups) agentDecisions.push({kind:"take-review",group,support:"unavailable",reviewRequired:true,
          analysisRef:structuredClone(request.speechRef),rationale:group.reasons.join(" ") || "Compare both versions and explicitly choose the retained speech."});
        if (request.takeReview.pacing !== undefined) {
          validatePausePolicy(request.takeReview.pacing);
          if (!proposal) throw new Error("TAKE_SELECTION_INVALID: post-edit pacing requires a selected removal.");
        }
        selected = proposal ? [proposal] : [];
        if (correction?.words) agentWarnings.push("Take review uses reviewer-supplied words and confidence. Captions and other analyses still use the original provider evidence.");
        else agentWarnings.push("These are transcript clues. Confidence is the minimum recognized word confidence. It cannot establish intent or detect missing speech.");
      }
      for (const proposal of selected) {
        if (!proposal || !["silence", "filler", "semantic"].includes(proposal.intent) || typeof proposal.rationale !== "string" || !proposal.rationale.trim() || proposal.rationale.length > 400
          || ![proposal.startTime?.value, proposal.startTime?.timescale, proposal.durationTime?.value, proposal.durationTime?.timescale].every((part) => typeof part === "string" && part.length <= 30)) throw new Error("AGENT_CUT_INVALID: rationale and bounded exact times are required");
        const start = parseRational(proposal.startTime, "AGENT_CUT_INVALID");
        const duration = parseRational(proposal.durationTime, "AGENT_CUT_INVALID");
        if (duration.value <= 0n || coverageCompare(start, clipStart) < 0 || coverageCompare(coverageAdd(start, duration), clipEnd) > 0
          || (coverageCompare(start, clipStart) === 0 && coverageCompare(coverageAdd(start, duration), clipEnd) === 0)
          || frame.value <= 0n || (start.value * frame.timescale) % (start.timescale * frame.value) !== 0n
          || (duration.value * frame.timescale) % (duration.timescale * frame.value) !== 0n) throw new Error("AGENT_CUT_INVALID: range must lie within the occurrence and be frame aligned");
        const original = { start: seconds(proposal.startTime), end: seconds(addRationalTimes(proposal.startTime, proposal.durationTime)),
          startTime: structuredClone(proposal.startTime), durationTime: structuredClone(proposal.durationTime) };
        let refinement = edgePolicy ? refineSpeechCut(mapping, original, proposal.intent, edgePolicy) : undefined;
        if (refinement && proposal.intent === "silence") refinement = await checkQuietCut(refinement, mapping, source, readMusicLevels);
        if (refinement && !refinement.adjusted) {
          agentDecisions.push({ kind: "cut-unavailable", support: "unavailable", rationale: refinement.reason, refinement });
          continue;
        }
        let pacing: PostEditPacing | undefined;
        if (request.takeReview?.pacing && refinement?.adjusted && edgePolicy) {
          ({refinement,pacing} = await paceSelectedTake(mapping,refinement,request.takeReview.pacing,edgePolicy,source,
            snapshot.timeline.clips,readMusicLevels,Boolean(correction?.words)));
        }
        const sequenceRange = refinement?.adjusted ?? original;
        const sourceTime = addRationalTimes(sourceStartTime, subtractRationalTimes(sequenceRange.startTime, clip.startTime));
        const sourceRange = { start: seconds(sourceTime), end: seconds(addRationalTimes(sourceTime, sequenceRange.durationTime)),
          startTime: sourceTime, durationTime: structuredClone(sequenceRange.durationTime) };
        // Provider boundaries are floating-point seconds; treat sub-nanosecond
        // adjacency as protected rather than letting rounding hide an overlap.
        const overlaps = (range: TimeRange) => range.start < sourceRange.end + 1e-9 && sourceRange.start < range.end + 1e-9;
        if (mapping.protectedSegments?.some((entry) => overlaps(entry.sourceRange))) throw new Error("AGENT_CUT_PROTECTED: proposal overlaps protected speech");
        const words = mapping.words.filter((entry) => overlaps(entry.sourceRange));
        const speech = mapping.vadSegments.filter((entry) => entry.segment.kind === "speech" && overlaps(entry.sourceRange));
        const boundaryAssessment = assessAgentCutBoundaries(sequenceRange, mapping.words, mapping.vadSegments);
        const wordLabel = correction?.words ? "Reviewer-supplied words and confidence" : "Overlapping recognized words";
        const speechLabel = correction?.words ? "Reviewed speech bounds (may extend VAD)" : "VAD reports speech within this range";
        const candidate: NarrativeCutCandidate = { inputDigest: digest({ proposal, ...(correction ? {reviewDigest:correction.digest} : {}), ...(pacing ? {pacing,policy:request.takeReview?.pacing} : {}), ...(refinement ? { refinement } : {}), ref: request.speechRef, revision: request.revision, occurrenceId: clip.id }), analysisRefDigest: request.speechRef.artifactDigest,
          occurrenceId: clip.id, sourceRange, sequenceRange, confidence: 0, rationale: proposal.rationale.trim() + (pacing ? " " + pacing.reason : ""), reviewRequired: true,
          evidence: [
            words.length ? `${wordLabel}: ${words.map((entry) => `${entry.word.text} (${entry.sourceRange.start}–${entry.sourceRange.end} s, confidence ${entry.word.confidence})`).join(", ")}` : "No recognized word overlaps; transcription may omit speech.",
            speech.length ? `${speechLabel}: ${speech.map((entry) => `${entry.sourceRange.start}–${entry.sourceRange.end} s`).join(", ")}.` : "VAD reports no speech overlap; VAD can miss speech.",
            ...(correction?.words ? [`Speech correction: ${correction.digest}.`] : []),
            "Proposal confidence is unavailable; zero is a placeholder, not a probability.",
          ] };
        if (!preservesRequiredCoverage(candidate, request, source)) throw new Error("AGENT_CUT_PROTECTED: required source coverage would be lost or cannot be verified");
        if (boundaryAssessment.kind === "partial-word") {
          const edges = [boundaryAssessment.start.insideWord ? "start" : "", boundaryAssessment.end.insideWord ? "end" : ""].filter(Boolean).join(" and ");
          throw new Error(`AGENT_CUT_PARTIAL_WORD: ${edges} boundary falls inside a recognized word; review timing and submit a new range`);
        }
        if ((proposal.intent === "silence" && boundaryAssessment.kind !== "silence-candidate-uncertain")
          || (proposal.intent === "filler" && boundaryAssessment.kind !== "complete-filler-candidate")) {
          throw new Error("AGENT_CUT_INTENT_CONFLICT: recognized words or VAD speech conflict with the stated removal intent");
        }
        agentDecisions.push({ kind: "agent-cut", support: "unavailable", rationale: candidate.rationale, reviewRequired: true, range: sequenceRange, candidate, analysisRef: structuredClone(request.speechRef), boundaryAssessment, ...(refinement ? { refinement } : {}),
          ...(pacing ? {pacing} : {}), ...(request.takeReview?.selection ? {takeGroupId:request.takeReview.selection.groupId} : {}) });
      }
      if (selected.length) agentWarnings.push("Agent-proposed ranges require independent listening and separate approval; evidence does not establish editorial or speech safety. Word confidence does not verify text or timing. Boundary classifications use estimated word/VAD times, not acoustic proof. "
        + (request.cutRefinement || request.takeReview?.pacing ? "Decoded peaks cannot verify the join. Unreported protections are not evaluated." : "Audio silence measurements and unreported protections are not evaluated."));
    }
    const cutDecisions: EditDecision[] = [];
    const cutWarnings: string[] = [];
    if (request.takeReview) {
      cutWarnings.push(request.takeReview.pacing
        ? "Pacing checks only the selected join. Review other pauses separately."
        : "Review one take at a time. Pause recommendations require a separate plan.");
    } else if (!request.vadRef || !vadContext) {
      cutDecisions.push({ kind: "cut-unavailable", support: "unavailable", rationale: "Source-bound VAD evidence is unavailable; no cuts were proposed." });
    } else if (request.pausePolicy && cutMapping && request.speechRef) {
      const { output, limited } = await planPauses(cutMapping, request.pausePolicy, source, snapshot.timeline.clips,
        readMusicLevels, request.cutRefinement);
      if (limited) cutWarnings.push("This pass covers at most 100 pauses and ten acoustic checks. Review the rest separately.");
      cutWarnings.push("Only within-occurrence transcript gaps are checked. Listen for soft words, breaths and intended pacing.");
      for (const { pause, rationale, refinement } of output) {
        if (!refinement?.adjusted) {
          cutDecisions.push({ kind:"cut-unavailable", support:"unavailable", rationale, pause, ...(refinement ? { refinement } : {}) });
          continue;
        }
        const range = refinement.adjusted;
        const sourceTime = addRationalTimes(cutMapping.sourceRange.startTime!, subtractRationalTimes(range.startTime, clip.startTime));
        const toSeconds = (time: RationalTime) => Number(time.value)/Number(time.timescale);
        const candidate: NarrativeCutCandidate = {
          occurrenceId: clip.id, inputDigest: digest({ pause, refinement, policy: request.pausePolicy, revision: request.revision }),
          analysisRefDigest: request.vadRef.artifactDigest, sequenceRange: range,
          sourceRange: { start: toSeconds(sourceTime), end: toSeconds(addRationalTimes(sourceTime,range.durationTime)),
            startTime: sourceTime, durationTime: range.durationTime },
          rationale, confidence: 0, reviewRequired: true, evidence: [pause.kind, refinement.reason, "Confidence is unscored. Listen before approval."],
        };
        if (!preservesRequiredCoverage(candidate, request, source)) {
          cutDecisions.push({ kind:"cut-unavailable", support:"unavailable", rationale:"Required source coverage must be retained.",
            pause:{...pause,kind:"protected",removedSeconds:0,remainingSeconds:pause.originalSeconds} });
          continue;
        }
        cutDecisions.push({ kind:"cut", support:"unavailable", range, candidate, pause, rationale, refinement, analysisRef:structuredClone(request.vadRef) });
      }
    } else {
      const sourceStart = clip.sourceStart ?? 0;
      const sourceStartTime = clip.sourceStartTime ?? { value: "0", timescale: "1" };
      const cuts = await rankNarrativeCutsWithEvidence({ projectId: request.projectId, timelineId: request.timelineId, occurrenceId: request.occurrenceId,
        revision: request.revision, source: vadContext.source,
        sourceRange: { start: sourceStart, end: sourceStart + clip.duration, startTime: sourceStartTime, durationTime: clip.durationTime },
        sequenceRange: { start: clip.start, end: clip.start + clip.duration, startTime: clip.startTime, durationTime: clip.durationTime },
        sequenceFrameDuration: snapshot.timeline.frameDuration, ...(request.pauseMarginSeconds !== undefined ? { pauseMarginSeconds: request.pauseMarginSeconds } : {}) }, request.vadRef, vadContext, artifacts, verifySource);
      if (cuts.status !== "available") return { status: "unavailable", reason: `Cut evidence: ${cuts.reason}` };
      const safe = cuts.plan.candidates.filter((candidate) => {
        if (preservesRequiredCoverage(candidate, request, source)) return true;
        rejectedVisual.push({ candidate, excluded: "Required brief coverage would be lost or cannot be verified." });
        return false;
      });
      if (safe.length !== cuts.plan.candidates.length) cutWarnings.push("Some cut candidates were withheld because required source coverage would be lost or could not be verified.");
      if (!safe.length && cuts.plan.candidates.length) cutDecisions.push({ kind: "cut-unavailable", support: "unavailable", rationale: "No candidate preserves verified required source coverage." });
      for (const original of safe) {
        let candidate = original;
        let refinement: SpeechCutRefinement | undefined;
        if (request.cutRefinement && cutMapping) {
          if (cutDecisions.length >= 10) {
            cutWarnings.push("Only the first ten ranked removals were checked. Review additional gaps separately.");
            break;
          }
          refinement = await checkQuietCut(refineSpeechCut(cutMapping,original.sequenceRange,"silence",request.cutRefinement),
            cutMapping,source,readMusicLevels);
          if (!refinement.adjusted) {
            cutDecisions.push({ kind:"cut-unavailable", support:"unavailable", rationale:refinement.reason, refinement });
            continue;
          }
          const range = refinement.adjusted;
          const sourceTime = addRationalTimes(sourceStartTime, subtractRationalTimes(range.startTime,clip.startTime));
          const toSeconds = (time: RationalTime) => Number(time.value)/Number(time.timescale);
          candidate = { ...original, inputDigest:digest({ original:original.inputDigest,refinement }), sequenceRange:range,
            sourceRange:{start:toSeconds(sourceTime),end:toSeconds(addRationalTimes(sourceTime,range.durationTime)),
              startTime:sourceTime,durationTime:structuredClone(range.durationTime)},
            evidence:[...original.evidence,refinement.reason] };
        }
        cutDecisions.push({ kind:"cut", support:"unavailable", rationale:candidate.rationale,
          range:structuredClone(candidate.sequenceRange), candidate, analysisRef:structuredClone(cuts.analysisRef),
          ...(refinement ? { refinement } : {}) });
      }
      cutWarnings.push(...cuts.plan.warnings.filter(warning => !visual || !warning.startsWith("Visual context is unavailable")));
    }
    const captionPolicy = request.brief.captionPolicy;
    const policyValue = captionPolicy.kind === "specified" ? captionPolicy.value.trim().toLowerCase() : undefined;
    if ((request.caption.insertions?.length || request.caption.wordCorrections?.length || request.caption.omitWordIndices?.length) && (policyValue !== "basic" || !request.speechRef || !speechContext)) {
      return { status: "unavailable", reason: request.caption.insertions?.length ? "Caption insertions require a basic caption plan and pinned speech evidence." : "Caption corrections and omissions require a basic caption plan and pinned speech evidence." };
    }
    const captionDecisions: EditDecision[] = [];
    const captionWarnings: string[] = [];
    if (policyValue === "none") {
      captionDecisions.push({ kind: "caption-omission", support: "no-op", rationale: "The accepted brief explicitly requests no captions." });
    } else if (policyValue !== "basic") {
      captionDecisions.push({ kind: "caption-clarification", support: "unavailable", rationale: "Caption preference requires clarification before proposing titles." });
    } else if (!request.speechRef || !speechContext) {
      captionDecisions.push({ kind: "caption-unavailable", support: "unavailable", rationale: "Source-bound transcript evidence is unavailable; no captions were proposed." });
    } else {
      const captions = await planCaptionGroups({ ...request.caption, snapshot, projectId: request.projectId, timelineId: request.timelineId,
        revision: request.revision, occurrenceId: request.occurrenceId }, request.speechRef, speechContext, artifacts, verifySource);
      if (captions.status !== "available") {
        if (request.caption.insertions?.length || captions.code !== "UNREPRESENTABLE_WORDS") return { status: "unavailable", reason: `Caption evidence: ${captions.reason}` };
        captionDecisions.push({ kind: "caption-unavailable", support: "unavailable", rationale: captions.reason });
        captionDecisions.push(...(captions.omittedWords ?? []).map((word): EditDecision => ({ kind: "caption-word-omission", support: "unavailable", rationale: "Review the caller-supplied omission; pinned speech evidence is unchanged.", word: structuredClone(word), analysisRef: structuredClone(request.speechRef!) })));
        if (captions.omittedWords?.length) captionWarnings.push("User-supplied caption omissions require review and do not alter the pinned transcript or speech evidence.");
      } else {
        captionDecisions.push(...(captions.plan.omittedWords ?? []).map((word): EditDecision => ({ kind: "caption-word-omission", support: "unavailable", rationale: "Review the caller-supplied omission; pinned speech evidence is unchanged.", word: structuredClone(word), analysisRef: structuredClone(captions.plan.analysisRef) })));
        captionDecisions.push(...captions.plan.groups.map((group): EditDecision => ({ kind: "caption", support: "unavailable", rationale: group.insertion ? "Review the supplied missing speech and timing uncertainty separately from the transcript." : "Review mapped transcript text, timing and any emphasis before title placement.", range: structuredClone(group.sequenceRange), group, analysisRef: structuredClone(captions.plan.analysisRef) })));
        captionWarnings.push(...captions.plan.warnings);
      }

    }
    let pinnedMusicSpeech: SpeechOccurrenceMapping | undefined;
    if (request.vadRef && vadContext && request.brief.musicPolicy.kind === "specified"
      && request.brief.musicPolicy.value.trim().toLowerCase() === "background" && request.music.music) {
      const verified = await verifyAnalysisEvidence(artifacts, request.vadRef, vadContext, verifySource);
      if (verified.status !== "verified") return { status: "unavailable", reason: `Music VAD evidence: ${verified.reason}` };
      const bytes = await artifacts.get(request.vadRef.artifactDigest);
      if (!bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== request.vadRef.artifactDigest) return { status: "unavailable", reason: "Music VAD artifact changed or disappeared." };
      const record = JSON.parse(Buffer.from(bytes).toString("utf8")) as MediaUnderstanding;
      if (!record.speech) return { status: "unavailable", reason: "Music VAD artifact is missing speech analysis." };
      const bound = bindSpeechAnalysis(record.speech, { input: { project: { ...snapshot, revision: request.vadRef.analysisRevision }, media: source }, provider: vadContext.provider });
      const vadCoverage = bound.vadCoverage ?? (bound.vadSegments ? [{ ...bound.observedRange, status: "available" as const, segments: bound.vadSegments }] : undefined);
      const sourceStart = clip.sourceStart ?? 0;
      pinnedMusicSpeech = mapSpeechAnalysisToOccurrence({ ...bound, revision: structuredClone(request.revision), ...(vadCoverage ? { vadCoverage } : {}) }, {
        occurrenceId: clip.id, mediaId: source.mediaId, revision: request.revision,
        sourceRange: { start: sourceStart, end: sourceStart + clip.duration, startTime: clip.sourceStartTime ?? { value: "0", timescale: "1" }, durationTime: clip.durationTime },
        sequenceRange: { start: clip.start, end: clip.start + clip.duration, startTime: clip.startTime, durationTime: clip.durationTime },
      }, { sequenceFrameDuration: snapshot.timeline.frameDuration });
      await verifySource(source);
    }
    const musicInput = { ...request.music, ...(pinnedMusicSpeech ? { speechMapping: pinnedMusicSpeech } : {}), snapshot, projectId: request.projectId, timelineId: request.timelineId,
      revision: request.revision, brief: request.brief, accepted: request.accepted };
    const music = request.music.measuredGain
      ? await planMeasuredMusic({ ...musicInput, speechMapping: pinnedMusicSpeech }, request.music.measuredGain.targetDifferenceDb ?? 16, readMusicLevels)
      : planMusic(musicInput);
    const protectedSpans = captionDecisions.flatMap((item) => item.kind === "caption" && item.group.insertion ? [item.group.insertion] : []);
    const protectSpeech = (item: EditDecision): EditDecision => {
      if ((item.kind === "cut" || item.kind === "agent-cut") && protectedSpans.some(({ sequenceRange, uncertaintySeconds }) =>
        item.range.start < sequenceRange.end + uncertaintySeconds && item.range.end > sequenceRange.start - uncertaintySeconds)) {
        return { kind: "cut-unavailable", support: "unavailable", rationale: "A reviewer-supplied caption or its timing uncertainty conflicts with this cut." };
      }
      return item;
    };
    const decisions: EditDecision[] = [
      ...cutDecisions.map(protectSpeech),
      ...agentDecisions.map(protectSpeech),
      ...fillerDecisions,
      ...captionDecisions,
      music.decision === "omit-music"
        ? { kind: "music-omission", support: "no-op", rationale: music.reason, musicPlan: music, ...(request.audioRef ? { audioRef: structuredClone(request.audioRef) } : {}) }
        : { kind: "music-proposal", support: "unavailable", rationale: music.reason, musicPlan: music, ...(request.audioRef ? { audioRef: structuredClone(request.audioRef) } : {}), ...(pinnedMusicSpeech && request.vadRef ? { vadRef: structuredClone(request.vadRef) } : {}), ...(music.placement ? { range: structuredClone(music.placement.range) } : {}) },
    ];
    decisions.sort((a, b) => ("range" in a ? a.range?.start ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY)
      - ("range" in b ? b.range?.start ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY));
    const visualRanking = visual && request.visualRef ? reviewVisualAlternatives(visual, request.visualRef, [
      ...decisions.flatMap(item => item.kind === "cut" || item.kind === "agent-cut" ? [{ candidate: item.candidate }] : []),
      ...rejectedVisual,
    ]) : undefined;
    const sourceIdentity: MediaSourceIdentity = { mediaId: source.mediaId, source: source.source, sourceDigest: source.sourceDigest,
      ...(source.mediaKind !== undefined ? { mediaKind: source.mediaKind } : {}), ...(source.duration !== undefined ? { duration: source.duration } : {}) };
    const content = { projectId: request.projectId, timelineId: request.timelineId, occurrenceId: request.occurrenceId, source: sourceIdentity,
      revision: structuredClone(request.revision), acceptedBrief: structuredClone(request.accepted), inputDigest: digest(request),
      reviewRequired: true as const, decisions, ...(visualRanking ? { visualRanking } : {}), warnings: [...cutWarnings, ...agentWarnings, ...fillerWarnings, ...captionWarnings, ...music.warnings,
        ...(pinnedMusicSpeech ? ["Music speech overlap is derived from pinned VAD; audibility remains unverified."] : []),
        ...(request.music.context.audioEvidence === "available" && !request.audioRef ? ["Supplied audio context is unverified because no pinned audio reference was provided."] : []),
        ...(request.audioRef ? ["Source audio evidence does not verify the edited mix or dialogue audibility; supplied speech context is not derived from this evidence."] : []),
        "Native operation mapping, separate approval and independent verification are not yet available for these proposals."] };
    for (const source of coveredSources) await verifySource(source);
    if (request.audioRef && request.audioContext) {
      const evidence = await verifyAnalysisEvidence(artifacts, request.audioRef, request.audioContext, verifySource);
      if (evidence.status !== "verified") return { status: "unavailable", reason: `Audio evidence: ${evidence.reason}` };
    }
    await assertCurrentAcceptedBrief(briefStore, request.projectId, request.accepted);
    for (const [label, ref, context] of [
      ["Visual", request.visualRef, request.visualContext],
      ["Speech", request.speechRef, request.speechContext],
      ["VAD", request.vadRef, request.vadContext],
      ["Audio", request.audioRef, request.audioContext],
    ] as const) {
      if (!ref || !context) continue;
      const evidence = await verifyAnalysisEvidence(artifacts, ref, context, verifySource);
      if (evidence.status !== "verified") return { status: "unavailable", reason: `${label} evidence: ${evidence.reason}` };
    }
    await assertCurrentAcceptedBrief(briefStore, request.projectId, request.accepted);
    return { status: "available", plan: { ...content, planDigest: digest(content) } };
  } catch (error) {
    return { status: "unavailable", reason: error instanceof Error ? error.message : "Edit decision planning failed." };
  }
}

/** Recompute against current evidence; a matching plan is not execution authorization. */
export async function assertEditDecisionPlanCurrent(request: EditDecisionPlanRequest, plan: EditDecisionPlan, artifacts: AnalysisArtifactStore, verifySource: AnalysisSourceVerifier, briefStore: CreativeBriefStore, readMusicLevels?: MusicLevelReader): Promise<EditDecisionPlanValidity> {
  let expected: EditDecisionPlan;
  try { expected = structuredClone(plan); }
  catch { return { status: "stale", reason: "Plan cannot be safely inspected." }; }
  const current = await createEditDecisionPlan(request, artifacts, verifySource, briefStore, readMusicLevels);
  if (current.status !== "available") return { status: "stale", reason: current.reason };
  return isDeepStrictEqual(current.plan, expected) ? { status: "current" } : { status: "stale", reason: "Plan inputs, decisions or digest changed." };
}
