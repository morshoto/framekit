import { ContextEngine } from "./context/context-engine.js";
import type {
  AgentContext,
  AssetSearchQuery,
  AudioAnalysis,
  NoiseAnalysis,
  CompositeEditPreview,
  CompositeEditRequest,
  ContextDiff,
  ContextCursor,
  ContextRevision,
  CapabilityInspectionOptions,
  EditOperation,
  EditTransaction,
  EditorAsset,
  EditorChange,
  EditorLiveState,
  EditorPort,
  ManagedArtifact,
  MediaContext,
  MediaIndexEntry,
  MediaIndexQuery,
  RoughCutPlan as SemanticRoughCutPlan,
  RoughCutPlanRequest as SemanticRoughCutPlanRequest,
  MediaUnderstanding,
  MusicAddRequest,
  ProjectCatalog,
  ProjectSelection,
  ProjectSelectionResult,
  ProjectSnapshot,
  RoughCutConstructionPlan,
  RoughCutConstructionPlanRequest,
  RoughCutConstructionPreview,
  RationalTime,
  SpeechAnalysis,
  TimelineDiff,
  TimelineChangesRequest,
  TimelineChangesResult,
  TimelineFrameCapture,
  TimelineSemanticContext,
  TimelineSemanticContextQuery,
  TimeRange,
  VerificationPolicy,
  VisualAnalysis,
  EditorTimelineEditTargetInput,
  DurationPolicyPlan,
  DurationPolicyRequest,
} from "./domain/index.js";
import type { SkillDefinition, SkillExecution, SkillManifest, SkillPreview } from "./domain/skills.js";
import type { SkillInspection, SkillPreviewRequest } from "./skills/runtime.js";
import { planRoughCutConstruction as buildRoughCutConstructionPlan } from "./domain/rough-cut.js";
import type { FillerRemovalPreview, FillerRemovalRequest } from "./speech/filler-removal.js";
import { DefaultVerificationEngine } from "./verification/verification.js";
import { ContextService } from "./context/context-service.js";
import { EditService } from "./editing/edit-service.js";
import { FillerRemovalService } from "./editing/filler-removal-service.js";
import { MediaAnalysisService } from "./application/media-analysis-service.js";
import { MusicService } from "./editing/music-service.js";
import { ProjectService } from "./application/project-service.js";
import type { RuntimeOptions } from "./application/runtime-options.js";
import { InMemoryTransactionStore } from "./application/transaction-store.js";
import { DurationPolicyService } from "./application/duration-policy-service.js";
import { DialogueNormalizationService } from "./editing/dialogue-normalization-service.js";
import { SkillRuntime } from "./skills/runtime.js";
import { builtinSkills } from "./skills/builtin.js";
import type {
  DialogueNormalizationPreview,
  DialogueNormalizationRequest,
} from "./audio/dialogue-normalization.js";

/** Stable runtime façade exposed to the MCP server and editor adapters. */
export class AgentVideoRuntime {
  private readonly editor: EditorPort;
  private readonly projects: ProjectService;
  private readonly contexts: ContextService;
  private readonly media: MediaAnalysisService;
  private readonly edits: EditService;
  private readonly music: MusicService;
  private readonly fillerRemoval: FillerRemovalService;
  private readonly durationPolicy: DurationPolicyService;
  private readonly dialogueNormalization: DialogueNormalizationService;
  private readonly skills: SkillRuntime;

  public constructor(
    adapter: EditorPort,
    options: RuntimeOptions = {},
  ) {
    this.editor = adapter;
    const context = new ContextEngine(adapter, (entry, snapshot) => this.media.forCurrentProviders(entry, snapshot));
    const verificationEngine = options.verificationEngine ?? new DefaultVerificationEngine();
    const transactions = new InMemoryTransactionStore();
    this.projects = new ProjectService(adapter, context, options);
    this.contexts = new ContextService(adapter, context);
    this.media = new MediaAnalysisService(this.projects, context, options);
    this.edits = new EditService(adapter, this.projects, this.media, verificationEngine, options, transactions);
    this.music = new MusicService(this.projects, this.edits);
    this.fillerRemoval = new FillerRemovalService(adapter, this.projects, verificationEngine, options, transactions);
    this.dialogueNormalization = new DialogueNormalizationService(adapter, this.projects, this.media, this.edits);
    this.durationPolicy = new DurationPolicyService();
    this.skills = new SkillRuntime(this.projects, this.media, this.edits, options);
  }

  public withCanonicalReadScope<T>(operation: () => Promise<T>): Promise<T> {
    return this.editor.withCanonicalReadScope?.(operation) ?? operation();
  }

  public async inspectProject(): Promise<ProjectSnapshot> {
    return this.withCanonicalReadScope(() => this.projects.inspectProject());
  }

  public async inspectTimeline(): Promise<ProjectSnapshot["timeline"]> {
    return this.withCanonicalReadScope(() => this.projects.inspectTimeline());
  }

  public async inspectArtifact(): Promise<ManagedArtifact> {
    return this.projects.inspectArtifact();
  }

  public async planRoughCutConstruction(
    request: RoughCutConstructionPlanRequest,
  ): Promise<RoughCutConstructionPlan> {
    return buildRoughCutConstructionPlan(await this.projects.inspectProject(), request);
  }

  public async previewRoughCutConstruction(
    request: RoughCutConstructionPlanRequest,
  ): Promise<RoughCutConstructionPreview> {
    const plan = await this.planRoughCutConstruction(request);
    const preview = await this.edits.previewEdit({ baseRevision: plan.baseRevision, operations: plan.operations });
    return { ...preview, plan };
  }

  public async captureFrame(
    position: RationalTime,
    options: { analyze?: boolean } = {},
  ): Promise<TimelineFrameCapture> {
    return this.projects.captureFrame(position, options);
  }

  public async listProjects(): Promise<ProjectCatalog> {
    return this.projects.listProjects();
  }

  public async selectProject(selection: ProjectSelection): Promise<ProjectSelectionResult> {
    return this.projects.selectProject(selection);
  }

  public async inspectEditor(options: CapabilityInspectionOptions = {}) {
    return this.projects.inspectEditor(options);
  }

  public async inspectContext(options: CapabilityInspectionOptions = {}): Promise<AgentContext> {
    const inspect = async () => {
      const editor = await this.inspectEditor({ ...options, probeCanonicalSnapshot: options.probeCanonicalSnapshot === true });
      const headedRead = editor.capabilities.families?.canonicalDocument.read.evidenceTier === "headed-native";
      return this.contexts.inspectContext(editor.capabilities, { includeCanonicalSnapshot: !headedRead || options.probeCanonicalSnapshot === true });
    };
    return options.probeCanonicalSnapshot === true ? this.withCanonicalReadScope(inspect) : inspect();
  }

  public async inspectLiveEditor(): Promise<EditorLiveState> {
    return this.contexts.inspectLiveEditor();
  }

  public async liveChangesSince(revision: ContextRevision, waitMs = 0): Promise<EditorChange[]> {
    return this.contexts.liveChangesSince(revision, waitMs);
  }

  public async edit(operation: EditOperation, policy: VerificationPolicy = {}): Promise<EditTransaction> {
    return this.edits.edit(operation, policy);
  }

  public async editArtifact(
    artifactPath: string,
    operation: EditOperation,
    policy: VerificationPolicy = {},
  ): Promise<EditTransaction> {
    return this.edits.editArtifact({ artifactPath }, operation, policy);
  }

  public async editTimeline(
    target: EditorTimelineEditTargetInput,
    operation: EditOperation,
    policy: VerificationPolicy = {},
  ): Promise<EditTransaction> {
    return this.edits.editTimeline(target, operation, policy);
  }

  public async previewEdit(request: CompositeEditRequest): Promise<CompositeEditPreview> {
    return this.edits.previewEdit(request);
  }

  public async previewArtifactEdit(
    artifactPath: string,
    request: CompositeEditRequest,
  ): Promise<CompositeEditPreview> {
    return this.edits.previewArtifactEdit({ artifactPath }, request);
  }

  public async previewNamedTrim(...args: Parameters<EditService["previewNamedTrim"]>) {
    return this.edits.previewNamedTrim(...args);
  }

  public async previewTimelineEdit(
    target: EditorTimelineEditTargetInput,
    request: CompositeEditRequest,
  ): Promise<CompositeEditPreview> {
    return this.edits.previewTimelineEdit(target, request);
  }

  public async executeEdit(previewToken: string, policy: VerificationPolicy = {}): Promise<EditTransaction> {
    return this.edits.executeEdit(previewToken, policy);
  }

  public async previewMusic(request: MusicAddRequest): Promise<CompositeEditPreview> {
    return this.music.previewMusic(request);
  }

  public async previewFillerRemoval(request: FillerRemovalRequest): Promise<FillerRemovalPreview> {
    return this.fillerRemoval.previewFillerRemoval(request);
  }

  public async executeFillerRemoval(previewToken: string): Promise<EditTransaction> {
    return this.fillerRemoval.executeFillerRemoval(previewToken);
  }

  public async previewDialogueNormalization(request: DialogueNormalizationRequest): Promise<DialogueNormalizationPreview> {
    return this.dialogueNormalization.preview(request);
  }

  public async executeDialogueNormalization(previewToken: string): Promise<EditTransaction> {
    return this.dialogueNormalization.execute(previewToken);
  }

  public registerSkill(definition: SkillDefinition): void {
    this.skills.register(definition);
  }

  /** Register the repository-owned Skills used by the generic MCP surface. */
  public registerBuiltinSkills(): void {
    for (const definition of builtinSkills()) {
      if (!this.skills.registry.has(definition.manifest.id, definition.manifest.version)) {
        this.skills.register(definition);
      }
    }
  }

  public listSkills(): SkillManifest[] {
    return this.skills.list();
  }

  public inspectSkill(skillId: string, version?: string): SkillManifest {
    return this.skills.inspect(skillId, version);
  }

  public listSkillAvailability(): Promise<SkillInspection[]> {
    return this.skills.listAvailability();
  }

  public inspectSkillAvailability(skillId: string, version?: string): Promise<SkillInspection> {
    return this.skills.inspectAvailability(skillId, version);
  }

  public previewSkill(request: SkillPreviewRequest): Promise<SkillPreview> {
    return this.skills.preview(request);
  }

  public executeSkill(previewToken: string): Promise<SkillExecution> {
    return this.skills.execute(previewToken);
  }

  public async changesSince(revision: ContextRevision): Promise<TimelineDiff> {
    return this.contexts.changesSince(revision);
  }

  public async timelineChangesSince(request: TimelineChangesRequest): Promise<TimelineChangesResult> {
    return this.contexts.timelineChangesSince(request);
  }

  public async contextChangesSince(cursorOrRevision: ContextCursor | ContextRevision, waitMs = 0): Promise<ContextDiff> {
    return this.contexts.contextChangesSince(cursorOrRevision, waitMs);
  }

  public async analyzeSpeech(mediaId: string, range?: TimeRange): Promise<SpeechAnalysis> {
    return this.media.analyzeSpeech(mediaId, range);
  }

  public async analyzeSpeechInProject(mediaId: string, project: ProjectSnapshot, range?: TimeRange): Promise<SpeechAnalysis> {
    return this.media.analyzeSpeechInProject(mediaId, project, range);
  }

  public async analyzeAudio(mediaId: string, range?: TimeRange): Promise<AudioAnalysis> {
    return this.media.analyzeAudio(mediaId, range);
  }

  public async analyzeAudioInProject(mediaId: string, project: ProjectSnapshot, range?: TimeRange): Promise<AudioAnalysis> {
    return this.media.analyzeAudioInProject(mediaId, project, range);
  }

  public async analyzeNoise(mediaId: string, range?: TimeRange): Promise<NoiseAnalysis> {
    return this.media.analyzeNoise(mediaId, range);
  }

  public async analyzeVisual(mediaId: string, range?: TimeRange): Promise<VisualAnalysis> {
    return this.media.analyzeVisual(mediaId, range);
  }

  public async understandMedia(mediaId: string): Promise<MediaUnderstanding> {
    return this.media.understandMedia(mediaId);
  }

  public async understandMediaInProject(mediaId: string, project: ProjectSnapshot, validateBeforePublish?: () => Promise<void>): Promise<MediaUnderstanding> {
    return this.media.understandMediaInProject(mediaId, project, false, validateBeforePublish);
  }

  public planDuration(request: DurationPolicyRequest): DurationPolicyPlan {
    return this.durationPolicy.plan(request);
  }

  public async inspectMedia(mediaId: string): Promise<MediaContext> {
    return this.media.inspectMedia(mediaId);
  }

  public async searchMedia(query: string): Promise<MediaContext[]> {
    return this.media.searchMedia(query);
  }

  public async indexMedia(query: MediaIndexQuery = {}): Promise<MediaIndexEntry[]> {
    return this.media.indexMedia(query);
  }

  public async planRoughCut(request: SemanticRoughCutPlanRequest): Promise<SemanticRoughCutPlan> {
    return this.media.planRoughCut(request);
  }

  public async planRoughCutInProject(
    request: SemanticRoughCutPlanRequest,
    project: ProjectSnapshot,
  ): Promise<SemanticRoughCutPlan> {
    return this.media.planRoughCutInProject(request, project);
  }

  public async inspectTimelineSemanticContext(
    query: TimelineSemanticContextQuery = {},
  ): Promise<TimelineSemanticContext> {
    return this.media.inspectTimelineSemanticContext(query);
  }

  public async listAssets(query?: AssetSearchQuery): Promise<EditorAsset[]> {
    return this.projects.listAssets(query);
  }

  public getDiff(transactionId: string): TimelineDiff {
    return this.edits.getDiff(transactionId);
  }

  public getTransaction(transactionId: string): EditTransaction {
    return this.edits.getTransaction(transactionId);
  }

  public async verifyTransaction(transactionId: string): Promise<NonNullable<EditTransaction["verification"]>> {
    return this.edits.verifyTransaction(transactionId);
  }

  public async undo(transactionId: string): Promise<ProjectSnapshot> {
    return this.edits.undo(transactionId);
  }
}
