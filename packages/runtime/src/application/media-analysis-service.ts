import { identifiedVisualProvider, matchesVisualProvider, validObservations, validVisualPayload, visualDigest, visualMiss } from "./visual-cache.js";
import type {
  AnalysisOutcome,
  AudioAnalysis,
  AudioMeasurement,
  AnalyzerDescriptor,
  MetadataAnalysis,
  MediaContext,
  MediaAnalysisCapability,
  MediaAnalysisStatus,
  MediaIndexEntry,
  MediaIndexQuery,
  MediaSemanticDescription,
  RoughCutPlan,
  RoughCutPlanRequest,
  MediaUnderstanding,
  MediaSourceIdentity,
  NoiseAnalysis,
  NoiseMeasurement,
  SpeechAnalysis,
  SpeechOccurrenceMapping,
  VadCoverageSpan,
  RevisionBoundSpeechAnalysis,
  TimelineSemanticContext,
  TimelineSemanticContextQuery,
  TimelineSemanticObservation,
  TimelineSemanticOccurrenceContext,
  VisualAnalysis,
} from "../domain/media.js";
import { analysisOutcomes, sameAnalyzerDescriptor, sameMediaSourceIdentity } from "../domain/media.js";
import type { EditTransaction } from "../domain/editing.js";
import type { ProjectSnapshot } from "../domain/project.js";
import type { TimeRange } from "../domain/primitives.js";
import { ContextEngine } from "../context/context-engine.js";
import { ProjectService } from "./project-service.js";
import type { RuntimeOptions } from "./runtime-options.js";
import { CapabilityUnavailableError } from "../domain/capabilities.js";
import { explainEmptyPlan } from "../planning/empty-plan.js";
import { mergeRanges } from "../planning/usable-ranges.js";
import { planRoughCut } from "../planning/rough-cut.js";
import { bindSpeechAnalysis } from "../speech/analysis.js";
import { mapSpeechAnalysisToOccurrence } from "../speech/mapping.js";
import { validateAudioAnalysisPayload, validateAudioAnalysisRange } from "../audio/analysis.js";
import { canonicalSnapshotDigest } from "../timeline/snapshot-digest.js";
import { addRationalTimes, parseRational } from "../timeline/rational-time.js";

export interface PostWriteAnalysisRequirements {
  speech?: boolean;
  audio?: boolean;
  noise?: boolean;
  visual?: boolean;
}

export class MediaAnalysisService {
  public constructor(
    private readonly project: ProjectService,
    private readonly context: ContextEngine,
    private readonly options: RuntimeOptions,
  ) {}

  private async editorSource(mediaId: string) {
    const project = await this.project.inspectAnalysisProject();
    const media = findAnalysisMedia(project, mediaId);
    const revision = structuredClone(project.revision);
    const digest = canonicalSnapshotDigest(project);
    const source = sourceIdentityOf(media);
    const validate = async () => {
      const current = await this.project.inspectAnalysisProject();
      if (!sameContextRevision(revision, current.revision)
        || canonicalSnapshotDigest(current) !== digest
        || !sameMediaSourceIdentity(source, sourceIdentityOf(findAnalysisMedia(current, mediaId)))) {
        throw new Error("STALE_CONTEXT: editor target, source or timeline changed during analysis");
      }
    };
    return { project, media, validate };
  }

  public async analyzeSpeech(mediaId: string, range?: TimeRange): Promise<RevisionBoundSpeechAnalysis> {
    if (!this.options.speechAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: speech analysis");
    const { project, media, validate } = await this.editorSource(mediaId);
    const result = await this.analyzeSpeechForProject(project, media, range);
    await validate();
    return result;
  }

  public async analyzeSpeechInProject(mediaId: string, project: ProjectSnapshot, range?: TimeRange): Promise<RevisionBoundSpeechAnalysis> {
    if (!this.options.speechAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: speech analysis");
    return this.analyzeSpeechForProject(project, findAnalysisMedia(project, mediaId), range);
  }

  public async analyzeAudio(mediaId: string, range?: TimeRange): Promise<AudioAnalysis> {
    if (!this.options.audioAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: audio analysis");
    const { project, media, validate } = await this.editorSource(mediaId);
    const result = await this.analyzeAudioForProject(project, media, range);
    await validate();
    return result;
  }

  public async analyzeAudioInProject(mediaId: string, project: ProjectSnapshot, range?: TimeRange): Promise<AudioAnalysis> {
    if (!this.options.audioAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: audio analysis");
    return this.analyzeAudioForProject(project, findAnalysisMedia(project, mediaId), range);
  }

  public async analyzeNoise(mediaId: string, range?: TimeRange): Promise<NoiseAnalysis> {
    if (!this.options.noiseAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: audio noise analysis");
    const project = await this.project.inspectProject();
    const media = findMedia(project, mediaId);
    return this.options.noiseAnalyzer.analyze({ project, media }, range);
  }

  public async measureAudio(mediaId: string, occurrenceId: string): Promise<AudioMeasurement> {
    if (!this.options.audioAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: audio analysis");
    const { project, media, validate } = await this.editorSource(mediaId);
    const clip = project.timeline.clips.find((candidate) => candidate.id === occurrenceId);
    if (!clip) throw new Error(`OCCURRENCE_NOT_FOUND: ${occurrenceId}`);
    if (project.timeline.clips.filter(candidate => candidate.id === occurrenceId).length !== 1) {
      throw new Error("TARGET_MISMATCH: ambiguous audio occurrence");
    }
    if (clip.mediaId !== mediaId) {
      throw new Error(`TARGET_MISMATCH: occurrence ${occurrenceId} does not reference media ${mediaId}`);
    }
    const sourceStart = clip.sourceStartTime ? rationalSeconds(clip.sourceStartTime) : clip.sourceStart ?? 0;
    const duration = clip.durationTime ? rationalSeconds(clip.durationTime) : clip.duration;
    const requestedRange = { start: sourceStart, end: sourceStart + duration };
    const analysis = await this.analyzeAudioForProject(project, media, requestedRange, occurrenceId);
    await validate();
    const measuredRange = analysis.measuredRange ?? requestedRange;
    const analyzedDurationSeconds = analysis.analyzedDurationSeconds ?? measuredRange.end - measuredRange.start;
    if (Math.abs(analyzedDurationSeconds - (measuredRange.end - measuredRange.start)) > 0.000001) {
      throw new Error("ANALYSIS_INVALID: audio measured duration does not match its measured range");
    }
    const signalScope = analysis.signalScope ?? "source";
    const valid = signalScope === "occurrence" && analysis.valid !== false
      && Number.isFinite(analysis.integratedLufs)
      && Number.isFinite(analysis.truePeakDb)
      && Number.isFinite(analysis.silenceMs)
      && Number.isFinite(analyzedDurationSeconds)
      && analyzedDurationSeconds > 0;
    return {
      mediaId,
      occurrenceId,
      signalScope,
      sourceIdentity: sourceIdentityOf(media),
      ...(analysis.sourceTimebase ? { sourceTimebase: structuredClone(analysis.sourceTimebase) } : {}),
      ...(analysis.signalFormat ? { signalFormat: structuredClone(analysis.signalFormat) } : {}),
      requestedRange,
      measuredRange,
      revision: project.revision,
      provider: analysis.provider ?? this.options.audioAnalyzer.descriptor ?? { id: "framekit.audio", provider: "unknown" },
      dialoguePresent: analysis.dialoguePresent
        ?? Boolean(media.speech?.words.some((word) => word.filler !== true)),
      integratedLufs: analysis.integratedLufs,
      truePeakDb: analysis.truePeakDb,
      silenceMs: analysis.silenceMs,
      analyzedDurationSeconds,
      valid,
      ...(signalScope === "source"
        ? { invalidReason: "OCCURRENCE_SIGNAL_UNAVAILABLE" }
        : analysis.invalidReason ? { invalidReason: analysis.invalidReason } : {}),
    };
  }

  public async measureNoise(mediaId: string, occurrenceId: string): Promise<NoiseMeasurement> {
    if (!this.options.noiseAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: audio noise analysis");
    const project = await this.project.inspectProject();
    const clip = project.timeline.clips.find((candidate) => candidate.id === occurrenceId);
    if (!clip) throw new Error(`OCCURRENCE_NOT_FOUND: ${occurrenceId}`);
    if (clip.mediaId !== mediaId) {
      throw new Error(`TARGET_MISMATCH: occurrence ${occurrenceId} does not reference media ${mediaId}`);
    }
    const media = findMedia(project, mediaId);
    const requestedRange = { start: 0, end: clip.duration };
    const analysis = await this.options.noiseAnalyzer.analyze({ project, media }, requestedRange);
    const measuredEnd = analysis.affectedRanges.reduce((end, range) => Math.max(end, range.end), 0);
    const measuredRange = {
      start: 0,
      end: Math.max(analysis.affectedRanges.length > 0 ? measuredEnd : requestedRange.end, 0),
    };
    const valid = analysis.valid !== false
      && Number.isFinite(analysis.noiseFloorDb)
      && Number.isFinite(analysis.recommendedReductionDb)
      && Number.isFinite(analysis.confidence)
      && analysis.confidence >= 0
      && analysis.confidence <= 1
      && analysis.affectedRanges.every((range) => Number.isFinite(range.start)
        && Number.isFinite(range.end) && range.start >= 0 && range.end > range.start);
    return {
      ...structuredClone(analysis),
      mediaId,
      occurrenceId,
      requestedRange,
      measuredRange,
      revision: project.revision,
      provider: this.options.noiseAnalyzer.descriptor ?? { id: "framekit.audio-noise", provider: "unknown" },
      valid,
      ...(analysis.invalidReason ? { invalidReason: analysis.invalidReason } : {}),
    };
  }

  private guardVisualProvider() {
    const analyzer = this.options.visualAnalyzer;
    const descriptor = structuredClone(analyzer?.descriptor);
    return () => {
      if (analyzer !== this.options.visualAnalyzer || JSON.stringify(descriptor) !== JSON.stringify(analyzer?.descriptor)) {
        throw new Error("STALE_CONTEXT: visual analyzer changed during evidence read");
      }
    };
  }

  public async analyzeVisual(mediaId: string, range?: TimeRange): Promise<VisualAnalysis> {
    if (!this.options.visualAnalyzer) throw new Error("CAPABILITY_UNAVAILABLE: visual analysis");
    const project = await this.project.inspectProject();
    const media = findMedia(project, mediaId);
    const result = await this.options.visualAnalyzer.analyze({ project, media }, range);
    if (!validObservations(result, media.duration)) throw new Error("ANALYSIS_INVALID: inconsistent visual observations");
    return result;
  }

  public async understandMedia(mediaId: string): Promise<MediaUnderstanding> {
    const { project, validate } = await this.editorSource(mediaId);
    return this.understandMediaInProject(mediaId, project, true, validate);
  }

  public async understandMediaInProject(
    mediaId: string,
    project: ProjectSnapshot,
    attachToLiveContext = false,
    validateBeforePublish?: () => Promise<void>,
  ): Promise<MediaUnderstanding> {
    const media = findAnalysisMedia(project, mediaId);
    const store = this.options.semanticMediaIndexStore;
    const analyzer = this.options.visualAnalyzer;
    const checkProvider = this.guardVisualProvider();
    const publish = await store?.beginRefresh?.(mediaId);
    const cached = await this.loadCachedUnderstanding(project, media);
    checkProvider();
    if (cached && !cached.refresh.size) {
      await validateBeforePublish?.();
      checkProvider();
      if (attachToLiveContext) this.context.attachMediaUnderstanding(cached.entry);
      return structuredClone(cached.entry);
    }
    if (store && !publish) throw new Error("SEMANTIC_INDEX_UNSUPPORTED: atomic refresh required");
    const retained = cached?.entry;
    const reuse = (capability: MediaAnalysisCapability) => cached && !cached.refresh.has(capability);
    const input = { project, media };
    const [speechResult, audioResult, noiseResult, visualResult, metadataResult] = await Promise.all([
      settle(async () => reuse("speech") ? retained?.speech : this.options.speechAnalyzer ? this.analyzeSpeechForProject(project, media) : undefined),
      settle(async () => {
        if (reuse("audio")) return retained?.audio;
        if (!this.options.audioAnalyzer) return undefined;
        const result = await this.analyzeAudioForProject(project, media);
        if (result.valid === false) {
          throw new Error(`ANALYSIS_INVALID: ${result.invalidReason?.trim() || "audio provider rejected the measurement"}`);
        }
        return result;
      }),
      settle(async () => {
        if (reuse("noise")) return retained?.noise;
        const result = await this.options.noiseAnalyzer?.analyze(input);
        if (result?.valid === false) throw new Error("ANALYSIS_INVALID: noise measurement rejected");
        return result;
      }),
      settle(async () => {
        if (reuse("visual")) return retained?.visual;
        if (!analyzer) return undefined;
        const result = await analyzer.analyze(input);
        if (!validVisualPayload(result, media.duration)) throw new Error("ANALYZER_INVALID_OUTPUT");
        return result;
      }),
      settle(async () => {
        if (reuse("metadata")) return retained?.metadata;
        if (!this.options.metadataAnalyzer) return undefined;
        const result = await this.options.metadataAnalyzer.analyze(input);
        if (!validMetadataResult(result, media.duration)) throw new Error("ANALYZER_INVALID_OUTPUT");
        return result;
      }),
    ]);
    const speech = fulfilledValue(speechResult);
    const audio = fulfilledValue(audioResult);
    const noise = fulfilledValue(noiseResult);
    const visual = fulfilledValue(visualResult);
    const metadata = fulfilledValue(metadataResult);
    const sourceIdentity = sourceIdentityOf(media);
    const understanding: MediaUnderstanding = {
      mediaId: media.mediaId,
      source: media.source,
      sourceIdentity,
      ...(metadata ? { metadata } : {}),
      ...(speech ? { speech } : {}),
      ...(audio ? { audio } : {}),
      ...(noise ? { noise } : {}),
      ...(visual ? { visual } : {}),
      semantic: semanticFromAnalyses(speech, audio, visual, metadata),
      analysis: [
        analysisStatus("speech", this.options.speechAnalyzer, sourceIdentity, Boolean(speech), speech?.observedRange ? [speech.observedRange] : [], failureReason(speechResult),
          !speech?.words.length && !speech?.vadSegments?.some(segment => segment.kind === "speech")),
        analysisStatus("audio", this.options.audioAnalyzer, sourceIdentity, Boolean(audio), audio?.measuredRange ? [audio.measuredRange] : [], failureReason(audioResult)),
        analysisStatus("noise", this.options.noiseAnalyzer, sourceIdentity, Boolean(noise), noise?.affectedRanges, failureReason(noiseResult)),
        analysisStatus("visual", analyzer, sourceIdentity, Boolean(visual),
          visual?.observedRange ? [visual.observedRange] : [], failureReason(visualResult),
          !visual?.scenes.length && !visual?.subjects.length && !visual?.keyframes.length && !visual?.motion),
        analysisStatus("metadata", this.options.metadataAnalyzer, sourceIdentity, Boolean(metadata), metadata?.usableRanges, failureReason(metadataResult),
          !Object.values(metadata ?? {}).some(value => Array.isArray(value) && value.length > 0)),
      ],
      analysisRevision: project.revision,
    };
    const digest = visualDigest(understanding);
    const provenance = understanding.analysis.find(item => item.capability === "visual")?.provenance;
    if (digest && provenance) provenance.visualDigest = digest;
    await validateBeforePublish?.();
    checkProvider();
    await publish?.(understanding);
    checkProvider();
    if (attachToLiveContext) this.context.attachMediaUnderstanding(understanding);
    return structuredClone(understanding);
  }

  public async inspectMedia(mediaId: string): Promise<MediaContext> {
    const project = await this.project.inspectProject();
    return findMedia(project, mediaId);
  }

  public async searchMedia(query: string): Promise<MediaContext[]> {
    return this.project.searchMedia(query);
  }

  public async indexMedia(query: MediaIndexQuery = {}): Promise<MediaIndexEntry[]> {
    const checkProvider = this.guardVisualProvider();
    const project = await this.project.inspectProject();
    const current = await this.indexFromProject(project, query);
    const persisted = await this.persistedIndexEntries(query, project);
    checkProvider();
    return mergeIndexEntries(persisted, current).map(({ visual: _visual, ...entry }) => entry);
  }

  public async planRoughCut(request: RoughCutPlanRequest): Promise<RoughCutPlan> {
    const checkProvider = this.guardVisualProvider();
    const staleIds = new Set<string>();
    const project = await this.project.inspectProject((entry, snapshot) => {
      const accepted = this.forCurrentProviders(entry, snapshot);
      if (accepted.analysis.some(record => record.capability === "visual" && record.outcome === "stale")
        && matchesMediaIndexQuery(entry, request)) staleIds.add(entry.mediaId);
      return accepted;
    });
    const plan = await this.planRoughCutInProject(request, project, staleIds);
    checkProvider();
    return plan;
  }

  public async planRoughCutInProject(request: RoughCutPlanRequest, project: ProjectSnapshot, staleIds = new Set<string>()): Promise<RoughCutPlan> {
    const checkProvider = this.guardVisualProvider();
    const { maxShots: _maxShots, ...query } = request;
    const sources = project.media.map(sourceIdentityOf);
    const byId = new Map(sources.map(source => [source.mediaId, source]));
    const relevant = (await this.options.semanticMediaIndexStore?.list() ?? [])
      .filter(entry => byId.has(entry.sourceIdentity.mediaId));
    // Only matching entries may trigger source validation (which can hash a whole file).
    const matches = (entry: MediaIndexEntry) => matchesMediaIndexQuery(entry, query);
    const attached = this.projectEntries(project);
    const cached = this.reusableEntries(relevant, project);
    const selected = attached.filter(matches);
    const selectedCache = cached.filter(matches);
    const current = await this.validIndexEntries(selected, project);
    const persisted = await this.validIndexEntries(selectedCache, project);
    checkProvider();
    // Failure-only entries inform recovery, but cannot contribute shots.
    const matched = mergeIndexEntries(persisted.filter(entry =>
      entry.analysis.some(record => record.status === "analyzed")), current);
    // Count each rejected source once, even if both attached and persisted evidence expired.
    const expired = (entry: MediaIndexEntry) => entry.analysis.some(record =>
      record.capability === "visual" && record.outcome === "stale");
    const expiredCacheIds = new Set(cached.filter(expired).map(entry => entry.sourceIdentity.mediaId));
    const visualIds = new Set(staleIds);
    const matchedIds = new Set([...selected, ...selectedCache].map(entry => entry.sourceIdentity.mediaId));
    const validated = new Set([...current, ...persisted]);
    for (const entry of [...selected, ...selectedCache]) {
      if (!validated.has(entry)) staleIds.add(entry.sourceIdentity.mediaId);
      if (expired(entry)) visualIds.add(entry.sourceIdentity.mediaId);
    }
    // Only the diagnosis consults previous labels. Invalidated ranges never enter planning.
    for (const entry of relevant) {
      if (!entry.sourceIdentity.sourceDigest?.trim() || !matchesMediaIndexQuery(entry, query)) continue;
      const source = byId.get(entry.sourceIdentity.mediaId);
      if (!source || !sameMediaSourceIdentity(source, entry.sourceIdentity) || !sourceAudioIsReusable(entry)
        || !sourceSpeechIsReusable(entry, entry.analysisRevision, project)) staleIds.add(entry.sourceIdentity.mediaId);
      else if (expiredCacheIds.has(entry.sourceIdentity.mediaId)) visualIds.add(entry.sourceIdentity.mediaId);
    }
    for (const id of visualIds) staleIds.add(id);
    for (const id of staleIds) matchedIds.add(id);
    const sourceCount = byId.size;
    const plan = planRoughCut(matched, project.revision, request, {
      inputCount: sources.length, indexedCount: sourceCount, stale: staleIds.size, noMatch: sourceCount - matchedIds.size,
    });
    if (plan.shots.length) return plan;

    // Bare project entries must not hide a recorded failure on a score tie.
    const diagnosticMatches = mergeIndexEntries(persisted, current.filter(entry =>
      entry.analysisRevision || !persisted.some(saved => sameMediaSourceIdentity(saved.sourceIdentity, entry.sourceIdentity))));
    const indexed = mergeIndexEntries([...cached, ...attached].filter(entry => !matches(entry)), diagnosticMatches);
    plan.diagnostics = explainEmptyPlan(sources, indexed, diagnosticMatches, plan.candidateDiagnostics!, {
      visual: Boolean(this.options.visualAnalyzer), metadata: Boolean(this.options.metadataAnalyzer),
      speech: Boolean(this.options.speechAnalyzer), audio: Boolean(this.options.audioAnalyzer),
      noise: Boolean(this.options.noiseAnalyzer),
    });
    if (visualIds.size) plan.diagnostics.readiness.visual = "stale";
    return plan;
  }

  public async inspectTimelineSemanticContext(
    query: TimelineSemanticContextQuery = {},
  ): Promise<TimelineSemanticContext> {
    const checkProvider = this.guardVisualProvider();
    const project = await this.project.inspectProject();
    const requestedOccurrenceIds = query.occurrenceIds ? new Set(query.occurrenceIds) : undefined;
    const occurrences: TimelineSemanticOccurrenceContext[] = [];
    for (const clip of project.timeline.clips) {
      if (requestedOccurrenceIds && !requestedOccurrenceIds.has(clip.id)) continue;
      const context = await this.inspectTimelineOccurrence(project, clip, query);
      if (context.status === "available" || requestedOccurrenceIds || !query.query) {
        if (!query.query || context.status === "unavailable" || context.observations.length > 0) {
          occurrences.push(context);
        }
      }
    }
    checkProvider();
    return {
      projectId: project.projectId,
      timelineId: project.timeline.id,
      revision: structuredClone(project.revision),
      query: structuredClone(query),
      occurrences,
    };
  }

  private async inspectTimelineOccurrence(
    project: ProjectSnapshot,
    clip: ProjectSnapshot["timeline"]["clips"][number],
    query: TimelineSemanticContextQuery,
  ): Promise<TimelineSemanticOccurrenceContext> {
    if (!clip.mediaId) return unavailableTimelineOccurrence(clip.id, "timeline occurrence has no media binding");
    const media = project.media.find((candidate) => candidate.mediaId === clip.mediaId);
    if (!media) return unavailableTimelineOccurrence(clip.id, `media binding is unavailable: ${clip.mediaId}`, clip.mediaId);
    const sourceStart = clip.sourceStartTime ? rationalSeconds(clip.sourceStartTime) : clip.sourceStart ?? 0;
    const sourceDuration = clip.durationTime ? rationalSeconds(clip.durationTime) : clip.duration;
    const sourceRange: TimeRange = {
      start: sourceStart,
      end: clip.sourceStartTime && clip.durationTime
        ? rationalSeconds(addRationalTimes(clip.sourceStartTime, clip.durationTime))
        : sourceStart + sourceDuration,
      ...(clip.sourceStartTime ? { startTime: structuredClone(clip.sourceStartTime) } : {}),
      durationTime: structuredClone(clip.durationTime),
    };
    if (!Number.isFinite(sourceRange.start) || !Number.isFinite(sourceRange.end) || sourceRange.start < 0 || sourceRange.end <= sourceRange.start) {
      return unavailableTimelineOccurrence(clip.id, "timeline occurrence source range is invalid", clip.mediaId, sourceRange);
    }
    if (media.duration !== undefined && sourceRange.end > media.duration + 0.000001) {
      return unavailableTimelineOccurrence(clip.id, "timeline occurrence source range exceeds media duration", clip.mediaId, sourceRange);
    }

    const sourceIdentity = sourceIdentityOf(media);
    try {
      await this.validateCurrentSource(project, media);
    } catch (error) {
      return unavailableTimelineOccurrence(clip.id, String(error), clip.mediaId, sourceRange, sourceIdentity);
    }
    const persisted = media.sourceDigest?.trim()
      ? await this.options.semanticMediaIndexStore?.load(sourceIdentity) : undefined;
    const evidence = persisted ?? understandingFromMediaContext(media, project.revision);
    const understanding = evidence && this.forCurrentProviders(evidence, project);
    if (!understanding) {
      return unavailableTimelineOccurrence(clip.id, "source-bound semantic index entry is unavailable", clip.mediaId, sourceRange, sourceIdentity);
    }
    const audioEvidence = persisted ? understanding : { ...understanding, analysisRevision: media.analysisRevision };
    if (!analyzedProvidersMatch(understanding, this.options) || !sourceAudioIsReusable(audioEvidence)) {
      return unavailableTimelineOccurrence(clip.id, "cached analyzer provenance is incompatible with current source analysis",
        clip.mediaId, sourceRange, sourceIdentity);
    }
    if ((!query.includeSpeechMappings || !persisted)
      && !sourceSpeechIsReusable(understanding, persisted ? understanding.analysisRevision : media.analysisRevision, project)) {
      return unavailableTimelineOccurrence(clip.id, "cached speech provenance or coverage is incompatible with current source analysis",
        clip.mediaId, sourceRange, sourceIdentity);
    }
    let speechMapping: SpeechOccurrenceMapping | undefined;
    if (query.includeSpeechMappings) {
      try {
        speechMapping = mapTimelineSpeech(understanding, project, media, clip, sourceRange);
      } catch (error) {
        return unavailableTimelineOccurrence(clip.id, String(error), clip.mediaId, sourceRange, sourceIdentity);
      }
    }
    if (!timelineEvidenceCovers(understanding, sourceRange)) {
      return unavailableTimelineOccurrence(clip.id, "source analysis coverage does not include the timeline occurrence",
        clip.mediaId, sourceRange, sourceIdentity);
    }
    const observations = timelineSemanticObservations(understanding, sourceRange);
    const filtered = query.query
      ? observations.filter((observation) => timelineObservationMatches(observation, query.query!))
      : observations;
    return {
      occurrenceId: clip.id,
      status: "available",
      mediaId: clip.mediaId,
      sourceIdentity: structuredClone(understanding.sourceIdentity),
      sourceRange,
      observations: filtered,
      analysis: structuredClone(understanding.analysis),
      analysisRevision: understanding.analysisRevision.id,
      ...(speechMapping ? { speechMapping } : {}),
    };
  }

  private async validateCurrentSource(project: ProjectSnapshot, media: MediaContext): Promise<void> {
    await Promise.all([this.options.speechAnalyzer, this.options.audioAnalyzer, this.options.visualAnalyzer]
      .map((analyzer) => analyzer?.validateSource?.({ project, media })));
  }

  private async loadCachedUnderstanding(
    project: ProjectSnapshot,
    media: MediaContext,
  ): Promise<{ entry: MediaUnderstanding; refresh: Set<MediaAnalysisCapability> } | undefined> {
    const store = this.options.semanticMediaIndexStore;
    if (!store) return undefined;
    // A path, media label, or timeline revision alone cannot prove unchanged bytes.
    if (!media.sourceDigest?.trim()) return undefined;
    const cached = await store.load(sourceIdentityOf(media));
    if (!cached) return undefined;
    const refresh = incompatibleCapabilities(cached, this.options);
    if (cached.noise?.valid === false) refresh.add("noise");
    if (cached.metadata !== undefined && !validMetadataResult(cached.metadata, media.duration)) refresh.add("metadata");
    if (cached.speech && (!coversWholeSource(cached.speech.requestedRange, media.duration)
      || !coversWholeSource(cached.speech.observedRange, media.duration)
      || !sourceSpeechIsReusable(cached, cached.analysisRevision, project))) refresh.add("speech");
    if (cached.audio && (!coversWholeSource(cached.audio.requestedRange, media.duration)
      || !coversWholeSource(cached.audio.measuredRange, media.duration)
      || !sourceAudioIsReusable(cached))) refresh.add("audio");
    try {
      await this.validateCurrentSource(project, media);
    } catch {
      // Fresh analyzer calls report independent source/provider unavailability.
      return undefined;
    }
    const miss = visualMiss(cached, this.options, project.revision);
    if (miss) this.options.onVisualCacheMiss?.(miss);
    const rebound = structuredClone(cached);
    const sourceIdentity = sourceIdentityOf(media);
    rebound.sourceIdentity = sourceIdentity;
    rebound.mediaId = media.mediaId;
    rebound.source = media.source;
    rebound.analysisRevision = structuredClone(project.revision);
    if (rebound.speech) {
      rebound.speech.mediaId = media.mediaId;
      rebound.speech.sourceIdentity = sourceIdentity;
      rebound.speech.revision = structuredClone(project.revision);
    }
    if (rebound.audio) {
      rebound.audio.mediaId = media.mediaId;
      rebound.audio.sourceIdentity = sourceIdentity;
      rebound.audio.revision = structuredClone(project.revision);
    }
    if (miss) refresh.add("visual");
    if (!refresh.size) rebound.semantic = semanticFromAnalyses(rebound.speech, rebound.audio, rebound.visual, rebound.metadata);
    return { entry: rebound, refresh };
  }

  public async validateAttachment(entry: MediaUnderstanding, project: ProjectSnapshot): Promise<MediaUnderstanding> {
    const checkProvider = this.guardVisualProvider();
    const result = this.forCurrentProviders(entry, project);
    if (result.visual && this.options.visualAnalyzer?.validateSource) {
      try {
        await this.options.visualAnalyzer.validateSource({ project, media: { ...entry.sourceIdentity } });
      } catch {
        // The snapshot can still carry the old digest after a file is replaced in place.
        this.options.onVisualCacheMiss?.("source-mismatch");
        return {
          mediaId: entry.mediaId, source: entry.source, sourceIdentity: structuredClone(entry.sourceIdentity),
          analysisRevision: structuredClone(entry.analysisRevision), analysis: [], semantic: emptySemanticDescription(),
        };
      }
    }
    checkProvider();
    return result;
  }

  private forCurrentProviders(entry: MediaUnderstanding, project: ProjectSnapshot): MediaUnderstanding {
    const miss = visualMiss(entry, this.options, project.revision);
    if (miss) this.options.onVisualCacheMiss?.(miss);
    const result = structuredClone(entry);
    if (miss) {
      delete result.visual;
      // Preserve only the outcome, never invalidated observations, provider details or error text.
      const visual = result.analysis.find(item => item.capability === "visual");
      result.analysis = result.analysis.filter(item => item.capability !== "visual");
      if (visual) {
        const providerChanged = miss === "identity-mismatch" && identifiedVisualProvider(visual.provenance?.analyzer);
        const diagnosticOnly = visual.outcome === "successful_empty" || visual.outcome === "partial";
        const outcome = visual.status !== "analyzed" || (diagnosticOnly && !providerChanged)
          ? visual.outcome : "stale";
        result.analysis.push({ capability: "visual", status: "unavailable",
          outcome: outcome && analysisOutcomes.includes(outcome) ? outcome : "failed" });
      }
    }
    result.semantic = semanticFromAnalyses(result.speech, result.audio, result.visual, result.metadata);
    return result;
  }

  private async persistedIndexEntries(query: MediaIndexQuery, project: ProjectSnapshot): Promise<MediaIndexEntry[]> {
    const entries = await this.options.semanticMediaIndexStore?.list() ?? [];
    return this.validIndexEntries(this.reusableEntries(entries, project)
      .filter(entry => entry.analysis.some(record => record.status === "analyzed"))
      .filter(entry => matchesMediaIndexQuery(entry, query)), project);
  }

  private reusableEntries(entries: MediaUnderstanding[], project: ProjectSnapshot): MediaIndexEntry[] {
    return entries
      .filter((entry) => entry.sourceIdentity.sourceDigest?.trim() && sourceAudioIsReusable(entry)
        && sourceSpeechIsReusable(entry, entry.analysisRevision, project))
      .filter(entry => {
        const current = project.media.find(media => media.mediaId === entry.mediaId);
        if (!current || sameMediaSourceIdentity(entry.sourceIdentity, sourceIdentityOf(current))) return true;
        this.options.onVisualCacheMiss?.("source-mismatch");
        return false;
      })
      .map(entry => this.forCurrentProviders(entry, project))
      .map(entry => {
        const indexed = understandingToIndexEntry(entry);
        if (!indexed.analysis.some(record => record.status === "analyzed")) indexed.semantic = emptySemanticDescription();
        return indexed;
      });
  }

  private async validIndexEntries(entries: MediaIndexEntry[], project: ProjectSnapshot): Promise<MediaIndexEntry[]> {
    const valid: MediaIndexEntry[] = [];
    for (const entry of entries) {
      if (!analyzedProvidersMatch(entry, this.options)
        || !sourceAudioIsReusable(entry) || !sourceSpeechIsReusable(entry, entry.analysisRevision, project)) continue;
      try {
        await this.validateCurrentSource(project, { ...entry.sourceIdentity });
        valid.push(entry);
      } catch {
        // Read-only semantic indexing must not return evidence for replaced/offline bytes.
      }
    }
    return valid;
  }

  private async indexFromProject(project: ProjectSnapshot, query: MediaIndexQuery): Promise<MediaIndexEntry[]> {
    return this.validIndexEntries(this.projectEntries(project).filter(entry => matchesMediaIndexQuery(entry, query)), project);
  }

  private projectEntries(project: ProjectSnapshot): MediaIndexEntry[] {
    return project.media
      .map(media => {
        const semantic = media.semantic;
        const derived = semantic?.scenes.length || semantic?.subjects.length || semantic?.motion
          || semantic?.usableRanges.length;
        if (!media.visual && !derived && !media.analysis?.some(record => record.capability === "visual")) return media;
        const evidence = understandingFromMediaContext(media, project.revision)!;
        // Raw editor inputs are not analyzed evidence for other capabilities.
        for (const capability of ["speech", "audio", "metadata"] as const) {
          if (!evidence.analysis.some(item => item.capability === capability && item.status === "analyzed")) {
            delete evidence[capability];
          }
        }
        const entry = this.forCurrentProviders(evidence, project);
        if (!media.analysis && semantic?.transcript) entry.semantic.transcript = semantic.transcript;
        return { ...media, visual: entry.visual, semantic: entry.semantic, analysis: entry.analysis };
      })
      .map((media) => ({
        sourceIdentity: sourceIdentityOf(media),
        semantic: media.semantic ?? emptySemanticDescription(),
        analysis: media.analysis ?? [
          analysisStatus("speech", this.options.speechAnalyzer, sourceIdentityOf(media), false),
          analysisStatus("audio", this.options.audioAnalyzer, sourceIdentityOf(media), false),
          analysisStatus("noise", this.options.noiseAnalyzer, sourceIdentityOf(media), false),
          analysisStatus("visual", this.options.visualAnalyzer, sourceIdentityOf(media), false),
          analysisStatus("metadata", this.options.metadataAnalyzer, sourceIdentityOf(media), false),
        ],
        ...(media.analysis?.some(record => record.capability === "visual" && record.status === "analyzed") && media.visual
          ? { visual: { scenes: media.visual.scenes, subjects: media.visual.subjects } } : {}),
        ...(media.analysis?.some((record) => record.capability === "speech" && record.status === "analyzed") && media.speech
          ? { speech: structuredClone(media.speech) }
          : {}),
        ...(media.analysis?.some((record) => record.capability === "audio" && record.status === "analyzed") && media.audio
          ? { audio: structuredClone(media.audio) }
          : {}),
        ...(media.analysisRevision ? { analysisRevision: media.analysisRevision } : {}),
      }));
  }

  public async reanalyzeAffectedRanges(
    transaction: EditTransaction,
    requirements: PostWriteAnalysisRequirements,
  ): Promise<ProjectSnapshot> {
    const affectedMediaRanges = transaction.diff.affectedRanges.flatMap((range) =>
      transaction.attemptedAfter.timeline.clips.flatMap((clip) => {
        const intersectionStart = Math.max(range.start, clip.start);
        const intersectionEnd = Math.min(range.end, clip.start + clip.duration);
        if (!clip.mediaId || intersectionStart >= intersectionEnd) return [];
        const sourceStart = clip.sourceStart ?? 0;
        return [{
          mediaId: clip.mediaId,
          range: {
            start: sourceStart + intersectionStart - clip.start,
            end: sourceStart + intersectionEnd - clip.start,
          },
        }];
      }),
    );
    const mediaIds = new Set(affectedMediaRanges.map(({ mediaId }) => mediaId));
    if (mediaIds.size === 0) return transaction.attemptedAfter;
    const next = structuredClone(transaction.attemptedAfter);
    for (const mediaId of mediaIds) {
      const media = next.media.find((candidate) => candidate.mediaId === mediaId);
      if (!media) continue;
      const ranges = mergeRanges(affectedMediaRanges
        .filter((affected) => affected.mediaId === mediaId)
        .map((affected) => affected.range));
      const input = { project: next, media };
      if (requirements.speech && this.options.speechAnalyzer) {
        const analyses = await Promise.all(ranges.map(async (range) => bindSpeechAnalysis(
          await this.options.speechAnalyzer!.analyze(input, range),
          { input, range, provider: this.options.speechAnalyzer!.descriptor },
        )));
        const latest = analyses[analyses.length - 1];
        if (latest) {
          media.speech = mergeSpeechAnalyses(media.speech, analyses, ranges, {
            input,
            provider: this.options.speechAnalyzer!.descriptor,
          });
        }
      }
      if (requirements.audio && this.options.audioAnalyzer) {
        const analyses = await Promise.all(ranges.map((range) => this.analyzeAudioForProject(next, media, range)));
        if (analyses[analyses.length - 1]) media.audio = analyses[analyses.length - 1];
      }
      if (requirements.noise && this.options.noiseAnalyzer) {
        const analyses = await Promise.all(ranges.map((range) => this.options.noiseAnalyzer!.analyze(input, range)));
        if (analyses[analyses.length - 1]) media.noise = analyses[analyses.length - 1];
      }
      if (requirements.visual && this.options.visualAnalyzer) {
        const analyses = await Promise.all(ranges.map((range) => this.options.visualAnalyzer!.analyze(input, range)));
        media.visual = {
          scenes: analyses.flatMap((analysis) => analysis.scenes),
          subjects: analyses.flatMap((analysis) => analysis.subjects),
          keyframes: analyses.flatMap((analysis) => analysis.keyframes),
          motion: analyses[analyses.length - 1]?.motion,
        };
      }
      if ((requirements.speech && this.options.speechAnalyzer)
        || (requirements.audio && this.options.audioAnalyzer)
        || (requirements.noise && this.options.noiseAnalyzer)
        || (requirements.visual && this.options.visualAnalyzer)) {
        for (const candidate of next.media) {
          if (candidate.mediaId === mediaId) candidate.analysisRevision = next.revision.id;
        }
      }
    }
    return next;
  }

  private async analyzeSpeechForProject(
    project: ProjectSnapshot,
    media: MediaContext,
    range?: TimeRange,
  ): Promise<RevisionBoundSpeechAnalysis> {
    const analyzer = this.options.speechAnalyzer;
    if (!analyzer) throw new Error("CAPABILITY_UNAVAILABLE: speech analysis");
    const input = { project, media };
    const analysis = await analyzer.analyze(input, range);
    return bindSpeechAnalysis(analysis, {
      input,
      range,
      provider: analyzer.descriptor,
    });
  }

  private async analyzeAudioForProject(
    project: ProjectSnapshot,
    media: MediaContext,
    range?: TimeRange,
    occurrenceId?: string,
  ): Promise<AudioAnalysis> {
    const analyzer = this.options.audioAnalyzer;
    if (!analyzer) throw new Error("CAPABILITY_UNAVAILABLE: audio analysis");
    const requestedRange = range ?? (media.duration === undefined ? undefined : { start: 0, end: media.duration });
    validateRequestedAudioRange(requestedRange, media.duration, "requested audio range");
    const analysis = await analyzer.analyze({ project, media, ...(occurrenceId ? { occurrenceId } : {}) }, requestedRange);
    validateAudioAnalysisPayload(analysis);
    validateAudioProvenance(analysis, {
      media,
      mediaId: media.mediaId,
      project,
      provider: analyzer.descriptor,
      requestedRange,
      occurrenceId,
    });
    const measuredRange = analysis.measuredRange ?? (requestedRange ? structuredClone(requestedRange) : undefined);
    if (measuredRange && requestedRange) validateAudioRange(measuredRange, requestedRange, "measured audio range");
    if (measuredRange) validateRequestedAudioRange(measuredRange, media.duration, "measured audio source range");
    const analyzedDurationSeconds = measuredRange
      ? analysis.analyzedDurationSeconds ?? measuredRange.end - measuredRange.start
      : analysis.analyzedDurationSeconds;
    if (measuredRange && analyzedDurationSeconds !== undefined
      && Math.abs(analyzedDurationSeconds - (measuredRange.end - measuredRange.start)) > 0.000001) {
      throw new Error("ANALYSIS_INVALID: audio measured duration does not match its measured range");
    }
    return {
      ...structuredClone(analysis),
      coverageProvenance: analysis.measuredRange === undefined || analysis.coverageProvenance === "inferred" ? "inferred" : "provider",
      signalScope: analysis.signalScope ?? "source",
      schemaVersion: 1,
      mediaId: media.mediaId,
      sourceIdentity: sourceIdentityOf(media),
      ...(requestedRange ? { requestedRange: structuredClone(requestedRange) } : {}),
      ...(measuredRange ? { measuredRange: structuredClone(measuredRange) } : {}),
      revision: structuredClone(project.revision),
      provider: analysis.provider ?? analyzer.descriptor ?? { id: "framekit.audio", provider: "unknown" },
      ...(analyzedDurationSeconds !== undefined ? { analyzedDurationSeconds } : {}),
    };
  }
}

function sourceIdentityOf(media: MediaContext): MediaSourceIdentity {
  return {
    mediaId: media.mediaId,
    source: media.source,
    ...(media.sourceDigest ? { sourceDigest: media.sourceDigest } : {}),
    ...(media.mediaKind ? { mediaKind: media.mediaKind } : {}),
    ...(media.duration !== undefined ? { duration: media.duration } : {}),
  };
}

function mergeSpeechAnalyses(
  previous: SpeechAnalysis | undefined,
  analyses: RevisionBoundSpeechAnalysis[],
  updatedRanges: TimeRange[],
  context: Parameters<typeof bindSpeechAnalysis>[1],
): RevisionBoundSpeechAnalysis {
  const latest = analyses[analyses.length - 1];
  if (!latest) throw new Error("ANALYSIS_INVALID: speech reanalysis returned no results");
  if (analyses.some((analysis) => !sameDescriptor(analysis.provider, latest.provider))) {
    throw new Error("ANALYSIS_INVALID: speech evidence providers cannot be combined");
  }
  if (analyses.some((analysis) => !sameRational(analysis.sourceTimebase, latest.sourceTimebase))) {
    throw new Error("ANALYSIS_INVALID: speech evidence timebases cannot be combined");
  }
  if (previous?.provider && !sameDescriptor(previous.provider, latest.provider)) {
    throw new Error("ANALYSIS_INVALID: speech evidence providers cannot be combined");
  }
  if (previous?.sourceTimebase && !sameRational(previous.sourceTimebase, latest.sourceTimebase)) {
    throw new Error("ANALYSIS_INVALID: speech evidence timebases cannot be combined");
  }

  const requestedRange = encompassingRange([
    ...(previous?.requestedRange ? [previous.requestedRange] : []),
    ...analyses.map((analysis) => analysis.requestedRange),
  ]);
  const observedRanges = mergeRanges([
    ...(previous?.observedRange ? subtractObservedRanges(previous.observedRange, updatedRanges) : []),
    ...analyses.map((analysis) => analysis.observedRange),
  ]);
  if (observedRanges.length !== 1) {
    throw new Error("ANALYSIS_INVALID: speech observation coverage has gaps");
  }
  const observedRange = observedRanges[0]!;
  const words = mergeSpeechEvidence(
    previous?.words,
    analyses.map((analysis) => analysis.words),
    updatedRanges,
  );
  const vadCoverage = [
    ...speechVadCoverage(previous).flatMap((span) => subtractVadCoverage(span, updatedRanges)),
    ...analyses.flatMap((analysis) => speechVadCoverage(analysis)),
  ].sort((left, right) => left.start - right.start || left.end - right.end);
  let vadCursor = observedRange.start;
  const completeVad = vadCoverage.length > 0 && vadCoverage.every((span) => {
    if (span.status !== "available" || span.start !== vadCursor) return false;
    vadCursor = span.end;
    return true;
  }) && vadCursor === observedRange.end;
  const vadSegments = completeVad
    ? vadCoverage.flatMap((span) => span.status === "available" ? span.segments : [])
    : undefined;
  const hasSilence = previous?.silenceSegments !== undefined || analyses.some((analysis) => analysis.silenceSegments !== undefined);
  const silenceSegments = hasSilence
    ? mergeSpeechEvidence(previous?.silenceSegments, analyses.map((analysis) => analysis.silenceSegments ?? []), updatedRanges)
    : undefined;
  const hasProtected = previous?.protectedSegments !== undefined || analyses.some((analysis) => analysis.protectedSegments !== undefined);
  const protectedSegments = hasProtected
    ? mergeSpeechEvidence(previous?.protectedSegments, analyses.map((analysis) => analysis.protectedSegments ?? []), updatedRanges)
    : undefined;

  const { vadSegments: _segments, vadUnavailableReason: _reason, vadCoverage: _coverage, capability: _capability, ...latestWithoutVad } = latest;
  return bindSpeechAnalysis({
    ...latestWithoutVad,
    sourceTimebaseProvenance: (!previous || previous.sourceTimebaseProvenance === "provider")
      && analyses.every((item) => item.sourceTimebaseProvenance === "provider") ? "provider" : "inferred",
    coverageProvenance: (!previous || previous.coverageProvenance === "provider") && analyses.every((item) => item.coverageProvenance === "provider") ? "provider" : "inferred",
    requestedRange,
    observedRange,
    capability: completeVad ? "transcription-plus-vad" : "transcription-only",
    words,
    ...(vadSegments ? { vadSegments } : {}),
    ...(vadCoverage.length ? { vadCoverage } : {}),
    ...(!completeVad ? { vadUnavailableReason: "VAD_INCOMPLETE_COVERAGE" } : {}),
    ...(silenceSegments ? { silenceSegments } : {}),
    ...(protectedSegments ? { protectedSegments } : {}),
  }, context);
}

function speechVadCoverage(analysis: SpeechAnalysis | undefined): VadCoverageSpan[] {
  if (!analysis) return [];
  if (analysis.vadCoverage !== undefined) return structuredClone(analysis.vadCoverage);
  if (!analysis.observedRange) {
    if (analysis.vadSegments !== undefined || analysis.vadUnavailableReason !== undefined) {
      throw new Error("ANALYSIS_INVALID: cannot combine VAD without an observed range");
    }
    return [];
  }
  const { start, end } = analysis.observedRange;
  return analysis.vadSegments !== undefined
    ? [{ start, end, status: "available", segments: structuredClone(analysis.vadSegments) }]
    : [{ start, end, status: "unavailable", reason: analysis.vadUnavailableReason ?? "VAD_NOT_REPORTED" }];
}

function subtractObservedRanges(observed: TimeRange, updatedRanges: TimeRange[]): TimeRange[] {
  let ranges: TimeRange[] = [{ start: observed.start, end: observed.end }];
  for (const update of updatedRanges) {
    ranges = ranges.flatMap((range) => {
      if (!rangesOverlap(range, update)) return [range];
      return [
        ...(range.start < update.start ? [{ start: range.start, end: Math.min(range.end, update.start) }] : []),
        ...(range.end > update.end ? [{ start: Math.max(range.start, update.end), end: range.end }] : []),
      ];
    });
  }
  return ranges;
}

function subtractVadCoverage(span: VadCoverageSpan, updatedRanges: TimeRange[]): VadCoverageSpan[] {
  const ranges = subtractObservedRanges(span, updatedRanges);
  return ranges.map((range) => span.status === "unavailable"
    ? { ...range, status: "unavailable" as const, reason: span.reason }
    : { ...range, status: "available" as const, segments: span.segments.flatMap((segment) => {
      const start = Math.max(segment.start, range.start), end = Math.min(segment.end, range.end);
      return start < end ? [{ ...segment, start, end }] : [];
    }) });
}

function mergeSpeechEvidence<T extends { start: number; end: number }>(
  previous: T[] | undefined,
  fresh: T[][],
  updatedRanges: TimeRange[],
): T[] {
  return [
    ...(previous ?? []).filter((evidence) => !updatedRanges.some((range) => rangesOverlap(evidence, range))),
    ...fresh.flat(),
  ].sort((left, right) => left.start - right.start || left.end - right.end);
}

function rangesOverlap(left: { start: number; end: number }, right: TimeRange): boolean {
  return left.end > right.start && left.start < right.end;
}

function encompassingRange(ranges: TimeRange[]): TimeRange {
  if (ranges.length === 0) throw new Error("ANALYSIS_INVALID: speech evidence needs a range");
  return {
    start: Math.min(...ranges.map((range) => range.start)),
    end: Math.max(...ranges.map((range) => range.end)),
  };
}

function sameDescriptor(left: AnalyzerDescriptor, right: AnalyzerDescriptor): boolean {
  return sameAnalyzerDescriptor(left, right);
}

function sameRational(left: { value: string; timescale: string }, right: { value: string; timescale: string }): boolean {
  const leftParts = parseRational(left, "ANALYSIS_INVALID");
  const rightParts = parseRational(right, "ANALYSIS_INVALID");
  return leftParts.value * rightParts.timescale === rightParts.value * leftParts.timescale;
}

function validInterval(start: number, end: number, duration = Infinity): boolean {
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start < end && end <= duration;
}

function validMetadataResult(metadata: MetadataAnalysis, duration?: number): boolean {
  return metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
    && [metadata.subjects, metadata.scenes, metadata.environments, metadata.timeOfDay, metadata.moods]
      .every(tags => tags === undefined || (Array.isArray(tags)
        && tags.every(tag => tag && typeof tag.value === "string" && Number.isFinite(tag.confidence))))
    && (metadata.usableRanges === undefined || (Array.isArray(metadata.usableRanges)
      && metadata.usableRanges.every(range => range && validInterval(range.start, range.end, duration))))
    && (metadata.confidence === undefined || Number.isFinite(metadata.confidence));
}

function semanticFromAnalyses(
  speech: SpeechAnalysis | undefined,
  audio: AudioAnalysis | undefined,
  visual: VisualAnalysis | undefined,
  metadata: MetadataAnalysis | undefined,
): MediaSemanticDescription {
  const usableRanges = mergeRanges([
    ...(metadata?.usableRanges ?? []),
    ...(visual?.scenes ?? []).map(({ start, end, startTime, durationTime }) =>
      ({ start, end, ...(startTime && durationTime ? { startTime, durationTime } : {}) })),
    ...(visual?.subjects ?? []).flatMap(({ start, end }) =>
      start !== undefined && end !== undefined && end > start ? [{ start, end }] : []),
    ...(speech?.vadSegments ?? []).filter((segment) => segment.kind === "speech").map((segment) => ({ start: segment.start, end: segment.end })),
  ]);
  return {
    subjects: [
      ...(visual?.subjects ?? []).map((subject) => ({ value: subject.label, confidence: subject.confidence })),
      ...(metadata?.subjects ?? []),
    ],
    scenes: [
      ...(visual?.scenes ?? []).flatMap((scene) => scene.label ? [{ value: scene.label, confidence: scene.confidence ?? 1 }] : []),
      ...(metadata?.scenes ?? []),
    ],
    environments: metadata?.environments ? structuredClone(metadata.environments) : [],
    timeOfDay: metadata?.timeOfDay ? structuredClone(metadata.timeOfDay) : [],
    moods: metadata?.moods ? structuredClone(metadata.moods) : [],
    ...(visual?.motion ? { motion: structuredClone(visual.motion) } : {}),
    usableRanges,
    ...(speech ? { transcript: speech.words.map((word) => word.text).join(" ") } : {}),
    ...(audio ? {
      audio: {
        present: true,
        integratedLufs: audio.integratedLufs,
        truePeakDb: audio.truePeakDb,
        silenceMs: audio.silenceMs,
      },
    } : {}),
  };
}

function understandingFromMediaContext(
  media: MediaContext,
  revision: ProjectSnapshot["revision"],
): MediaUnderstanding | undefined {
  if (!media.semantic && !media.analysis && !media.speech && !media.visual && !media.metadata) return undefined;
  const sourceIdentity = sourceIdentityOf(media);
  return {
    mediaId: media.mediaId,
    source: media.source,
    sourceIdentity,
    ...(media.metadata ? { metadata: structuredClone(media.metadata) } : {}),
    ...(media.speech ? { speech: structuredClone(media.speech) } : {}),
    ...(media.audio ? { audio: structuredClone(media.audio) } : {}),
    ...(media.noise ? { noise: structuredClone(media.noise) } : {}),
    ...(media.visual ? { visual: structuredClone(media.visual) } : {}),
    semantic: structuredClone(media.semantic ?? emptySemanticDescription()),
    analysis: structuredClone(media.analysis ?? []),
    analysisRevision: media.speech?.revision && media.speech.revision.id === media.analysisRevision
      ? structuredClone(media.speech.revision) : {
      id: media.analysisRevision ?? revision.id,
      sequence: revision.sequence,
      timestamp: revision.timestamp,
    },
  };
}

function mapTimelineSpeech(
  understanding: MediaUnderstanding,
  project: ProjectSnapshot,
  media: MediaContext,
  clip: ProjectSnapshot["timeline"]["clips"][number],
  sourceRange: TimeRange,
): SpeechOccurrenceMapping {
  const speech = understanding.speech;
  const provenance = understanding.analysis.find((entry) => entry.capability === "speech" && entry.status === "analyzed")?.provenance;
  if (!speech || !provenance) {
    throw new Error("CAPABILITY_UNAVAILABLE: source-bound speech analysis is required for occurrence mapping");
  }
  const sourceIdentity = sourceIdentityOf(media);
  if (!sameMediaSourceIdentity(understanding.sourceIdentity, sourceIdentity)
    || !sameMediaSourceIdentity(provenance.source, sourceIdentity)) {
    throw new Error("ANALYSIS_INVALID: cached speech provenance does not match the current source");
  }
  if (!speech.sourceTimebase || !speech.observedRange) {
    throw new Error("ANALYSIS_INVALID: occurrence mapping requires declared speech clock and observed coverage");
  }
  const sourceStartTime = clip.sourceStartTime
    ?? (clip.sourceStart === undefined || clip.sourceStart === 0 ? { value: "0", timescale: "1" } : undefined);
  if (!sourceStartTime || !clip.startTime || !clip.durationTime || !project.timeline.frameDuration) {
    throw new Error("AMBIGUOUS_MAPPING: occurrence mapping requires exact source and sequence timing");
  }
  // Validate the original record before rebinding reusable source evidence.
  const bound = bindSpeechAnalysis(speech, {
    input: { project: { ...project, revision: understanding.analysisRevision }, media },
    provider: provenance.analyzer,
  });
  const start = rationalSeconds(clip.startTime);
  return mapSpeechAnalysisToOccurrence({ ...bound, revision: structuredClone(project.revision) }, {
    occurrenceId: clip.id,
    mediaId: media.mediaId,
    revision: project.revision,
    sourceRange: { ...sourceRange, startTime: sourceStartTime },
    sequenceRange: {
      start, end: rationalSeconds(addRationalTimes(clip.startTime, clip.durationTime)),
      startTime: clip.startTime, durationTime: clip.durationTime,
    },
  }, { sequenceFrameDuration: project.timeline.frameDuration });
}

function timelineSemanticObservations(
  understanding: MediaUnderstanding,
  sourceRange: TimeRange,
): TimelineSemanticObservation[] {
  const observations: TimelineSemanticObservation[] = [];
  const analyzerFor = (capability: TimelineSemanticObservation["capability"]): AnalyzerDescriptor | undefined =>
    understanding.analysis.find((status) => status.capability === capability)?.provenance?.analyzer;
  for (const word of understanding.speech?.words ?? []) {
    const range = intersectTimeRanges({ start: word.start, end: word.end }, sourceRange);
    if (!range) continue;
    observations.push({
      capability: "speech",
      range,
      text: word.text,
      confidence: word.confidence,
      ...(analyzerFor("speech") ? { analyzer: structuredClone(analyzerFor("speech")) } : {}),
    });
  }
  for (const scene of understanding.visual?.scenes ?? []) {
    const range = intersectTimeRanges({ start: scene.start, end: scene.end }, sourceRange);
    if (!range) continue;
    observations.push({
      capability: "visual",
      range,
      ...(scene.label ? { label: scene.label } : {}),
      ...(scene.confidence !== undefined ? { confidence: scene.confidence } : {}),
      ...(analyzerFor("visual") ? { analyzer: structuredClone(analyzerFor("visual")) } : {}),
    });
  }
  for (const subject of understanding.visual?.subjects ?? []) {
    const range = intersectTimeRanges({
      start: subject.start ?? sourceRange.start,
      end: subject.end ?? sourceRange.end,
    }, sourceRange);
    if (!range) continue;
    observations.push({
      capability: "visual",
      range,
      label: subject.label,
      confidence: subject.confidence,
      ...(analyzerFor("visual") ? { analyzer: structuredClone(analyzerFor("visual")) } : {}),
    });
  }
  for (const range of understanding.metadata?.usableRanges ?? []) {
    const clipped = intersectTimeRanges(range, sourceRange);
    if (!clipped) continue;
    observations.push({
      capability: "metadata",
      range: clipped,
      ...(analyzerFor("metadata") ? { analyzer: structuredClone(analyzerFor("metadata")) } : {}),
    });
  }
  return observations.sort((left, right) => left.range.start - right.range.start
    || left.range.end - right.range.end
    || left.capability.localeCompare(right.capability)
    || (left.text ?? left.label ?? "").localeCompare(right.text ?? right.label ?? ""));
}

function intersectTimeRanges(left: TimeRange, right: TimeRange): TimeRange | undefined {
  const start = Math.max(left.start, right.start);
  const end = Math.min(left.end, right.end);
  return start < end ? { start, end } : undefined;
}

function timelineObservationMatches(observation: TimelineSemanticObservation, query: string): boolean {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return true;
  return [observation.text, observation.label]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.toLocaleLowerCase().includes(normalized));
}

function unavailableTimelineOccurrence(
  occurrenceId: string,
  reason: string,
  mediaId?: string,
  sourceRange?: TimeRange,
  sourceIdentity?: MediaSourceIdentity,
): TimelineSemanticOccurrenceContext {
  return {
    occurrenceId,
    status: "unavailable",
    ...(mediaId ? { mediaId } : {}),
    ...(sourceIdentity ? { sourceIdentity: structuredClone(sourceIdentity) } : {}),
    ...(sourceRange ? { sourceRange: structuredClone(sourceRange) } : {}),
    reason,
    observations: [],
    analysis: [],
  };
}

function rationalSeconds(time: { value: string; timescale: string }): number {
  const parsed = parseRational(time, "TIMELINE_SEMANTIC_CONTEXT_INVALID");
  const seconds = Number(parsed.value) / Number(parsed.timescale);
  if (!Number.isFinite(seconds)) throw new Error("TIMELINE_SEMANTIC_CONTEXT_INVALID: rational time is outside supported range");
  return seconds;
}

function understandingToIndexEntry(understanding: MediaUnderstanding): MediaIndexEntry {
  return {
    sourceIdentity: structuredClone(understanding.sourceIdentity),
    semantic: structuredClone(understanding.semantic),
    analysis: structuredClone(understanding.analysis),
    ...(understanding.visual ? { visual: { scenes: understanding.visual.scenes, subjects: understanding.visual.subjects } } : {}),
    ...(understanding.speech ? { speech: structuredClone(understanding.speech) } : {}),
    ...(understanding.audio ? { audio: structuredClone(understanding.audio) } : {}),
    analysisRevision: understanding.analysisRevision.id,
  };
}

function mergeIndexEntries(
  persisted: MediaIndexEntry[],
  current: MediaIndexEntry[],
): MediaIndexEntry[] {
  const merged = new Map<string, MediaIndexEntry>();
  for (const entry of [...persisted, ...current]) {
    const key = JSON.stringify(entry.sourceIdentity);
    const previous = merged.get(key);
    if (!previous || indexEntryScore(entry) >= indexEntryScore(previous)) merged.set(key, structuredClone(entry));
  }
  return [...merged.values()].sort((left, right) => left.sourceIdentity.mediaId.localeCompare(right.sourceIdentity.mediaId));
}

function indexEntryScore(entry: MediaIndexEntry): number {
  return entry.analysis.filter((record) => record.status === "analyzed").length
    + entry.semantic.usableRanges.length
    + (entry.semantic.transcript?.trim() ? 1 : 0);
}

type SourceAudioEvidence = Pick<MediaUnderstanding, "audio" | "sourceIdentity" | "analysis"> & {
  analysisRevision?: MediaUnderstanding["analysisRevision"] | string;
};

function sourceAudioIsReusable(evidence: SourceAudioEvidence): boolean {
  const audio = evidence.audio;
  if (audio === undefined) return true;
  try {
    validateAudioAnalysisPayload(audio);
    if ((audio.signalScope ?? "source") !== "source" || audio.valid === false) return false;
    const provenance = evidence.analysis.find((entry) => entry.capability === "audio" && entry.status === "analyzed")?.provenance;
    if (!provenance || !sameMediaSourceIdentity(provenance.source, evidence.sourceIdentity)) return false;
    if (audio.mediaId !== undefined && audio.mediaId !== evidence.sourceIdentity.mediaId) return false;
    if (audio.sourceIdentity !== undefined && !sameMediaSourceIdentity(audio.sourceIdentity, evidence.sourceIdentity)) return false;
    if (audio.provider !== undefined && !sameDescriptor(audio.provider, provenance.analyzer)) return false;
    if (audio.revision !== undefined) {
      const revision = evidence.analysisRevision;
      if (!revision || (typeof revision === "string"
        ? audio.revision.id !== revision
        : !sameContextRevision(audio.revision, revision))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sourceSpeechIsReusable(
  evidence: Pick<MediaUnderstanding, "speech" | "sourceIdentity" | "analysis">,
  revision: MediaUnderstanding["analysisRevision"] | string | undefined,
  project: ProjectSnapshot,
): boolean {
  const speech = evidence.speech;
  if (!speech) return true;
  const provenance = evidence.analysis.find((entry) => entry.capability === "speech" && entry.status === "analyzed")?.provenance;
  if (!provenance || !sameMediaSourceIdentity(provenance.source, evidence.sourceIdentity)) return false;
  if (speech.mediaId !== undefined && speech.mediaId !== evidence.sourceIdentity.mediaId) return false;
  if (speech.sourceIdentity !== undefined && !sameMediaSourceIdentity(speech.sourceIdentity, evidence.sourceIdentity)) return false;
  if (speech.provider !== undefined && !sameDescriptor(speech.provider, provenance.analyzer)) return false;
  if (speech.revision !== undefined && (!revision || (typeof revision === "string"
    ? speech.revision.id !== revision : !sameContextRevision(speech.revision, revision)))) return false;
  try {
    const analysisRevision = typeof revision === "object" ? revision : speech.revision ?? project.revision;
    bindSpeechAnalysis(speech, {
      input: { project: { ...project, revision: analysisRevision }, media: evidence.sourceIdentity },
      provider: provenance.analyzer,
    });
  } catch {
    return false;
  }
  return true;
}

function timelineEvidenceCovers(understanding: MediaUnderstanding, range: TimeRange): boolean {
  const covers = (candidate: TimeRange | undefined) => Boolean(candidate
    && Number.isFinite(candidate.start) && Number.isFinite(candidate.end)
    && candidate.start <= range.start && candidate.end >= range.end);
  for (const [capability, evidence, requested, observed] of [
    ["speech", understanding.speech, understanding.speech?.requestedRange, understanding.speech?.observedRange],
    ["audio", understanding.audio, understanding.audio?.requestedRange, understanding.audio?.measuredRange],
  ] as const) {
    if (!evidence) continue;
    if (requested || observed) {
      if (!covers(requested) || !covers(observed)) return false;
    } else {
      const provenance = understanding.analysis.find((record) => record.capability === capability && record.status === "analyzed")?.provenance;
      if (!provenance?.ranges.some(covers)) return false;
    }
  }
  return true;
}

function analyzedProvidersMatch(understanding: Pick<MediaUnderstanding, "analysis">, options: RuntimeOptions): boolean {
  const configured = {
    speech: options.speechAnalyzer, audio: options.audioAnalyzer, noise: options.noiseAnalyzer,
    visual: options.visualAnalyzer, metadata: options.metadataAnalyzer,
  };
  return understanding.analysis.every((record) => {
    const analyzer = configured[record.capability];
    if (record.status !== "analyzed") return true;
    if (record.capability === "visual") return matchesVisualProvider(record.provenance?.analyzer, options);
    if (!analyzer) return true;
    return record.provenance?.analyzer !== undefined
      && sameDescriptor(record.provenance.analyzer, analyzer.descriptor ?? { id: `framekit.${record.capability}`, provider: "unknown" });
  });
}

function coversWholeSource(range: TimeRange | undefined, duration: number | undefined): boolean {
  return duration !== undefined && Number.isFinite(duration) && duration > 0
    && range !== undefined && range.start === 0 && range.end === duration;
}

function incompatibleCapabilities(understanding: MediaUnderstanding, options: RuntimeOptions) {
  const configured: Array<[MediaAnalysisCapability, { descriptor?: AnalyzerDescriptor } | undefined]> = [
    ["speech", options.speechAnalyzer],
    ["audio", options.audioAnalyzer],
    ["noise", options.noiseAnalyzer],
    ["metadata", options.metadataAnalyzer],
  ];
  const refresh = new Set<MediaAnalysisCapability>();
  for (const [capability, analyzer] of configured) {
    const records = understanding.analysis.filter(candidate => candidate.capability === capability);
    const record = records[0];
    if (!analyzer) {
      if (understanding[capability] || records.some(item => item.status === "analyzed")) refresh.add(capability);
      continue;
    }
    const provenance = record?.provenance;
    if (!understanding[capability] || records.length !== 1 || record?.status !== "analyzed"
      || !provenance?.source || !sameMediaSourceIdentity(provenance.source, understanding.sourceIdentity)
      || !provenance.analyzer || !sameDescriptor(provenance.analyzer,
        analyzer.descriptor ?? { id: `framekit.${capability}`, provider: "unknown" })) refresh.add(capability);
  }
  return refresh;
}

function emptySemanticDescription(): MediaSemanticDescription {
  return {
    subjects: [],
    scenes: [],
    environments: [],
    timeOfDay: [],
    moods: [],
    usableRanges: [],
  };
}

function matchesMediaIndexQuery(entry: Pick<MediaIndexEntry, "sourceIdentity" | "semantic" | "speech" | "analysis">, query: MediaIndexQuery): boolean {
  const terms = query.query?.trim().toLowerCase().split(/\s+/u).filter(Boolean) ?? [];
  const values = [
    entry.sourceIdentity.mediaId,
    entry.sourceIdentity.source,
    entry.semantic.transcript ?? "",
    ...entry.semantic.subjects.map((tag) => tag.value),
    ...entry.semantic.scenes.map((tag) => tag.value),
    ...entry.semantic.environments.map((tag) => tag.value),
    ...entry.semantic.timeOfDay.map((tag) => tag.value),
    ...entry.semantic.moods.map((tag) => tag.value),
  ].map((value) => value.toLowerCase());
  if (terms.length > 0 && !values.some((value) => terms.some((term) => value.includes(term)))) return false;
  if (query.subject && !matchesTag(entry.semantic.subjects, query.subject)) return false;
  if (query.scene && !matchesTag(entry.semantic.scenes, query.scene)) return false;
  if (query.environment && !matchesTag(entry.semantic.environments, query.environment)) return false;
  if (query.timeOfDay && !matchesTag(entry.semantic.timeOfDay, query.timeOfDay)) return false;
  if (query.mood && !matchesTag(entry.semantic.moods, query.mood)) return false;
  if (query.motion && entry.semantic.motion?.label !== query.motion) return false;
  if (query.range && !indexEntryRanges(entry).some((range) => range.end > query.range!.start && range.start < query.range!.end)) return false;
  if (query.capabilities?.some((capability) => !entry.analysis.some((record) => record.capability === capability && record.status !== "unavailable"))) {
    return false;
  }
  return true;
}

function indexEntryRanges(entry: Pick<MediaIndexEntry, "semantic" | "speech">): TimeRange[] {
  const speechRanges = entry.speech?.vadSegments
    ?.filter((segment) => segment.kind === "speech")
    .map(({ start, end }) => ({ start, end }))
    ?? entry.speech?.words.map(({ start, end }) => ({ start, end }))
    ?? [];
  return [...entry.semantic.usableRanges, ...speechRanges];
}

function matchesTag(tags: Array<{ value: string }>, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  return tags.some((tag) => tag.value.toLowerCase() === normalized);
}

function analysisStatus(
  capability: MediaAnalysisCapability,
  analyzer: { descriptor?: AnalyzerDescriptor } | undefined,
  source: MediaSourceIdentity,
  analyzed: boolean,
  ranges: import("../domain/primitives.js").TimeRange[] = [],
  failureReason?: Pick<MediaAnalysisStatus, "reason" | "outcome">,
  empty = false,
): MediaAnalysisStatus {
  if (!analyzer) {
    return capability === "noise"
      ? { capability, status: "unavailable", outcome: "implementation_unavailable", reason: "No noise analyzer implementation is installed" }
      : { capability, status: "unavailable", outcome: "unconfigured", reason: `${capability} analyzer is not configured` };
  }
  if (failureReason) return { capability, status: "unavailable", ...failureReason };
  if (!analyzed) {
    return { capability, status: "available", outcome: "configured", reason: `${capability} analysis is not attached` };
  }
  return {
    capability,
    status: "analyzed",
    outcome: (capability === "speech" || capability === "audio" || (capability === "visual" && ranges.length > 0)) && source.duration !== undefined
      && !coversWholeSource(ranges[0], source.duration) ? "partial" : empty ? "successful_empty" : "analyzed",
    provenance: {
      analyzer: analyzer.descriptor ?? { id: `framekit.${capability}`, provider: "unknown" },
      source,
      ranges: structuredClone(ranges),
    },
  };
}

async function settle<T>(operation: () => Promise<T> | undefined): Promise<PromiseSettledResult<T> | undefined> {
  try {
    const promise = operation();
    return promise ? await Promise.resolve(promise).then(
      (value) => ({ status: "fulfilled", value } as const),
      (reason) => ({ status: "rejected", reason } as const),
    ) : undefined;
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

function fulfilledValue<T>(result: PromiseSettledResult<T> | undefined): T | undefined {
  return result?.status === "fulfilled" ? result.value : undefined;
}

// Provider errors may contain arbitrary stderr, command arguments and source paths.
// Only fixed descriptions and codes may cross the analysis boundary.
function failureReason<T>(result: PromiseSettledResult<T> | undefined) {
  if (result?.status !== "rejected") return undefined;
  const message = String(result.reason);
  const failures: [RegExp, AnalysisOutcome, string][] = [
    // JSON parser errors can echo provider text that looks like another failure code.
    [/^(?:Error: )?ANALYZER_INVALID_OUTPUT\b/, "invalid_output", "ANALYZER_INVALID_OUTPUT"],
    [/ANALYZER_SOURCE_CHANGED/, "stale", "ANALYZER_SOURCE_CHANGED"],
    [/ANALYSIS_STALE: audio analysis revision/, "stale", "ANALYSIS_STALE: audio analysis revision mismatch"],
    [/ANALYSIS_STALE|ANALYZER_MODEL_CHANGED/, "stale", "ANALYSIS_STALE"],
    [/ANALYZER_TIMEOUT|ETIMEDOUT/, "timeout", "ANALYZER_TIMEOUT"],
    [/no audio fixture/i, "no_relevant_stream", "ANALYSIS_FAILED: no audio fixture"],
    [/NO_(AUDIO|VIDEO|RELEVANT)_STREAM|no (audio|video) stream/i, "no_relevant_stream", "NO_RELEVANT_STREAM"],
    [/ENOENT|DEPENDENCY_MISSING|MODULE_NOT_FOUND|FileNotFoundError/, "dependency_missing", "DEPENDENCY_MISSING"],
    [/ANALYZER_INVALID_OUTPUT/, "invalid_output", "ANALYZER_INVALID_OUTPUT"],
    [/ANALYSIS_INVALID|TARGET_MISMATCH/, "invalid_output", "ANALYSIS_INVALID: provider could not measure or validate the requested signal"],
  ];
  const match = failures.find(([pattern]) => pattern.test(message));
  return { outcome: match?.[1] ?? "failed" as const, reason: match?.[2] ?? "ANALYSIS_FAILED" };
}

function findAnalysisMedia(project: ProjectSnapshot, mediaId: string): MediaContext {
  const media = findMedia(project, mediaId);
  if (!mediaId.trim() || !media.source?.trim() || project.media.filter(candidate => candidate.mediaId === mediaId).length !== 1) {
    throw new Error("CAPABILITY_UNAVAILABLE: analysis requires one unambiguous source");
  }
  return media;
}

function findMedia(project: ProjectSnapshot, mediaId: string): MediaContext {
  const media = project.media.find((candidate) => candidate.mediaId === mediaId);
  if (!media) throw new Error(`MEDIA_NOT_FOUND: ${mediaId}`);
  return media;
}

function validateAudioProvenance(
  analysis: AudioAnalysis,
  expected: {
    media: MediaContext;
    mediaId: string;
    project: ProjectSnapshot;
    provider?: AnalyzerDescriptor;
    requestedRange?: TimeRange;
    occurrenceId?: string;
  },
): void {
  if (analysis.signalScope !== undefined && analysis.signalScope !== "source" && analysis.signalScope !== "occurrence") {
    throw new Error("ANALYSIS_INVALID: unsupported audio signal scope");
  }
  if (analysis.signalScope === "occurrence"
    && (!expected.occurrenceId || analysis.occurrenceId !== expected.occurrenceId)) {
    throw new Error("TARGET_MISMATCH: audio occurrence signal does not match the requested occurrence");
  }
  if (analysis.schemaVersion !== undefined && analysis.schemaVersion !== 1) {
    throw new Error("ANALYSIS_INVALID: unsupported audio analysis schema version");
  }
  if (analysis.mediaId !== undefined && analysis.mediaId !== expected.mediaId) {
    throw new Error("TARGET_MISMATCH: audio analysis media identity does not match the requested media");
  }
  if (analysis.sourceIdentity !== undefined
    && !sameMediaSourceIdentity(analysis.sourceIdentity, sourceIdentityOf(expected.media))) {
    throw new Error("TARGET_MISMATCH: audio analysis source identity does not match the requested media");
  }
  if (analysis.requestedRange !== undefined && expected.requestedRange !== undefined
    && !sameRange(analysis.requestedRange, expected.requestedRange)) {
    throw new Error("ANALYSIS_INVALID: audio requested range does not match the runtime request");
  }
  if (analysis.revision !== undefined
    && !sameContextRevision(analysis.revision, expected.project.revision)) {
    throw new Error("ANALYSIS_STALE: audio analysis revision does not match the inspected project");
  }
  if (analysis.provider !== undefined && expected.provider !== undefined
    && !sameDescriptor(analysis.provider, expected.provider)) {
    throw new Error("ANALYSIS_INVALID: audio provider identity does not match the configured analyzer");
  }
}

function validateAudioRange(range: TimeRange, requested: TimeRange, label: string): void {
  validateRequestedAudioRange(range, undefined, label);
  if (range.start < requested.start || range.end > requested.end) {
    throw new Error(`ANALYSIS_INVALID: ${label} must fit inside the requested occurrence range`);
  }
}

function validateRequestedAudioRange(range: TimeRange | undefined, duration: number | undefined, label: string): void {
  if (!range) return;
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end)
    || range.start < 0 || range.end <= range.start
    || (duration !== undefined && range.end > duration)) {
    throw new Error(`ANALYSIS_INVALID: ${label} must be finite, positive, and inside the source duration`);
  }
  validateAudioAnalysisRange(range, label);
}

function sameContextRevision(left: { id: string; sequence: number; timestamp: string }, right: { id: string; sequence: number; timestamp: string }): boolean {
  return left.id === right.id && left.sequence === right.sequence && left.timestamp === right.timestamp;
}

function sameRange(left: TimeRange, right: TimeRange): boolean {
  return Math.abs(left.start - right.start) <= 0.000001
    && Math.abs(left.end - right.end) <= 0.000001;
}
