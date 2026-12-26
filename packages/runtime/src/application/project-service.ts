import { ContextEngine, type PlanningEvidenceFilter } from "../context/context-engine.js";
import type { AssetSearchQuery, EditorAsset, EditorPort, ManagedArtifact, MediaSearchQuery } from "../domain/ports.js";
import type { MediaContext } from "../domain/media.js";
import type { ProjectCatalog, ProjectSelection, ProjectSelectionResult } from "../domain/context.js";
import { CapabilityUnavailableError } from "../domain/capabilities.js";
import type { CapabilityInspectionOptions } from "../domain/capabilities.js";
import type { RationalTime } from "../domain/primitives.js";
import type { ProjectSnapshot } from "../domain/project.js";
import type { TimelineFrameCapture, VisualAnalysis } from "../domain/media.js";
import { withCanonicalTimelineMode, withCapabilityFamilies } from "../capabilities.js";
import { isWithinClip, parseRational, rationalDifferenceSeconds } from "../timeline/rational-time.js";
import type { RuntimeOptions } from "./runtime-options.js";

export class ProjectService {
  public constructor(
    private readonly adapter: EditorPort,
    private readonly context: ContextEngine,
    private readonly options: RuntimeOptions,
  ) {}

  public async inspectAnalysisProject(): Promise<ProjectSnapshot> {
    const reason = this.adapter.sourceAnalysisUnavailableReason;
    if (reason) throw new Error(`CAPABILITY_UNAVAILABLE: ${reason}`);
    return this.inspectProject();
  }

  public async inspectProject(planningFilter?: PlanningEvidenceFilter): Promise<ProjectSnapshot> {
    const inspect = () => this.inspectProjectInScope(planningFilter);
    return this.adapter.withCanonicalReadScope?.(inspect) ?? inspect();
  }

  private async inspectProjectInScope(planningFilter?: PlanningEvidenceFilter): Promise<ProjectSnapshot> {
    const identity = await this.adapter.getIdentity();
    const capabilities = withCanonicalTimelineMode(withCapabilityFamilies(await this.adapter.getCapabilities(), {
      backend: identity.backend,
    }));
    const projectRead = capabilities.families!.canonicalDocument.read;
    if (!projectRead.available) {
      throw new CapabilityUnavailableError("project.inspect", "canonicalDocument.read", projectRead);
    }
    return this.context.inspectProject(planningFilter);
  }

  public async inspectTimeline(): Promise<ProjectSnapshot["timeline"]> {
    const project = await this.inspectProject();
    return project.timeline;
  }

  public async inspectArtifact(): Promise<ManagedArtifact> {
    if (!this.adapter.getManagedArtifact) {
      throw new Error("CAPABILITY_UNAVAILABLE: managed FCPXML artifact");
    }
    const artifact = await this.adapter.getManagedArtifact();
    const digest = await this.adapter.getManagedArtifactDigest?.();
    return digest ? { ...artifact, digest } : artifact;
  }

  public async captureFrame(
    position: RationalTime,
    options: { analyze?: boolean } = {},
  ): Promise<TimelineFrameCapture> {
    const exactPosition = parseRational(position, "INVALID_TIMELINE_POSITION");
    const capabilities = await this.adapter.getCapabilities();
    if (!capabilities.editor.frameCapture || !this.adapter.captureFrame) {
      throw new Error("CAPABILITY_UNAVAILABLE: timeline frame capture");
    }
    if (options.analyze && !this.options.visualAnalyzer) {
      throw new Error("CAPABILITY_UNAVAILABLE: visual analysis");
    }
    const project = await this.inspectProject();
    const source = await this.adapter.captureFrame(position, project.revision);
    const clip = project.timeline.clips
      .filter((candidate) => isWithinClip(exactPosition, candidate.startTime, candidate.durationTime))
      .sort((left, right) => right.track - left.track)[0];
    let analysis: VisualAnalysis | undefined;
    if (options.analyze) {
      const media = clip?.mediaId
        ? project.media.find((candidate) => candidate.mediaId === clip.mediaId)
        : undefined;
      if (!clip || !media) {
        throw new Error("CAPABILITY_UNAVAILABLE: visual analysis requires media at the captured position");
      }
      const mediaTime = rationalDifferenceSeconds(
        exactPosition,
        parseRational(clip.startTime, "INVALID_PROJECT_STATE"),
      );
      analysis = await this.options.visualAnalyzer!.analyze(
        { project, media },
        { start: mediaTime, end: mediaTime },
      );
    }
    return {
      image: structuredClone(source.image),
      position: { ...position },
      timecode: source.timecode,
      project: { id: project.projectId, name: project.projectName },
      sequence: { id: project.timeline.id, name: project.timeline.name },
      ...(clip ? {
        clip: {
          id: clip.id,
          ...(clip.mediaId ? { mediaId: clip.mediaId } : {}),
          name: clip.name,
          startTime: { ...clip.startTime },
          durationTime: { ...clip.durationTime },
          track: clip.track,
        },
      } : {}),
      ...(analysis ? { analysis } : {}),
    };
  }

  public async listProjects(): Promise<ProjectCatalog> {
    const capabilities = await this.adapter.getCapabilities({ probeCanonicalSnapshot: false });
    if (!capabilities.editor.projectCatalogRead || !this.adapter.listProjects) {
      const identity = await this.adapter.getIdentity();
      throw new CapabilityUnavailableError("project.list", "editor.projectCatalogRead", {
        available: false,
        backend: identity.backend,
        guarantee: "none",
        unavailableReason: "project catalog is unavailable",
      });
    }
    return this.adapter.listProjects();
  }

  public async selectProject(selection: ProjectSelection): Promise<ProjectSelectionResult> {
    const capabilities = await this.adapter.getCapabilities({ probeCanonicalSnapshot: false });
    if (!capabilities.editor.projectSelection || !this.adapter.selectProject) {
      const identity = await this.adapter.getIdentity();
      throw new CapabilityUnavailableError("project.select", "editor.projectSelection", {
        available: false,
        backend: identity.backend,
        guarantee: "none",
        unavailableReason: "project selection is unavailable",
      });
    }
    if (!selection.projectId.trim()) throw new Error("INVALID_PROJECT_SELECTION: projectId is required");
    if (selection.sequenceId !== undefined && !selection.sequenceId.trim()) {
      throw new Error("INVALID_PROJECT_SELECTION: sequenceId cannot be empty");
    }
    return this.adapter.selectProject(selection);
  }

  public async inspectEditor(options: CapabilityInspectionOptions = {}) {
    const identity = await this.adapter.getIdentity();
    const capabilities = withCapabilityFamilies(await this.adapter.getCapabilities(options), { backend: identity.backend });
    const speechAnalyzer = this.options.speechAnalyzer;
    const reason = this.adapter.sourceAnalysisUnavailableReason;
    const speechTranscribe = !reason && (capabilities.analyzers.speechTranscribe
      || (speechAnalyzer ? speechAnalyzer.capabilities?.transcription ?? true : false));
    const speechVad = !reason && (capabilities.analyzers.speechVad
      || (speechAnalyzer?.capabilities?.vad ?? false));
    const analyzers = {
      ...capabilities.analyzers,
      speechTranscribe,
      speechVad,
      speechCapability: speechTranscribe
        ? speechVad ? "transcription-plus-vad" as const : "transcription-only" as const
        : "unavailable" as const,
      audioLoudness: !reason && (capabilities.analyzers.audioLoudness || Boolean(this.options.audioAnalyzer)),
      audioNoise: capabilities.analyzers.audioNoise || Boolean(this.options.noiseAnalyzer),
      visualTrack: capabilities.analyzers.visualTrack || Boolean(this.options.visualAnalyzer),
      metadataDescribe: capabilities.analyzers.metadataDescribe || Boolean(this.options.metadataAnalyzer),
    };
    const analyzerBackends = {
      speechTranscribe: speechAnalyzer?.descriptor?.provider,
      speechVad: speechAnalyzer?.descriptor?.provider,
      audioLoudness: this.options.audioAnalyzer?.descriptor?.provider,
      audioNoise: this.options.noiseAnalyzer?.descriptor?.provider,
      visualTrack: this.options.visualAnalyzer?.descriptor?.provider,
    };
    const observed = withCapabilityFamilies({ ...capabilities, analyzers }, {
      backend: identity.backend,
      analyzerBackends,
    });
    if (reason) {
      for (const key of ["speechTranscribe", "speechVad", "audioLoudness"] as const) {
        observed.families.analyzers[key].unavailableReason = reason;
      }
    }
    return { identity, capabilities: observed };
  }

  public async listAssets(query?: AssetSearchQuery): Promise<EditorAsset[]> {
    const capabilities = await this.adapter.getCapabilities();
    if (!capabilities.editor.assetDiscovery || !this.adapter.listAssets) {
      throw new Error("CAPABILITY_UNAVAILABLE: editor assets");
    }
    const assets = await this.context.listAssets(query);
    return assets.filter((asset) => matchesAssetQuery(asset, query));
  }

  public async searchMedia(query: string): Promise<MediaContext[]> {
    const identity = await this.adapter.getIdentity();
    const capabilities = withCapabilityFamilies(await this.adapter.getCapabilities(), {
      backend: identity.backend,
    });
    const mediaObservation = capabilities.families.observation.media;
    if (!mediaObservation.available) {
      throw new CapabilityUnavailableError("media.search", "observation.media", mediaObservation);
    }
    if (capabilities.editor.backgroundMediaDiscovery && this.adapter.listMedia) {
      return this.adapter.listMedia({ query } satisfies MediaSearchQuery);
    }
    const project = await this.inspectProject();
    const normalized = query.trim().toLowerCase();
    return project.media.filter((media) =>
      media.mediaId.toLowerCase().includes(normalized) || media.source.toLowerCase().includes(normalized),
    );
  }
}

function matchesAssetQuery(asset: EditorAsset, query?: AssetSearchQuery): boolean {
  if (!query) return true;
  const normalized = query.query?.trim().toLowerCase();
  if (normalized && ![asset.id, asset.name, asset.vendor].some((value) => value.toLowerCase().includes(normalized))) {
    return false;
  }
  if (query.kind && asset.kind !== query.kind) return false;
  if (query.vendor && asset.vendor.toLowerCase() !== query.vendor.trim().toLowerCase()) return false;
  return true;
}
