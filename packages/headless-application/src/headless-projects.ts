import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { constants } from "node:fs";
import { readdir, readFile, rename, writeFile, mkdir, link, unlink, realpath, stat, lstat, open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  FramekitProjectStore,
  reconcileScenes,
  ProjectPersistenceError,
  ProjectTransactionError,
  LocalMediaRegistrar,
  ProjectTransactionService,
  createFramekitRenderRequest,
  createFramekitRenderPlan,
  renderAndVerifyFramekitProject,
  reverifyBriefArtifactObservation,
  type BrandKit,
  type ContextRevision,
  type FramekitProjectDocument,
  type FramekitRenderArtifactVerifier,
  type FramekitRenderAndVerifyResult,
  type FramekitRenderProvider,
  type FramekitRenderParameters,
  type LocalMediaRegistrationResult,
  type LocalMediaMetadataProbe,
  type ProjectEditCommand,
  type ProjectEditPreview,
  type ProjectEditResult,
  type ProjectStore,
  type RoughCutPlan,
  type TimelineIrEditOperation,
  type TimelineIr,
  type TimelineIrTitleFont,
  type TimelineIrResource,
  isVisualOverlay,
  timelineIrDigest,
  validateTimelineIr,
} from "@framekit/runtime";
import {
  FcpxmlDocumentAdapter,
  compileTimelineIrToFcpxml,
  resolveMediaSource,
  type TimelineIrToFcpxmlResult,
  type TimelineIrToFcpxmlTarget,
} from "@framekit/final-cut/fcpxml";

import { affectsFeedbackTarget, feedbackDifference, planReviewFeedback, type ReviewFeedback } from "./review-feedback.js";
import { verifyConnectedAudioBounds } from "./external-edit.js";

function connectedMediaToVerify(timeline: TimelineIr, previousTimeline?: TimelineIr): TimelineIrResource[] {
  const resources = new Map<string, TimelineIrResource>();
  const logo = timeline.project.brandKit?.logo;
  if (logo && !isDeepStrictEqual(logo, previousTimeline?.project.brandKit?.logo)) {
    const image = timeline.resources.find(item => item.id === logo.mediaId);
    if (!image || image.sourceDigest !== logo.sourceDigest) throw new Error("BRAND_LOGO_UNAVAILABLE: registered logo changed");
    resources.set(image.id, image);
  }
  for (const occurrence of timeline.sequence.occurrences) {
    const connectedAudio = occurrence.role === "music" || occurrence.role === "audio";
    const videoAudioRole = occurrence.role === "video" && occurrence.nativeAudioRole !== undefined;
    if (!connectedAudio && !videoAudioRole && !isVisualOverlay(occurrence)) continue;
    const previous = previousTimeline?.sequence.occurrences.find((item) => item.id === occurrence.id);
    if (previous && stableJson(previous) === stableJson(occurrence)) continue;
    const resource = timeline.resources.find((item) => item.id === occurrence.mediaId);
    if (resource?.sourceKind === "local-file") {
      if (connectedAudio) verifyConnectedAudioBounds(resource, occurrence.sourceStartTime ?? { value: "0", timescale: "1" }, occurrence.durationTime);
      if (videoAudioRole && resource.metadata?.streams.filter((stream) => stream.kind === "audio").length !== 1) {
        throw new Error("HEADLESS_AUDIO_INVALID: video audio role requires exactly one audio stream");
      }
      resources.set(resource.id, resource);
    }
  }
  return [...resources.values()];
}

export interface HeadlessProjectServiceOptions {
  directory: string;
  protectedStateDirectory?: string;
  mediaProbe?: LocalMediaMetadataProbe;
  renderer?: FramekitRenderProvider;
  verifier?: FramekitRenderArtifactVerifier;
  storyboard?: StoryboardRenderer;
  renderFrames?: RenderedFrameExtractor;
  clock?: () => string;
}

export interface RenderedFrameExtractor {
  extract(path: string, times: number[], signal?: AbortSignal): Promise<Array<{ data: string; mimeType: "image/png" }>>;
}

export interface StoryboardRenderer {
  render(timeline: TimelineIr, dimensions: { width: number; height: number }, signal?: AbortSignal, offset?: number): Promise<StoryboardImage>;
}

export interface StoryboardImage {
  total?: number;
  offset?: number;
  data: string;
  mimeType: "image/png";
  samples: Array<{ kind: "shot" | "title"; id: string; occurrenceId: string; mediaId: string; sourceDigest: string; timelineSeconds: number; sourceSeconds: number }>;
  limitations: string[];
  titleFontDigest?: string;
}

// Callers may omit assets resolved by the headless service before IR validation.
type Logo = NonNullable<BrandKit["logo"]>;
type BrandKitInput = Pick<BrandKit, "titleStyle"> & {
  font?: BrandKit["font"];
  logo?: Omit<Logo, "sourceDigest"> & { sourceDigest?: string };
};
type HeadlessOperation = Exclude<TimelineIrEditOperation, { type: "set-brand-kit" }>
  | { type: "set-brand-kit"; kit: BrandKitInput | null };

export type HeadlessProjectEditCommand = Omit<ProjectEditCommand, "target" | "operations"> & {
  operations: HeadlessOperation[];
  target?: ProjectEditCommand["target"];
};

function validateMediaReferences(operations: HeadlessOperation[], timeline: TimelineIr): Map<number, Logo> {
  const logos = new Map<number, Logo>();
  for (const [index, operation] of operations.entries()) {
    if (operation?.type === "set-brand-kit" && operation.kit?.logo !== undefined) {
      const logo = operation.kit.logo;
      const source = timeline.resources.find(item => item.id === logo?.mediaId);
      const field = `operations[${index}].kit.logo`;
      if (source?.mediaKind !== "image" || source.sourceKind !== "local-file" || !source.sourceDigest || Object.hasOwn(logo, "resourceId")) {
        throw new Error(`BRAND_LOGO_UNAVAILABLE: ${field}.mediaId requires the still image resource.id from headless.media.register in this project. Remove resourceId.`);
      }
      if (logo.sourceDigest !== undefined && logo.sourceDigest !== source.sourceDigest) {
        throw new Error(`BRAND_LOGO_UNAVAILABLE: ${field}.sourceDigest must match resource.sourceDigest from headless.media.register for this still image.`);
      }
      logos.set(index, { ...logo, sourceDigest: source.sourceDigest });
    }
    if (operation?.type !== "insert-occurrence") continue;
    const item = operation.occurrence;
    const id = item?.mediaId;
    if (typeof id !== "string" || !id.trim() || Object.hasOwn(item, "resourceId")
        || !timeline.resources.some(resource => resource.id === id && resource.sourceKind === "local-file")) {
      throw new ProjectTransactionError("PROJECT_EDIT_INVALID",
        `operations[${index}].occurrence.mediaId requires resource.id from headless.media.register in this project. Remove resourceId.`);
    }
  }
  return logos;
}

function editConsequences(timeline: TimelineIr): string[] {
  const warnings: string[] = [];
  const seconds = (time: { value: string; timescale: string }) => Number(time.value) / Number(time.timescale);
  const primary = timeline.sequence.occurrences.filter((item) => item.track === 0 && (item.role === undefined || item.role === "video"))
    .sort((a, b) => seconds(a.startTime) - seconds(b.startTime));
  let end = 0;
  for (const item of primary) {
    const start = seconds(item.startTime);
    if (Math.abs(start - end) > 1e-7) {
      warnings.push(`HEADLESS_RENDER_UNSUPPORTED: primary lane ${start > end ? "gap" : "overlap"} at ${item.id}; render requires contiguous primary occurrences`);
    }
    end = start + seconds(item.durationTime);
  }
  if (primary.length && seconds(timeline.sequence.durationTime) - end > 1e-7) {
    warnings.push("HEADLESS_RENDER_UNSUPPORTED: trailing primary lane gap; render requires video through the sequence end");
  }
  if (timeline.sequence.transitions?.length || timeline.sequence.occurrences.some(isVisualOverlay)) {
    try {
      compileTimelineIrToFcpxml(timeline, { target: { provider: "final-cut", libraryUid: "preflight", eventUid: "preflight", projectUid: "preflight", sequenceUid: "preflight" } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/^FCPXML_(DISSOLVE|UNSUPPORTED_TIMELINE_FEATURE)/.test(message)) warnings.push(`FCPXML export may be unavailable: ${message}`);
    }
  }
  return warnings;
}

/** A save was attempted but its final outcome is unknown; the revision is a candidate, not proof. */
export class HeadlessEditUncertainError extends Error {
  readonly recovery: { projectId: string; sequenceId: string; undoId: string; expectedRevision: ContextRevision; nextAction: "inspect-before-undo" };

  constructor(recovery: HeadlessEditUncertainError["recovery"], cause?: unknown) {
    super("HEADLESS_EDIT_UNCERTAIN: save may have committed; inspect the project before deciding whether Undo is safe", { cause });
    this.name = "HeadlessEditUncertainError";
    this.recovery = structuredClone(recovery);
  }
}

export interface HeadlessProjectWorkflow {
  inspectRenderReadiness?: HeadlessProjectService["inspectRenderReadiness"];
  inspectXmlReadiness?: HeadlessProjectService["inspectXmlReadiness"];
  create(timeline: TimelineIr): Promise<FramekitProjectDocument>;
  list(): Promise<HeadlessProjectSummary[]>;
  open(projectId: string): Promise<FramekitProjectDocument>;
  inspect(projectId: string): Promise<FramekitProjectDocument>;
  selectTitleFont(texts: readonly string[]): TimelineIrTitleFont;
  registerMedia(
    projectId: string,
    sourcePath: string,
    expectedRevision?: ContextRevision,
  ): Promise<LocalMediaRegistrationResult>;
  searchMedia(projectId: string, query: string): Promise<{ revision: ContextRevision; media: TimelineIrResource[] }>;
  previewEdit(
    projectId: string,
    command: HeadlessProjectEditCommand,
    sequenceId: string,
  ): Promise<Awaited<ReturnType<ProjectTransactionService["preview"]>> & { warnings: string[] }>;
  executeEdit(
    projectId: string,
    command: HeadlessProjectEditCommand,
    sequenceId: string,
    approvedDigests?: { baseDigest: string; resultDigest: string },
  ): Promise<ProjectEditResult & { undoId: string; warnings: string[] }>;
  previewFeedback?: HeadlessProjectService["previewFeedback"];
  previewApprovedEdit(projectId: string, command: HeadlessProjectEditCommand, sequenceId: string): Promise<Awaited<ReturnType<ProjectTransactionService["preview"]>> & { previewToken: string; warnings: string[] }>;
  executeApprovedEdit(projectId: string, sequenceId: string, previewToken: string, lockedProject?: ProjectStore): Promise<ProjectEditResult & { undoId: string; seriesUndoId?: string; warnings: string[] }>;
  undoEdit(projectId: string, sequenceId: string, undoId: string, expectedRevision: ContextRevision): Promise<HeadlessUndoResult>;
  exportFcpxml(projectId: string, sequenceId: string, expectedRevision: ContextRevision, outputPath: string, target: TimelineIrToFcpxmlTarget): Promise<{ artifact: { path: string; digest: string; bytes: number; verified: true }; provenance: TimelineIrToFcpxmlResult["provenance"]; coverage: TimelineIrToFcpxmlResult["coverage"] }>;
  previewRoughCut(request: HeadlessRoughCutRequest, signal?: AbortSignal, requireStoryboard?: boolean, page?: { planDigest: string; offset: number }): Promise<HeadlessRoughCutPreview>;
  executeRoughCut(request: HeadlessRoughCutExecutionRequest, signal?: AbortSignal): Promise<HeadlessRoughCutExecution>;
  verifyPublishableRoughCut(
    executionId: string,
    artifactPath: string,
    artifactDigest?: string,
  ): Promise<HeadlessRoughCutPublishProof>;
  verifyPublishableRoughCutTransaction(
    request: HeadlessRoughCutPublishVerificationRequest,
  ): Promise<HeadlessRoughCutPublishProof>;
  render(
    projectId: string,
    sequenceId: string,
    parameters: FramekitRenderParameters,
    expectedRevision?: ContextRevision,
  ): Promise<HeadlessRenderRecord>;
  inspectRender(renderId: string): Promise<HeadlessRenderRecord>;
  reverifyRender(renderId: string): Promise<HeadlessRenderReverification>;
  renderFrames(renderId: string, selection: { times?: number[]; titleOffset?: number; titlePhase?: "early" | "middle" | "late" }, signal?: AbortSignal): Promise<{ renderId: string; artifactDigest: string; samples: Array<{ requestedSeconds: number; titleId?: string; text?: string; startSeconds?: number; endSeconds?: number; titlePhase?: "early" | "middle" | "late" }>; images: Array<{ data: string; mimeType: "image/png" }>; totalTitles?: number; hasMore?: boolean; nextTitleOffset?: number; revision: ContextRevision; durationSeconds: number; notice: string }>;
}

export interface HeadlessProjectSummary {
  projectId: string;
  projectName: string;
  sequenceId: string;
  sequenceName: string;
  revision: ContextRevision;
  path: string;
}

export interface HeadlessUndoResult {
  project: FramekitProjectDocument;
  verification: { verified: true; expectedDigest: string; observedDigest: string };
}

interface HeadlessUndoRecord {
  version: 1;
  undoId: string;
  projectId: string;
  sequenceId: string;
  before: FramekitProjectDocument;
  beforeDigest: string;
  afterDigest: string;
  afterRevision: ContextRevision;
  feedbackDigest?: string;
  checksum: string;
}

export interface HeadlessRenderRecord {
  renderId: string;
  projectId: string;
  sequenceId: string;
  requestedRevision: ContextRevision;
  createdAt: string;
  status: "passed" | "failed" | "unavailable";
  outcome: unknown;
}

export function isMissingHeadlessRenderRecord(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("HEADLESS_RENDER_NOT_FOUND: ");
}

export interface HeadlessRenderReverification {
  renderId: string;
  status: "verified" | "unavailable";
  observation?: NonNullable<Awaited<ReturnType<typeof reverifyBriefArtifactObservation>>>;
  notice: string;
}

export interface HeadlessRoughCutRequest {
  delivery?: {
    destination: string;
    origin: string;
    mode: "local" | "automatic" | "manual";
    targetLibraryPath?: string;
    eventName?: string;
    projectName: string;
    activate: boolean;
    verify: boolean;
  };
  projectId: string;
  sequenceId: string;
  plan: RoughCutPlan;
  operations?: TimelineIrEditOperation[];
  sourceAudioPolicy?: "preserve-and-mix";
  render: FramekitRenderParameters;
  fcpxml?: {
    path: string;
    target: TimelineIrToFcpxmlTarget;
    overwrite?: boolean;
  };
}

export interface HeadlessRoughCutExecutionRequest extends HeadlessRoughCutRequest {
  approved: boolean;
  planDigest: string;
}

const VIDEO_SAMPLING = "hold-at-output-pts";

export interface HeadlessRoughCutShotProvenance {
  conform?: {
    sourceRate: FramekitRenderParameters["frameRate"];
    outputRate: FramekitRenderParameters["frameRate"];
    sampling: typeof VIDEO_SAMPLING;
  };
  order: number;
  occurrenceId: string;
  mediaId: string;
  sourceIdentity: RoughCutPlan["shots"][number]["sourceIdentity"];
  sourceRange: RoughCutPlan["shots"][number]["range"];
  confidence: number;
  matchedProperties: string[];
  rationale: string;
  visualEvidence?: RoughCutPlan["shots"][number]["visualEvidence"];
  evidence?: HeadlessRoughCutSpeechEvidence;
}

interface HeadlessRoughCutSpeechEvidence {
  kind: "speech";
  transcript: string;
  wordCount: number;
  averageWordConfidence: number;
  vad?: {
    kind: "speech" | "silence" | "breath" | "laughter" | "noise";
    confidence?: number;
  };
  audio?: {
    integratedLufs?: number;
    truePeakDb?: number;
    silenceMs?: number;
  };
}

type RoughCutShotWithEvidence = RoughCutPlan["shots"][number] & {
  evidence?: HeadlessRoughCutSpeechEvidence;
};

export interface HeadlessRoughCutPreview extends ProjectEditPreview {
  plan: RoughCutPlan;
  planDigest: string;
  provenance: HeadlessRoughCutShotProvenance[];
  storyboard?: StoryboardImage & { planDigest: string; revision: ContextRevision };
  storyboardUnavailable?: string;
  titleFont?: { renderer: { id: string; version: string }; digest: string; face: { family: string; style: string; postscriptName: string } };
  videoSampling?: typeof VIDEO_SAMPLING;
  outputIntent: {
    delivery?: HeadlessRoughCutRequest["delivery"];
    sourceAudioPolicy: "preserve-and-mix";
    render: FramekitRenderParameters;
    fcpxml?: { path: string; target: TimelineIrToFcpxmlTarget; overwrite: boolean };
  };
  fcpxml: Pick<TimelineIrToFcpxmlResult, "digest" | "target" | "destination" | "coverage" | "provenance"> | { status: "not-requested" };
}

export interface HeadlessRoughCutExecution extends HeadlessRoughCutPreview {
  executionId: string;
  committed: true;
  render: {
    renderId: string;
    status: "passed";
    outcome: unknown;
  };
  fcpxmlArtifact: {
    path: string;
    digest: string;
    bytes: number;
    verified: true;
  } | { status: "not-requested" };
  transaction: ProjectEditResult;
}

export interface HeadlessRoughCutPublishProof {
  delivery?: HeadlessRoughCutRequest["delivery"];
  executionId: string;
  sourceTransactionId: string;
  projectId: string;
  sequenceId: string;
  sourceRevision: ContextRevision;
  canonicalRevision: ContextRevision;
  planDigest: string;
  renderId: string;
  renderer: { id: string; version: string };
  renderArtifact: { path: string; digest: string; bytes: number };
  titleFont?: HeadlessRoughCutPreview["titleFont"];
  artifactPath: string;
  artifactDigest: string;
  sourceAudioPolicy: "preserve-and-mix";
  target: TimelineIrToFcpxmlTarget;
  destination: TimelineIrToFcpxmlResult["destination"];
  coverage: TimelineIrToFcpxmlResult["coverage"];
  provenance: HeadlessRoughCutShotProvenance[];
  targetLibraryUid: string;
  sourceMediaDigests: Array<{ source: string; sha256: string }>;
}

export interface HeadlessRoughCutPublishVerificationRequest {
  sourceTransactionId: string;
  artifactPath: string;
  artifactDigest: string;
}

interface HeadlessRoughCutExecutionRecord {
  schemaVersion: 1;
  executionId: string;
  approved: true;
  projectId: string;
  sequenceId: string;
  sourceRevision: ContextRevision;
  canonicalRevision: ContextRevision;
  plan: RoughCutPlan;
  operations: TimelineIrEditOperation[];
  outputIntent: HeadlessRoughCutPreview["outputIntent"];
  planDigest: string;
  inputDigest: string;
  renderId: string;
  renderer: { id: string; version: string };
  renderArtifact: { path: string; digest: string; bytes: number };
  artifactPath?: string;
  artifactDigest?: string;
  artifactBytes?: number;
  fcpxml: HeadlessRoughCutPreview["fcpxml"];
  provenance: HeadlessRoughCutShotProvenance[];
  evidenceDigest: string;
}

interface HeadlessRoughCutApprovalRecord {
  videoSampling?: typeof VIDEO_SAMPLING;
  schemaVersion: 1;
  planDigest: string;
  inputDigest: string;
  projectId: string;
  sequenceId: string;
  sourceRevision: ContextRevision;
  canonicalRevision: ContextRevision;
  artifactPath?: string;
  artifactDigest?: string;
  titleFont?: HeadlessRoughCutPreview["titleFont"];
  outputIntent: HeadlessRoughCutPreview["outputIntent"];
  evidenceDigest: string;
}

export class HeadlessProjectService implements HeadlessProjectWorkflow {
  private readonly directory: string;
  private readonly protectedStateDirectory: string;
  private readonly mediaProbe?: LocalMediaMetadataProbe;
  private readonly renderer?: FramekitRenderProvider;
  private readonly verifier?: FramekitRenderArtifactVerifier;
  private readonly storyboard?: StoryboardRenderer;
  private readonly frameExtractor?: RenderedFrameExtractor;
  private readonly clock: () => string;
  private readonly approvedEdits = new Map<string, { projectId: string; sequenceId: string; command: ProjectEditCommand; baseDigest: string; resultDigest: string; sceneDigest: string; expiresAt: number; feedback?: ReviewFeedback }>();

  public constructor(options: HeadlessProjectServiceOptions) {
    this.directory = options.directory;
    this.protectedStateDirectory = options.protectedStateDirectory ?? options.directory;
    this.mediaProbe = options.mediaProbe;
    this.renderer = options.renderer;
    this.verifier = options.verifier;
    this.storyboard = options.storyboard;
    this.frameExtractor = options.renderFrames;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  public selectTitleFont(texts: readonly string[]): TimelineIrTitleFont {
    const font = this.renderer?.inspectTitleFont?.(texts);
    if (!font || ![font.family, font.style, font.postscriptName].every((value) => typeof value === "string" && value.trim())
      || typeof font.digest !== "string" || !/^[a-f0-9]{64}$/.test(font.digest)) {
      throw new Error("HEADLESS_TITLE_FONT_UNAVAILABLE: selected title font or required glyphs are unavailable");
    }
    return structuredClone(font);
  }

  public async create(timeline: TimelineIr): Promise<FramekitProjectDocument> {
    validateTimelineIr(timeline);
    const store = this.store(timeline.project.id);
    const timestamp = this.clock();
    return store.create({
      schemaVersion: 1,
      metadata: { createdAt: timestamp, updatedAt: timestamp },
      timeline,
    });
  }

  public async list(): Promise<HeadlessProjectSummary[]> {
    await mkdir(this.directory, { recursive: true });
    const entries = await readdir(this.directory, { withFileTypes: true });
    const summaries: HeadlessProjectSummary[] = [];
    for (const entry of entries.filter((candidate) => (candidate.isFile() || candidate.isSymbolicLink()) && candidate.name.endsWith(".json"))) {
      const projectId = entry.name.slice(0, -".json".length);
      if (await this.isInternalRecord(entry.name)) continue;
      const project = await this.store(projectId).load();
      if (project.timeline.project.id !== projectId) {
        throw new Error("HEADLESS_PROJECT_IDENTITY_MISMATCH: stored project ID differs from its filename");
      }
      summaries.push(toSummary(project, this.projectPath(projectId)));
    }
    return summaries.sort((left, right) => left.projectId.localeCompare(right.projectId));
  }

  private async isInternalRecord(name: string): Promise<boolean> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(join(this.directory, name), "utf8"));
    } catch {
      return false;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    // A document-shaped file remains a project even when its ID resembles an
    // internal record. Unknown or corrupt files still fail through the store.
    if ("timeline" in record || "metadata" in record) return false;
    const render = /^(render-[0-9a-f-]{36})\.json$/.exec(name);
    if (render && record.renderId === render[1]) return true;
    const execution = /^(rough-cut-[0-9a-f-]{36})\.json$/.exec(name);
    if (execution && record.schemaVersion === 1 && record.executionId === execution[1]) return true;
    const approval = /^([0-9a-f]{64})\.approval\.json$/.exec(name);
    return Boolean(approval && record.schemaVersion === 1 && record.planDigest === approval[1]);
  }

  public async open(projectId: string): Promise<FramekitProjectDocument> {
    const project = await this.store(projectId).load();
    const hasLocalMedia = project.timeline.resources.some((resource) => resource.sourceKind === "local-file");
    if (hasLocalMedia && !this.mediaProbe) {
      throw new Error("HEADLESS_MEDIA_PROBE_UNAVAILABLE: local-file resources require a configured media probe");
    }
    if (this.mediaProbe) return new LocalMediaRegistrar(this.store(projectId), this.mediaProbe).reopen();
    return project;
  }

  public async withProjectLock<T>(projectId: string, operation: (lockedProject: ProjectStore) => Promise<T>): Promise<T> {
    return this.store(projectId).withProjectLock(operation);
  }

  public async inspect(projectId: string): Promise<FramekitProjectDocument> {
    return this.open(projectId);
  }

  public async registerMedia(projectId: string, sourcePath: string, expectedRevision?: ContextRevision) {
    if (!this.mediaProbe) throw new Error("HEADLESS_MEDIA_PROBE_UNAVAILABLE: no local media metadata probe is configured");
    return new LocalMediaRegistrar(this.store(projectId), this.mediaProbe, { clock: this.clock }).register(sourcePath, expectedRevision);
  }

  public async searchMedia(projectId: string, query: string): Promise<{ revision: ContextRevision; media: TimelineIrResource[] }> {
    const project = await this.open(projectId);
    const needle = query.toLowerCase();
    return {
      revision: structuredClone(project.timeline.revision),
      media: project.timeline.resources.filter((resource) =>
        [resource.id, resource.name, resource.source].some((value) => value?.toLowerCase().includes(needle)),
      ).map((resource) => structuredClone(resource)),
    };
  }

  private resolveEditCommand(command: HeadlessProjectEditCommand, timeline: TimelineIr): Omit<HeadlessProjectEditCommand, "operations"> & { operations: TimelineIrEditOperation[] } {
    if (!Array.isArray(command.operations)) throw new ProjectTransactionError("PROJECT_EDIT_INVALID", "operations must be an array");
    const logos = validateMediaReferences(command.operations, timeline);
    return { ...command, operations: command.operations.map((operation, index) => {
      if (operation?.type !== "set-brand-kit") return operation;
      if (operation.kit === null) return { type: "set-brand-kit" as const, kit: null };
      if (!operation.kit || typeof operation.kit !== "object" || Array.isArray(operation.kit)
          || Object.keys(operation).some(key => !["type", "kit"].includes(key))) {
        throw new Error("BRAND_KIT_INVALID: expected a kit object");
      }
      const { logo: _providedLogo, ...kit } = operation.kit;
      const font = this.selectTitleFont(["Aa"]);
      if (kit.font !== undefined && !isDeepStrictEqual(kit.font, font)) {
        throw new Error("BRAND_FONT_UNAVAILABLE: configured face or digest does not match the requested font");
      }
      const logo = logos.get(index);
      return { type: "set-brand-kit" as const, kit: structuredClone({ ...kit, font, ...(logo ? { logo } : {}) }) };
    }) };
  }

  private verifyBrandedTitles(timeline: TimelineIr, operations: TimelineIrEditOperation[]): void {
    if (!operations.some(item => item.type === "add-title") || !timeline.project.brandKit
        && !operations.some(item => item.type === "set-brand-kit")) return;
    const titles = timeline.sequence.titles ?? [];
    const font = this.selectTitleFont(titles.map(title => title.text));
    if (titles.some(title => title.font && !isDeepStrictEqual(title.font, font))) {
      throw new Error("BRAND_FONT_UNAVAILABLE: configured title font does not match the approved font");
    }
  }

  public async previewEdit(projectId: string, command: HeadlessProjectEditCommand, sequenceId: string) {
    const project = await this.open(projectId);
    const resolved = this.resolveEditCommand(command, project.timeline);
    const transaction = new ProjectTransactionService(this.snapshotStore(projectId, project), { clock: this.clock });
    const preview = await transaction.preview({
      ...resolved,
      target: resolved.target ?? { projectId, sequenceId },
    });
    this.verifyBrandedTitles(preview.after.timeline, resolved.operations);
    await this.verifyConnectedMediaMetadata(projectId, preview.after.timeline, preview.before.timeline);
    return { ...preview, warnings: editConsequences(preview.after.timeline) };
  }

  public async previewApprovedEdit(projectId: string, command: HeadlessProjectEditCommand, sequenceId: string) {
    const preview = await this.previewEdit(projectId, command, sequenceId);
    return { ...preview, previewToken: this.retainPreview(preview) };
  }

  private async verifyFeedbackArtifact(input: ReviewFeedback, timeline: TimelineIr) {
    const { renderId, expectedRevision, projectId, sequenceId } = input;
    const stale = () => new Error("HEADLESS_FEEDBACK_STALE: re-open the project and review a verified render of the current revision");
    if (timeline.project.id !== projectId || timeline.sequence.id !== sequenceId || !sameRevision(timeline.revision, expectedRevision)) throw stale();
    const record = await this.inspectRender(renderId).catch(() => undefined);
    const plan = (record?.outcome as FramekitRenderAndVerifyResult | undefined)?.plan;
    const unit = timeline.sequence.frameDuration, rate = plan?.parameters.frameRate;
    if (!record || record.projectId !== projectId || record.sequenceId !== sequenceId || !isDeepStrictEqual(record.requestedRevision, expectedRevision)
      || !plan || !isDeepStrictEqual(plan.timeline, timeline) || !unit || !rate
      || BigInt(unit.value) * BigInt(rate.value) !== BigInt(unit.timescale) * BigInt(rate.timescale)) throw stale();
    const { observation, status } = await this.reverifyRender(renderId);
    if (status !== "verified" || observation?.status !== "passed" || observation.fileDigest !== input.artifactDigest
      || observation.target.projectId !== projectId || observation.target.sequenceId !== sequenceId
      || !isDeepStrictEqual(observation.revision, expectedRevision) || !isDeepStrictEqual(record, await this.inspectRender(renderId))
      || !isDeepStrictEqual(timeline, (await this.open(projectId)).timeline)) throw stale();
  }

  public async previewFeedback(input: ReviewFeedback) {
    input = structuredClone(input);
    const { projectId, sequenceId, expectedRevision, decision } = input;
    const project = await this.open(projectId);
    await this.verifyFeedbackArtifact(input, project.timeline);
    if (input.priorFeedbackUndoId) await this.feedbackAncestor(input, project);
    const feedbackDigest = "sha256:" + hash(stableJson(input));
    const operations = planReviewFeedback(project.timeline, input, feedbackDigest);
    const preview = operations.length ? await this.previewEdit(projectId, { schemaVersion: 1, expectedRevision, operations }, sequenceId) : undefined;
    if (preview && !isDeepStrictEqual(project.timeline, preview.before.timeline)) {
      throw new Error("HEADLESS_FEEDBACK_STALE: project changed during preview");
    }
    // Synchronous check and insertion, including concurrent requests for the same range.
    for (const [token, entry] of this.approvedEdits) {
      const prior = entry.feedback;
      if (!prior || entry.expiresAt <= Date.now() || prior.projectId !== projectId || prior.sequenceId !== sequenceId
        || !sameRevision(prior.expectedRevision, expectedRevision)) continue;
      const overlaps = prior.occurrenceId === input.occurrenceId && prior.startFrame < input.endFrame && input.startFrame < prior.endFrame;
      if (!overlaps && !affectsFeedbackTarget(entry.command.operations, input) && !affectsFeedbackTarget(operations, prior)) continue;
      if (decision === "reject" && overlaps && prior.startFrame === input.startFrame && prior.endFrame === input.endFrame
        && prior.renderId === input.renderId && prior.artifactDigest === input.artifactDigest) {
        this.approvedEdits.delete(token);
        return { status: "unchanged", decision, withdrawn: true, feedbackDigest };
      }
      if (stableJson(prior) === stableJson(input)) throw new Error("HEADLESS_FEEDBACK_DUPLICATE: this change already has a pending preview");
      throw new Error("HEADLESS_FEEDBACK_CONFLICT: reject the pending change for this range before revising it");
    }
    if (!preview) return { status: decision === "adjust" ? "review-required" : "unchanged", decision, feedbackDigest };
    return { status: "preview", feedbackDigest, feedback: input, ...feedbackDifference(preview), warnings: preview.warnings,
      previewToken: this.retainPreview(preview, input) };
  }

  private retainPreview(preview: ProjectEditPreview, feedback?: ReviewFeedback) {
    const { projectId, sequenceId } = preview.command.target;
    const now = Date.now();
    for (const [token, entry] of this.approvedEdits) if (entry.expiresAt <= now) this.approvedEdits.delete(token);
    while (this.approvedEdits.size >= 256) this.approvedEdits.delete(this.approvedEdits.keys().next().value!);
    const previewToken = `headless-edit-${randomUUID()}`;
    this.approvedEdits.set(previewToken, { projectId, sequenceId, feedback: structuredClone(feedback), command: structuredClone(preview.command), sceneDigest: sceneDigest(preview.before), baseDigest: timelineIrDigest(preview.before.timeline), resultDigest: timelineIrDigest(preview.after.timeline), expiresAt: now + 10 * 60 * 1000 });
    return previewToken;
  }

  public async executeApprovedEdit(projectId: string, sequenceId: string, previewToken: string, lockedProject?: ProjectStore) {
    if (lockedProject && !this.store(projectId).ownsProjectLock(lockedProject)) throw new Error("PROJECT_LOCK_INVALID: project lock is expired or belongs to another project");
    const entry = this.approvedEdits.get(previewToken);
    if (!entry || entry.expiresAt <= Date.now() || entry.projectId !== projectId || entry.sequenceId !== sequenceId) {
      throw new Error("HEADLESS_EDIT_PREVIEW_INVALID: preview token is unknown, expired or belongs to another target");
    }
    // Consume synchronously before the first await so concurrent requests cannot reuse the token.
    this.approvedEdits.delete(previewToken);
    return this.commitEdit(projectId, entry.command, sequenceId, entry, lockedProject, entry.feedback);
  }

  public async executeEdit(projectId: string, command: HeadlessProjectEditCommand, sequenceId: string, approvedDigests?: { baseDigest: string; resultDigest: string; sceneDigest?: string }, lockedProject?: ProjectStore) {
    return this.commitEdit(projectId, command, sequenceId, approvedDigests, lockedProject);
  }

  private async commitEdit(projectId: string, command: HeadlessProjectEditCommand, sequenceId: string,
    approvedDigests?: { baseDigest: string; resultDigest: string; sceneDigest?: string }, lockedProject?: ProjectStore, feedback?: ReviewFeedback) {
    if (lockedProject && !this.store(projectId).ownsProjectLock(lockedProject)) throw new Error("PROJECT_LOCK_INVALID: project lock is expired or belongs to another project");
    const project = await this.open(projectId);
    const timestamp = this.clock();
    const store = this.snapshotStore(projectId, project, lockedProject);
    let saveAttempted = false;
    const transaction = new ProjectTransactionService({ ...store, save: async (...args) => { saveAttempted = true; return store.save(...args); } }, { clock: () => timestamp });
    if (!approvedDigests && Array.isArray(command.operations) && command.operations.some(item =>
      item?.type === "set-brand-kit" || item?.type === "add-brand-logo"
      || item?.type === "add-title" && project.timeline.project.brandKit)) {
      validateMediaReferences(command.operations, project.timeline);
      throw new Error("BRAND_APPROVAL_REQUIRED: use approved-preview and approved-execute");
    }
    const resolved = this.resolveEditCommand(command, project.timeline);
    const editCommand = {
      ...resolved,
      target: resolved.target ?? { projectId, sequenceId },
    };
    const preview = await transaction.preview(editCommand);
    this.verifyBrandedTitles(preview.after.timeline, resolved.operations);
    await this.verifyConnectedMediaMetadata(projectId, preview.after.timeline, preview.before.timeline);
    if (approvedDigests && (approvedDigests.sceneDigest !== undefined && sceneDigest(preview.before) !== approvedDigests.sceneDigest
      || timelineIrDigest(preview.before.timeline) !== approvedDigests.baseDigest
      || timelineIrDigest(preview.after.timeline) !== approvedDigests.resultDigest)) {
      throw new Error("HEADLESS_EDIT_PREVIEW_MISMATCH: project or proposed edit differs from the approved preview");
    }
    if (feedback) await this.verifyFeedbackArtifact(feedback, preview.before.timeline);
    const prior = feedback?.priorFeedbackUndoId ? await this.feedbackAncestor(feedback, project) : undefined;
    const afterDigest = timelineIrDigest(preview.after.timeline);
    const record = {
      version: 1 as const, projectId, sequenceId,
      ...(feedback ? { feedbackDigest: "sha256:" + hash(stableJson(feedback)) } : {}),
      before: preview.before,
      beforeDigest: timelineIrDigest(preview.before.timeline),
      afterDigest,
      afterRevision: { id: `ir:${afterDigest}`, sequence: preview.before.timeline.revision.sequence + 1, timestamp },
    };
    const undoId = await this.writeUndo(record);
    const seriesUndoId = prior ? await this.writeUndo({ ...record, before: prior.before, beforeDigest: prior.beforeDigest }) : undefined;
    const recovery = { projectId, sequenceId, undoId, expectedRevision: record.afterRevision, nextAction: "inspect-before-undo" as const };
    let result: ProjectEditResult;
    try { result = await transaction.execute(editCommand); }
    catch (error) {
      // This specific store error is emitted before its atomic write starts.
      if (error instanceof ProjectTransactionError && error.code === "PROJECT_EDIT_STALE_REVISION"
        && error.cause instanceof ProjectPersistenceError && error.cause.code === "PROJECT_STALE_REVISION") throw error;
      if (saveAttempted) throw new HeadlessEditUncertainError(recovery, error);
      throw error;
    }
    if (!sameRevision(result.after.timeline.revision, record.afterRevision) || timelineIrDigest(result.after.timeline) !== afterDigest) {
      throw new HeadlessEditUncertainError(recovery);
    }
    return { ...result, undoId, ...(seriesUndoId ? { seriesUndoId } : {}), warnings: editConsequences(result.after.timeline) };
  }

  private async writeUndo(snapshot: Omit<HeadlessUndoRecord, "undoId" | "checksum">) {
    const recordId = `undo-${randomUUID()}`;
    const record = { ...snapshot, undoId: recordId };
    const directory = join(this.directory, "undo");
    await mkdir(directory, { recursive: true });
    const serialized = JSON.stringify({ ...record, checksum: hash(stableJson(record)) });
    // The client retains this commitment independently of the stored record.
    const undoId = `${recordId}-${hash(serialized)}`;
    await writeFile(join(directory, `${recordId}.json`), serialized, { encoding: "utf8", flag: "wx" });
    return undoId;
  }

  private async feedbackAncestor(input: ReviewFeedback, current: FramekitProjectDocument) {
    const prior = await this.readUndo(input.projectId, input.sequenceId, input.priorFeedbackUndoId!, input.expectedRevision, current);
    if (!prior.feedbackDigest) throw new Error("HEADLESS_UNDO_INVALID: series must continue a feedback edit");
    return prior;
  }

  private async readUndo(projectId: string, sequenceId: string, undoId: string, expectedRevision: ContextRevision, current: FramekitProjectDocument) {
    const handle = /^(undo-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-([0-9a-f]{64})$/.exec(undoId);
    if (!handle) {
      throw new Error("HEADLESS_UNDO_INVALID: invalid Undo identifier");
    }
    let record: HeadlessUndoRecord;
    try {
      const serialized = await readFile(join(this.directory, "undo", `${handle[1]}.json`), "utf8");
      if (hash(serialized) !== handle[2]) throw new Error("record does not match client commitment");
      record = JSON.parse(serialized) as HeadlessUndoRecord;
      const { checksum, ...content } = record;
      if (record.version !== 1 || record.undoId !== handle[1] || checksum !== hash(stableJson(content))
        || record.projectId !== projectId || record.sequenceId !== sequenceId
        || record.before.timeline.project.id !== projectId || record.before.timeline.sequence.id !== sequenceId
        || timelineIrDigest(record.before.timeline) !== record.beforeDigest) throw new Error("invalid record");
    } catch {
      throw new Error("HEADLESS_UNDO_INVALID: Undo record is missing or invalid");
    }
    if (current.timeline.sequence.id !== sequenceId || !sameRevision(current.timeline.revision, expectedRevision)
      || !sameRevision(current.timeline.revision, record.afterRevision) || timelineIrDigest(current.timeline) !== record.afterDigest) {
      throw new Error("HEADLESS_UNDO_STALE: current target or revision differs from the recorded edit");
    }
    return record;
  }

  public async undoEdit(projectId: string, sequenceId: string, undoId: string, expectedRevision: ContextRevision): Promise<HeadlessUndoResult> {
    const current = await this.open(projectId);
    const record = await this.readUndo(projectId, sequenceId, undoId, expectedRevision, current);
    const restored = structuredClone(record.before);
    const timestamp = this.clock();
    restored.metadata.updatedAt = timestamp;
    restored.timeline.revision = { id: `ir:${record.beforeDigest}`, sequence: current.timeline.revision.sequence + 1, timestamp };
    if (restored.scenes) restored.scenes = reconcileScenes(record.before, restored.timeline, []);
    await this.store(projectId).save(restored, current.timeline.revision);
    const observed = await this.open(projectId);
    const observedDigest = timelineIrDigest(observed.timeline);
    if (!sameRevision(observed.timeline.revision, restored.timeline.revision) || observedDigest !== record.beforeDigest) {
      throw new Error("HEADLESS_UNDO_UNVERIFIED: restored project could not be independently verified");
    }
    return { project: observed, verification: { verified: true, expectedDigest: record.beforeDigest, observedDigest } };
  }

  private async prepareFcpxml(projectId: string, sequenceId: string, expectedRevision: ContextRevision, outputPath: string, target: TimelineIrToFcpxmlTarget) {
    const project = await this.open(projectId);
    if (project.timeline.sequence.id !== sequenceId || !sameRevision(project.timeline.revision, expectedRevision)) {
      throw new Error("HEADLESS_FCPXML_STALE: project target or revision does not match the requested export");
    }
    await this.assertOutputSeparation(project, [outputPath]);
    const titles = project.timeline.sequence.titles ?? [];
    const boundTitles = titles.filter((title) => title.font);
    if (boundTitles.length !== titles.length) {
      throw new Error("HEADLESS_TITLE_FONT_UNBOUND: every title must bind an approved font before export");
    }
    if (boundTitles.length) {
      const selected = this.selectTitleFont(titles.map((title) => title.text));
      if (boundTitles.some((title) => title.font!.family !== selected.family || title.font!.style !== selected.style
        || title.font!.postscriptName !== selected.postscriptName || title.font!.digest !== selected.digest)) {
        throw new Error("HEADLESS_TITLE_FONT_UNAVAILABLE: selected font does not match the approved title font");
      }
    }
    await this.verifyConnectedMediaMetadata(projectId, project.timeline);
    await this.verifyDissolveMetadata(project.timeline);
    return compileTimelineIrToFcpxml(project.timeline, { target });
  }

  public async inspectXmlReadiness(...args: Parameters<HeadlessProjectService["exportFcpxml"]>) {
    await this.prepareFcpxml(...args);
    const exists = await lstat(args[3]).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (exists) throw new Error("FCPXML_OUTPUT_EXISTS");
  }

  public async exportFcpxml(projectId: string, sequenceId: string, expectedRevision: ContextRevision, outputPath: string, target: TimelineIrToFcpxmlTarget) {
    const compiled = await this.prepareFcpxml(projectId, sequenceId, expectedRevision, outputPath, target);
    const artifact = await writeVerifiedFcpxml(resolve(outputPath), compiled.xml, compiled.digest, false);
    return { artifact, provenance: compiled.provenance, coverage: compiled.coverage };
  }

  public async previewRoughCut(request: HeadlessRoughCutRequest, signal?: AbortSignal, requireStoryboard = false, page?: { planDigest: string; offset: number }): Promise<HeadlessRoughCutPreview> {
    signal?.throwIfAborted();
    if (requireStoryboard && !this.storyboard) throw new Error("HEADLESS_STORYBOARD_UNAVAILABLE: storyboard renderer is not configured");
    const prepared = await this.prepareRoughCut(request);
    const timestamp = page ? (await this.readRoughCutApproval(page.planDigest)).canonicalRevision.timestamp : this.clock();
    let { preview, fcpxml } = await this.previewPreparedRoughCut(request, prepared, timestamp);
    let titleFont: HeadlessRoughCutPreview["titleFont"];
    if (preview.after.timeline.sequence.titles?.length) {
      if (!this.renderer) throw new Error("HEADLESS_ROUGH_CUT_RENDER_UNAVAILABLE: renderer is required to check title support");
      const renderRequest = createFramekitRenderRequest({
        timeline: preview.after.timeline,
        target: { projectId: request.projectId, sequenceId: request.sequenceId },
        revision: preview.after.timeline.revision,
        parameters: request.render,
      });
      const capabilities = this.renderer.capabilities(renderRequest);
      if (capabilities.features.titles !== "supported" || !/^[a-f0-9]{64}$/.test(capabilities.titleFontDigest ?? "") || !capabilities.titleFontFace
        || ![capabilities.titleFontFace.family, capabilities.titleFontFace.style, capabilities.titleFontFace.postscriptName].every((value) => typeof value === "string" && value.trim())) {
        throw new Error("RENDER_CAPABILITY_UNAVAILABLE: required title font or semantics are unavailable (titles)");
      }
      if (!this.renderer.validateTitleOutput) throw new Error("HEADLESS_ROUGH_CUT_RENDER_UNAVAILABLE: renderer cannot validate title output safety");
      await this.renderer.validateTitleOutput(renderRequest, request.fcpxml ? [request.fcpxml.path] : []);
      titleFont = { renderer: capabilities.renderer, digest: capabilities.titleFontDigest!, face: capabilities.titleFontFace };
      if (request.fcpxml) fcpxml = compileTimelineIrToFcpxml(preview.after.timeline, {
        target: request.fcpxml.target,
        sequenceDimensions: request.render,
        basicTitleFont: { ...titleFont.face, digest: titleFont.digest },
      });
    }
    const approval = createRoughCutApproval({
      ...(!preview.after.timeline.sequence.transitions?.length ? { videoSampling: VIDEO_SAMPLING } : {}),
      inputDigest: prepared.inputDigest,
      projectId: request.projectId,
      sequenceId: request.sequenceId,
      sourceRevision: request.plan.revision,
      canonicalRevision: preview.after.timeline.revision,
      ...(request.fcpxml && fcpxml ? { artifactPath: resolve(request.fcpxml.path), artifactDigest: fcpxml.digest } : {}),
      ...(titleFont ? { titleFont } : {}),
      outputIntent: prepared.outputIntent,
    });
    if (page && page.planDigest !== approval.planDigest) throw new Error("HEADLESS_STORYBOARD_STALE: preview the current plan again");
    let storyboard: StoryboardImage | undefined;
    let storyboardUnavailable: string | undefined;
    try {
      const sampled = await this.storyboard?.render(preview.after.timeline, request.render, signal, page?.offset);
      if (sampled && titleFont && sampled.titleFontDigest !== titleFont.digest) {
        throw new Error("HEADLESS_STORYBOARD_UNSUPPORTED: storyboard font does not match the approved title font");
      }
      storyboard = sampled;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof Error) || !/^HEADLESS_STORYBOARD_(UNSUPPORTED|LIMIT):/.test(error.message)) throw error;
      storyboardUnavailable = error.message;
    }
    signal?.throwIfAborted();
    const current = await this.open(request.projectId);
    if (timelineIrDigest(current.timeline) !== timelineIrDigest(prepared.project.timeline)) {
      throw new Error("HEADLESS_ROUGH_CUT_STALE_REVISION: project changed during storyboard generation");
    }
    signal?.throwIfAborted();
    if (!page) await this.saveRoughCutApproval(approval);
    return {
      ...preview,
      plan: structuredClone(request.plan),
      planDigest: approval.planDigest,
      ...(approval.videoSampling ? { videoSampling: approval.videoSampling } : {}),
      provenance: prepared.provenance,
      ...(titleFont ? { titleFont } : {}),
      ...(storyboard ? { storyboard: { ...storyboard, planDigest: approval.planDigest, revision: preview.after.timeline.revision } } : {}),
      ...(storyboardUnavailable ? { storyboardUnavailable } : {}),
      outputIntent: prepared.outputIntent,
      fcpxml: fcpxml ? selectFcpxmlMetadata(fcpxml) : { status: "not-requested" },
    };
  }

  public async executeRoughCut(request: HeadlessRoughCutExecutionRequest, signal?: AbortSignal): Promise<HeadlessRoughCutExecution> {
    if (request.approved !== true) {
      throw new Error("HEADLESS_ROUGH_CUT_APPROVAL_REQUIRED: set approved=true after reviewing the preview");
    }
    const prepared = await this.prepareRoughCut(request);
    if (!/^[a-f0-9]{64}$/.test(request.planDigest)) {
      throw new Error("HEADLESS_ROUGH_CUT_PLAN_MISMATCH: planDigest does not match the submitted rough-cut plan");
    }
    let approval: HeadlessRoughCutApprovalRecord;
    try {
      approval = await this.readRoughCutApproval(request.planDigest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("HEADLESS_ROUGH_CUT_PLAN_MISMATCH: planDigest has no persisted preview approval");
      }
      throw error;
    }
    if (approval.inputDigest !== prepared.inputDigest
      || approval.projectId !== request.projectId
      || approval.sequenceId !== request.sequenceId
      || !sameRevision(approval.sourceRevision, request.plan.revision)
      || approval.artifactPath !== (request.fcpxml ? resolve(request.fcpxml.path) : undefined)
      || stableJson(approval.outputIntent) !== stableJson(prepared.outputIntent)) {
      throw new Error("HEADLESS_ROUGH_CUT_PLAN_MISMATCH: planDigest does not match the submitted rough-cut plan");
    }

    const transaction = new ProjectTransactionService(this.snapshotStore(request.projectId, prepared.project), {
      clock: () => approval.canonicalRevision.timestamp,
    });
    let { preview, fcpxml } = await this.previewPreparedRoughCut(
      request,
      prepared,
      approval.canonicalRevision.timestamp,
      transaction,
    );
    if (preview.after.timeline.sequence.titles?.length) {
      if (!approval.titleFont?.face) throw new Error("HEADLESS_ROUGH_CUT_PLAN_MISMATCH: title font is not bound to the preview");
      if (request.fcpxml) fcpxml = compileTimelineIrToFcpxml(preview.after.timeline, {
        target: request.fcpxml.target,
        sequenceDimensions: request.render,
        basicTitleFont: { ...approval.titleFont.face, digest: approval.titleFont.digest },
      });
    }
    if (approval.videoSampling !== (preview.after.timeline.sequence.transitions?.length ? undefined : VIDEO_SAMPLING)
      || !sameRevision(preview.after.timeline.revision, approval.canonicalRevision)
      || fcpxml?.digest !== approval.artifactDigest) {
      throw new Error("HEADLESS_ROUGH_CUT_PLAN_MISMATCH: replayed preview differs from the approved revision or FCPXML digest");
    }
    await this.assertOutputSeparation(prepared.project, [request.render.outputPath, ...(request.fcpxml ? [request.fcpxml.path] : [])]);
    const renderRequest = createFramekitRenderRequest({
      timeline: preview.after.timeline,
      target: { projectId: request.projectId, sequenceId: request.sequenceId },
      revision: preview.after.timeline.revision,
      parameters: request.render,
    });
    if (!this.renderer || !this.verifier) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_UNAVAILABLE: renderer and verifier are not configured");
    }
    const capabilities = this.renderer.capabilities(renderRequest);
    if (preview.after.timeline.sequence.titles?.length) {
      const currentFont = { renderer: capabilities.renderer, digest: capabilities.titleFontDigest, face: capabilities.titleFontFace };
      if (capabilities.features.titles !== "supported" || !approval.titleFont || stableJson(currentFont) !== stableJson(approval.titleFont)) {
        throw new Error("HEADLESS_ROUGH_CUT_PLAN_MISMATCH: title font or renderer changed after preview");
      }
      if (!this.renderer.validateTitleOutput) throw new Error("HEADLESS_ROUGH_CUT_RENDER_UNAVAILABLE: renderer cannot validate title output safety");
      await this.renderer.validateTitleOutput(renderRequest, request.fcpxml ? [request.fcpxml.path] : []);
    }
    const outcome = await renderAndVerifyFramekitProject(renderRequest, this.renderer, this.verifier, { capabilities });
    const renderId = `render-${randomUUID()}`;
    const renderRecord: HeadlessRenderRecord = {
      renderId,
      projectId: request.projectId,
      sequenceId: request.sequenceId,
      requestedRevision: renderRequest.projectRevision,
      createdAt: this.clock(),
      status: outcome.status,
      outcome,
    };
    await this.saveRender(renderRecord);
    if (outcome.status !== "passed") {
      throw new Error(`HEADLESS_ROUGH_CUT_RENDER_FAILED: render verification status was ${outcome.status}; inspect ${renderId}`);
    }
    const renderedArtifact = outcome.verification?.artifact;
    if (!outcome.plan?.renderer?.id?.trim() || !outcome.plan.renderer.version?.trim()) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH: renderer identity is unavailable");
    }
    if (!renderedArtifact || resolve(renderedArtifact.path) !== resolve(request.render.outputPath)
      || !/^[a-f0-9]{64}$/.test(renderedArtifact.fileDigest) || !Number.isSafeInteger(renderedArtifact.sizeBytes) || renderedArtifact.sizeBytes <= 0) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH: verified render artifact identity is unavailable or inconsistent");
    }
    await this.assertOutputSeparation(prepared.project, [request.render.outputPath, ...(request.fcpxml ? [request.fcpxml.path] : [])]);
    if (preview.after.timeline.sequence.titles?.length) await this.renderer.validateTitleOutput!(renderRequest, request.fcpxml ? [request.fcpxml.path] : []);
    const fcpxmlArtifact = request.fcpxml && fcpxml ? await writeVerifiedFcpxml(
      request.fcpxml.path, fcpxml.xml, fcpxml.digest, request.fcpxml.overwrite === true,
    ) : undefined;
    signal?.throwIfAborted();
    const committed = await transaction.execute(prepared.command);
    const executionId = `rough-cut-${randomUUID()}`;
    try {
      await this.saveRoughCutExecution({
        schemaVersion: 1,
        executionId,
        approved: true,
        projectId: request.projectId,
        sequenceId: request.sequenceId,
        sourceRevision: structuredClone(request.plan.revision),
        canonicalRevision: structuredClone(committed.after.timeline.revision),
        plan: structuredClone(request.plan),
        operations: structuredClone(request.operations ?? []),
        outputIntent: structuredClone(prepared.outputIntent),
        planDigest: approval.planDigest,
        inputDigest: prepared.inputDigest,
        renderId,
        renderer: structuredClone(outcome.plan.renderer),
        renderArtifact: { path: resolve(renderedArtifact.path), digest: renderedArtifact.fileDigest, bytes: renderedArtifact.sizeBytes },
        ...(fcpxmlArtifact ? { artifactPath: resolve(fcpxmlArtifact.path), artifactDigest: fcpxmlArtifact.digest, artifactBytes: fcpxmlArtifact.bytes } : {}),
        fcpxml: fcpxml ? selectFcpxmlMetadata(fcpxml) : { status: "not-requested" },
        provenance: structuredClone(prepared.provenance),
      });
    } catch (error) {
      const details = { projectId: request.projectId, sequenceId: request.sequenceId, executionId, committedRevision: committed.after.timeline.revision };
      throw new Error(`HEADLESS_ROUGH_CUT_HISTORY_UNCONFIRMED: project already committed; no execution or publish proof was returned; reinspect project before retry: ${JSON.stringify(details)}`, { cause: error });
    }
    return {
      ...preview,
      after: committed.after,
      plan: structuredClone(request.plan),
      planDigest: approval.planDigest,
      ...(approval.videoSampling ? { videoSampling: approval.videoSampling } : {}),
      provenance: prepared.provenance,
      ...(approval.titleFont ? { titleFont: approval.titleFont } : {}),
      outputIntent: prepared.outputIntent,
      fcpxml: fcpxml ? selectFcpxmlMetadata(fcpxml) : { status: "not-requested" },
      executionId,
      committed: true,
      render: { renderId, status: "passed", outcome },
      fcpxmlArtifact: fcpxmlArtifact ?? { status: "not-requested" },
      transaction: committed,
    };
  }

  public async verifyPublishableRoughCut(
    executionId: string,
    artifactPath: string,
    artifactDigest?: string,
  ): Promise<HeadlessRoughCutPublishProof> {
    validateExecutionId(executionId);
    let record: HeadlessRoughCutExecutionRecord;
    try {
      record = JSON.parse(await readFile(this.executionPath(executionId), "utf8")) as HeadlessRoughCutExecutionRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`HEADLESS_ROUGH_CUT_EXECUTION_NOT_FOUND: unknown approved rough-cut execution ${executionId}`);
      }
      throw error;
    }
    const { evidenceDigest, ...unsignedRecord } = record;
    if (record.schemaVersion !== 1 || record.executionId !== executionId || record.approved !== true
      || !evidenceDigest || hash(stableJson(unsignedRecord)) !== evidenceDigest) {
      throw new Error(`HEADLESS_ROUGH_CUT_EXECUTION_INVALID: approved rough-cut provenance is invalid for ${executionId}`);
    }
    const expectedInputDigest = digestRoughCutPlan(record.plan, record.operations, record.outputIntent);
    if (expectedInputDigest !== record.inputDigest) {
      throw new Error("HEADLESS_ROUGH_CUT_PLAN_MISMATCH: persisted rough-cut input digest does not match its plan and output intent");
    }
    const approval = await this.readRoughCutApproval(record.planDigest);
    if (approval.inputDigest !== record.inputDigest
      || approval.projectId !== record.projectId
      || approval.sequenceId !== record.sequenceId
      || !sameRevision(approval.sourceRevision, record.sourceRevision)
      || !sameRevision(approval.canonicalRevision, record.canonicalRevision)
      || approval.artifactPath !== record.artifactPath
      || approval.artifactDigest !== record.artifactDigest
      || stableJson(approval.outputIntent) !== stableJson(record.outputIntent)) {
      throw new Error("HEADLESS_ROUGH_CUT_EXECUTION_INVALID: persisted execution differs from its approved preview");
    }
    if (!sameRevision(record.sourceRevision, record.plan.revision)) {
      throw new Error("HEADLESS_ROUGH_CUT_EXECUTION_INVALID: source revision differs from the approved plan revision");
    }
    if ("status" in record.fcpxml || !record.artifactPath || !record.artifactDigest || !record.artifactBytes) {
      throw new Error("HEADLESS_ROUGH_CUT_EXPORT_NOT_REQUESTED: execution has no FCPXML artifact to publish");
    }
    if (!sameRevision(record.canonicalRevision, record.fcpxml.provenance.revision)) {
      throw new Error("HEADLESS_ROUGH_CUT_REVISION_MISMATCH: FCPXML provenance differs from the committed canonical revision");
    }
    if (record.fcpxml.destination.mode !== "versioned") {
      throw new Error("HEADLESS_ROUGH_CUT_TARGET_NOT_CREATE_ONLY: native delivery requires a versioned create-only project target");
    }
    if (resolve(artifactPath) !== record.artifactPath) {
      throw new Error("HEADLESS_ROUGH_CUT_ARTIFACT_TARGET_MISMATCH: requested path differs from the approved artifact path");
    }
    if (artifactDigest !== undefined && artifactDigest !== record.artifactDigest) {
      throw new Error("HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED: requested digest differs from the approved artifact digest");
    }

    const project = await this.open(record.projectId);
    if (project.timeline.sequence.id !== record.sequenceId
      || !sameRevision(project.timeline.revision, record.canonicalRevision)) {
      throw new Error("HEADLESS_ROUGH_CUT_STALE_REVISION: canonical project changed after the approved rough cut");
    }
    await this.verifyConnectedMediaMetadata(record.projectId, project.timeline);
    const readApprovedArtifact = async (): Promise<string> => {
      try {
        const file = await open(record.artifactPath!, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = await file.stat();
          if (!before.isFile() || before.size !== record.artifactBytes) throw new Error("invalid FCPXML file");
          const bytes = await file.readFile();
          const after = await file.stat();
          const current = await lstat(record.artifactPath!);
          if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
            || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
            || !current.isFile() || current.dev !== after.dev || current.ino !== after.ino
            || current.size !== after.size || current.mtimeMs !== after.mtimeMs || current.ctimeMs !== after.ctimeMs
            || bytes.length !== record.artifactBytes || createHash("sha256").update(bytes).digest("hex") !== record.artifactDigest) {
            throw new Error("FCPXML differs from the approved artifact");
          }
          return bytes.toString("utf8");
        } finally {
          await file.close();
        }
      } catch (cause) {
        throw new Error("HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED: approved FCPXML is missing or has changed", { cause });
      }
    };
    const artifact = await readApprovedArtifact();
    const approvedSnapshot = FcpxmlDocumentAdapter.readProjectFromContent(record.artifactPath, artifact, {
      allowMissingImmutableIdsForReadback: true,
    });
    const referencedMediaIds = new Set([
      ...approvedSnapshot.timeline.clips.map(({ mediaId }) => mediaId),
      ...approvedSnapshot.timeline.storyElements.map(({ mediaId }) => mediaId),
    ].filter((mediaId): mediaId is string => mediaId !== undefined));
    const approvedSources = approvedSnapshot.media
      .filter(({ mediaId }) => referencedMediaIds.has(mediaId))
      .map(({ source }) => resolve(source));
    const digestBySource = new Map(project.timeline.resources
      .filter((resource) => resource.source && resource.sourceDigest)
      .map((resource) => [resolveMediaSource(resource.source!, record.artifactPath!), resource.sourceDigest!]));
    const sourceMediaDigests = [...new Set(approvedSources)].sort().map((source) => {
      const sha256 = digestBySource.get(source);
      if (!sha256) {
        throw new Error(`HEADLESS_ROUGH_CUT_SOURCE_MEDIA_DIGEST_UNAVAILABLE: no approved source digest is bound to ${source}`);
      }
      return { source, sha256 };
    });
    const render = await this.inspectRender(record.renderId);
    if (render.status !== "passed" || render.projectId !== record.projectId || render.sequenceId !== record.sequenceId
      || !sameRevision(render.requestedRevision, record.canonicalRevision)) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH: render evidence does not match the approved revision");
    }
    const outcome = render.outcome as FramekitRenderAndVerifyResult | undefined;
    const plan = outcome?.plan;
    const verifiedArtifact = outcome?.verification?.artifact;
    if (outcome?.status !== "passed" || outcome.verification?.status !== "passed" || !verifiedArtifact
      || !Array.isArray(outcome.verification.checks) || !outcome.verification.checks.length || outcome.verification.checks.some((check) => check?.passed !== true)
      || verifiedArtifact.fileDigest !== record.renderArtifact?.digest || verifiedArtifact.sizeBytes !== record.renderArtifact?.bytes
      || typeof verifiedArtifact.path !== "string" || resolve(verifiedArtifact.path) !== resolve(record.outputIntent.render.outputPath)
      || !plan || typeof plan !== "object" || outcome.render?.status !== "rendered"
      || outcome.render.contractVersion !== plan.contractVersion || outcome.render.verificationRequired !== true
      || typeof record.renderer?.id !== "string" || !record.renderer.id.trim()
      || typeof record.renderer?.version !== "string" || !record.renderer.version.trim()
      || stableJson(record.renderer) !== stableJson(plan.renderer)
      || stableJson(plan.capabilities?.renderer) !== stableJson(plan.renderer)
      || stableJson(outcome.render?.renderer) !== stableJson(plan.renderer)
      || outcome.render?.planDigest !== plan.planDigest
      || stableJson(plan.target) !== stableJson({ projectId: record.projectId, sequenceId: record.sequenceId })
      || stableJson(outcome.render?.target) !== stableJson(plan.target)
      || stableJson(plan.projectRevision) !== stableJson(record.canonicalRevision)
      || stableJson(outcome.render?.projectRevision) !== stableJson(record.canonicalRevision)
      || stableJson(plan.parameters) !== stableJson(record.outputIntent.render)
      || stableJson(outcome.render?.output) !== stableJson({ path: record.outputIntent.render.outputPath, format: record.outputIntent.render.format })
      || !plan.timeline || typeof plan.timeline !== "object" || Array.isArray(plan.timeline)
      || stableJson(plan.timeline.revision) !== stableJson(record.canonicalRevision)
      || timelineIrDigest(plan.timeline) !== timelineIrDigest(project.timeline)) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH: render font, plan or verification differs from the approved preview");
    }
    const { planDigest, ...planBase } = plan;
    if (typeof planDigest !== "string" || hash(stableJson(planBase)) !== planDigest) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH: render font or plan is invalid");
    }
    if (project.timeline.sequence.titles?.length && (!approval.titleFont
      || plan.capabilities?.titleFontDigest !== approval.titleFont.digest
      || stableJson(plan.capabilities?.titleFontFace) !== stableJson(approval.titleFont.face)
      || stableJson(plan.renderer) !== stableJson(approval.titleFont.renderer))) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH: render font differs from the approved preview");
    }
    const boundRender = record.renderArtifact;
    if (!boundRender || typeof boundRender.path !== "string" || resolve(boundRender.path) !== resolve(record.outputIntent.render.outputPath)
      || !/^[a-f0-9]{64}$/.test(boundRender.digest) || !Number.isSafeInteger(boundRender.bytes) || boundRender.bytes <= 0) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH: render artifact identity is missing or invalid");
    }
    try {
      const file = await open(boundRender.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await file.stat();
        if (!before.isFile()) throw new Error("render artifact is not a regular file");
        const digest = createHash("sha256");
        for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk as Buffer);
        const after = await file.stat();
        const current = await lstat(boundRender.path);
        if (!before.isFile() || before.size !== boundRender.bytes || before.dev !== after.dev || before.ino !== after.ino
          || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
          || !current.isFile() || current.dev !== after.dev || current.ino !== after.ino || current.size !== after.size
          || current.mtimeMs !== after.mtimeMs || current.ctimeMs !== after.ctimeMs || digest.digest("hex") !== boundRender.digest) {
          throw new Error("render bytes differ from the verified artifact");
        }
      } finally {
        await file.close();
      }
    } catch (cause) {
      throw new Error("HEADLESS_ROUGH_CUT_RENDER_CHANGED: verified render is missing or has changed", { cause });
    }
    await readApprovedArtifact();
    if (!record.fcpxml.target.libraryUid?.trim()
      || !record.fcpxml.destination.projectUid?.trim()
      || !record.fcpxml.destination.sequenceUid?.trim()) {
      throw new Error("HEADLESS_ROUGH_CUT_TARGET_INVALID: approved FCPXML has no explicit library, project, and sequence target");
    }

    return {
      executionId,
      ...(record.outputIntent.delivery ? { delivery: structuredClone(record.outputIntent.delivery) } : {}),
      sourceTransactionId: `headless-rough-cut:${executionId}`,
      projectId: record.projectId,
      sequenceId: record.sequenceId,
      sourceRevision: structuredClone(record.sourceRevision),
      canonicalRevision: structuredClone(record.canonicalRevision),
      planDigest: record.planDigest,
      renderId: record.renderId,
      renderer: structuredClone(record.renderer),
      renderArtifact: structuredClone(boundRender),
      ...(project.timeline.sequence.titles?.length && approval.titleFont ? { titleFont: structuredClone(approval.titleFont) } : {}),
      artifactPath: record.artifactPath,
      artifactDigest: record.artifactDigest,
      sourceAudioPolicy: record.outputIntent.sourceAudioPolicy,
      target: structuredClone(record.fcpxml.target),
      destination: structuredClone(record.fcpxml.destination),
      coverage: structuredClone(record.fcpxml.coverage),
      provenance: structuredClone(record.provenance),
      targetLibraryUid: record.fcpxml.target.libraryUid,
      sourceMediaDigests,
    };
  }

  public async verifyPublishableRoughCutTransaction(
    request: HeadlessRoughCutPublishVerificationRequest,
  ): Promise<HeadlessRoughCutPublishProof> {
    const prefix = "headless-rough-cut:";
    if (!request.sourceTransactionId.startsWith(prefix)) {
      throw new Error("HEADLESS_ROUGH_CUT_EXECUTION_INVALID: source transaction is not a rough-cut execution");
    }
    return this.verifyPublishableRoughCut(
      request.sourceTransactionId.slice(prefix.length),
      request.artifactPath,
      request.artifactDigest,
    );
  }

  private async prepareRender(
    projectId: string,
    sequenceId: string,
    parameters: FramekitRenderParameters,
    expectedRevision?: ContextRevision,
  ) {
    const project = await this.open(projectId);
    await this.assertOutputSeparation(project, [parameters.outputPath]);
    const request = createFramekitRenderRequest({
      timeline: project.timeline,
      target: { projectId, sequenceId },
      ...(expectedRevision ? { revision: expectedRevision } : {}),
      parameters,
    });
    if ((project.timeline.sequence.titles ?? []).some((title) => !title.font)) {
      throw new Error("HEADLESS_TITLE_FONT_UNBOUND: every title must bind an approved font before rendering");
    }
    await this.verifyConnectedMediaMetadata(projectId, project.timeline);
    return request;
  }

  public async inspectRenderReadiness(...args: Parameters<HeadlessProjectService["render"]>) {
    if (!this.renderer || !this.verifier) return "blocked";
    if (!this.renderer.inspectReadiness || !this.verifier.inspectReadiness) return "unknown";
    const request = await this.prepareRender(...args);
    const plan = createFramekitRenderPlan(request, this.renderer.capabilities(request));
    await this.renderer.inspectReadiness(plan);
    await this.verifier.inspectReadiness(plan);
    return "ready";
  }

  public async render(
    projectId: string,
    sequenceId: string,
    parameters: FramekitRenderParameters,
    expectedRevision?: ContextRevision,
  ): Promise<HeadlessRenderRecord> {
    if (!this.renderer || !this.verifier) throw new Error("HEADLESS_RENDER_UNAVAILABLE: renderer and verifier are not configured");
    const request = await this.prepareRender(projectId, sequenceId, parameters, expectedRevision);
    const outcome = await renderAndVerifyFramekitProject(request, this.renderer, this.verifier);
    const renderId = `render-${randomUUID()}`;
    const record: HeadlessRenderRecord = {
      renderId,
      projectId,
      sequenceId,
      requestedRevision: request.projectRevision,
      createdAt: this.clock(),
      status: outcome.status,
      outcome,
    };
    await this.saveRender(record);
    return record;
  }

  public async inspectRender(renderId: string): Promise<HeadlessRenderRecord> {
    validateRenderId(renderId);
    try {
      return JSON.parse(await readFile(join(this.directory, `${renderId}.json`), "utf8")) as HeadlessRenderRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`HEADLESS_RENDER_NOT_FOUND: render record does not exist: ${renderId}`);
      throw error;
    }
  }

  /** Recheck current bytes against a historical record; this does not authenticate that record. */
  public async reverifyRender(renderId: string): Promise<HeadlessRenderReverification> {
    const notice = "Point-in-time artifact check against a historical record; it does not authenticate the record, editing approvals, brief conformance, or native execution.";
    const unavailable = (): HeadlessRenderReverification => ({ renderId, status: "unavailable", notice });
    validateRenderId(renderId);
    if (!this.verifier) return unavailable();
    let record: HeadlessRenderRecord;
    try { record = await this.inspectRender(renderId); }
    catch (error) { if (isMissingHeadlessRenderRecord(error)) return unavailable(); throw error; }
    if (!record || record.renderId !== renderId || record.status !== "passed" || !record.outcome || typeof record.outcome !== "object") return unavailable();
    const outcome = record.outcome as FramekitRenderAndVerifyResult;
    if (!outcome.plan || record.projectId !== outcome.plan.target?.projectId || record.sequenceId !== outcome.plan.target?.sequenceId
      || !isDeepStrictEqual(record.requestedRevision, outcome.plan.projectRevision)) return unavailable();
    const observation = await reverifyBriefArtifactObservation(outcome, this.verifier);
    if (!observation) return unavailable();
    try {
      if (!isDeepStrictEqual(record, await this.inspectRender(renderId))) return unavailable();
    } catch (error) { if (isMissingHeadlessRenderRecord(error)) return unavailable(); throw error; }
    return { renderId, status: "verified", observation, notice };
  }

  /** Inspect actual rendered frames without editing the project or trusting a stale artifact. */
  public async renderFrames(renderId: string, selection: { times?: number[]; titleOffset?: number; titlePhase?: "early" | "middle" | "late" }, signal?: AbortSignal) {
    selection = structuredClone(selection);
    const { times: requested, titleOffset, titlePhase } = selection;
    if ((requested === undefined) === (titleOffset === undefined)
      || (requested !== undefined && (!Array.isArray(requested) || requested.length < 1 || requested.length > 12 || requested.some((time) => !Number.isFinite(time) || time < 0)))
      || (titleOffset !== undefined && (!Number.isSafeInteger(titleOffset) || titleOffset < 0))
      || (titlePhase !== undefined && (titleOffset === undefined || !["early", "middle", "late"].includes(titlePhase)))) {
      throw new Error("HEADLESS_RENDER_FRAMES_INVALID: provide times or a title offset");
    }
    if (!this.frameExtractor) throw new Error("HEADLESS_RENDER_FRAMES_UNAVAILABLE: frame extraction is not configured");
    const record = await this.inspectRender(renderId);
    const before = await this.reverifyRender(renderId);
    if (before.status !== "verified" || !before.observation || !isDeepStrictEqual(record, await this.inspectRender(renderId))) {
      throw new Error("HEADLESS_RENDER_FRAMES_UNAVAILABLE: artifact could not be reverified");
    }
    const outcome = record.outcome as FramekitRenderAndVerifyResult;
    const path = outcome.render?.output?.path;
    if (!path || !outcome.plan) throw new Error("HEADLESS_RENDER_FRAMES_UNAVAILABLE: rendered output path or plan is unavailable");
    const seconds = (value: { value: string; timescale: string }) => Number(value.value) / Number(value.timescale);
    const titles = [...(outcome.plan.timeline.sequence.titles ?? [])].sort((a, b) => seconds(a.startTime) - seconds(b.startTime) || a.id.localeCompare(b.id));
    if (titleOffset !== undefined && titleOffset >= titles.length) throw new Error("HEADLESS_RENDER_FRAMES_INVALID: title offset is outside the render");
    const selected = titleOffset === undefined ? undefined : titles.slice(titleOffset, titleOffset + 12);
    const phase = titlePhase ?? "middle";
    const fraction = phase === "early" ? 0.1 : phase === "late" ? 0.9 : 0.5;
    const samples = selected ? selected.map((title) => ({ requestedSeconds: seconds(title.startTime) + seconds(title.durationTime) * fraction, titleId: title.id, text: title.text, startSeconds: seconds(title.startTime), endSeconds: seconds(title.startTime) + seconds(title.durationTime), titlePhase: phase }))
      : requested!.map((requestedSeconds) => ({ requestedSeconds }));
    if (samples.some(({ requestedSeconds }) => !Number.isFinite(requestedSeconds) || requestedSeconds < 0 || requestedSeconds >= before.observation!.durationSeconds)) {
      throw new Error("HEADLESS_RENDER_FRAMES_INVALID: time is outside the rendered duration");
    }
    const images = await this.frameExtractor.extract(path, samples.map((sample) => sample.requestedSeconds), signal);
    const after = await this.reverifyRender(renderId);
    if (images.length !== samples.length || after.status !== "verified" || !isDeepStrictEqual(before.observation, after.observation)
      || !isDeepStrictEqual(record, await this.inspectRender(renderId))) throw new Error("HEADLESS_RENDER_FRAMES_UNAVAILABLE: artifact changed during frame extraction");
    return { renderId, artifactDigest: before.observation.fileDigest, revision: structuredClone(before.observation.revision), durationSeconds: before.observation.durationSeconds, samples, images,
      ...(selected ? { totalTitles: titles.length, hasMore: titleOffset! + selected.length < titles.length, ...(titleOffset! + selected.length < titles.length ? { nextTitleOffset: titleOffset! + selected.length } : {}) } : {}),
      notice: "Actual rendered frames are sampled for the requested times; they do not assess motion, audio, unsampled frames, or native editing." };
  }

  private async assertOutputSeparation(project: FramekitProjectDocument, paths: string[]): Promise<void> {
    const summaries = await this.list();
    const projects = await Promise.all(summaries.map((summary) => new FramekitProjectStore(summary.path).load()));
    // Keep the already validated snapshot even if the project changed during enumeration.
    await assertOutputSeparation([project, ...projects], this.protectedStateDirectory, paths);
  }

  private store(projectId: string): FramekitProjectStore {
    return new FramekitProjectStore(this.projectPath(projectId));
  }

  private snapshotStore(projectId: string, project: FramekitProjectDocument, lockedProject?: ProjectStore): ProjectStore {
    const store = lockedProject ?? this.store(projectId);
    return {
      create: (value) => store.create(value),
      load: async () => {
        const current = await store.load();
        if (!sameRevision(current.timeline.revision, project.timeline.revision)
          || sceneDigest(current) !== sceneDigest(project)
          || timelineIrDigest(current.timeline) !== timelineIrDigest(project.timeline)) {
          throw new Error("HEADLESS_PROJECT_STALE: project changed after media validation");
        }
        return current;
      },
      save: (value, expectedRevision) => store.save(value, expectedRevision),
    };
  }

  private projectPath(projectId: string): string {
    validateProjectId(projectId);
    return join(this.directory, `${projectId}.json`);
  }

  private executionPath(executionId: string): string {
    validateExecutionId(executionId);
    return join(this.directory, `${executionId}.json`);
  }

  private approvalPath(planDigest: string): string {
    validatePlanDigest(planDigest);
    return join(this.directory, `${planDigest}.approval.json`);
  }

  private async saveRender(record: HeadlessRenderRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const path = join(this.directory, `${record.renderId}.json`);
    await publishHistory(path, `${JSON.stringify(record)}\n`);
  }

  private async saveRoughCutExecution(record: Omit<HeadlessRoughCutExecutionRecord, "evidenceDigest">): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const execution = { ...record, evidenceDigest: hash(stableJson(record)) };
    const path = this.executionPath(record.executionId);
    await publishHistory(path, `${JSON.stringify(execution)}\n`);
  }

  private async saveRoughCutApproval(record: Omit<HeadlessRoughCutApprovalRecord, "evidenceDigest">): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const approval = { ...record, evidenceDigest: hash(stableJson(record)) };
    const path = this.approvalPath(record.planDigest);
    await publishHistory(path, `${JSON.stringify(approval)}\n`, true);
  }

  private async readRoughCutApproval(planDigest: string): Promise<HeadlessRoughCutApprovalRecord> {
    const approval = JSON.parse(await readFile(this.approvalPath(planDigest), "utf8")) as HeadlessRoughCutApprovalRecord;
    const { evidenceDigest, ...unsignedApproval } = approval;
    const { planDigest: storedDigest, ...digestFields } = unsignedApproval;
    if (approval.schemaVersion !== 1 || storedDigest !== planDigest
      || !evidenceDigest || hash(stableJson(unsignedApproval)) !== evidenceDigest
      || hash(stableJson(digestFields)) !== planDigest) {
      throw new Error(`HEADLESS_ROUGH_CUT_APPROVAL_INVALID: persisted approval is invalid for ${planDigest}`);
    }
    return approval;
  }

  private async prepareRoughCut(request: HeadlessRoughCutRequest): Promise<PreparedRoughCut> {
    const project = await this.open(request.projectId);
    if (project.timeline.sequence.id !== request.sequenceId) {
      throw new Error("HEADLESS_ROUGH_CUT_TARGET_MISMATCH: sequenceId does not match the persisted project");
    }
    if (!sameRevision(project.timeline.revision, request.plan.revision)) {
      throw new Error("HEADLESS_ROUGH_CUT_STALE_REVISION: rough-cut plan revision does not match the persisted project");
    }
    await this.assertOutputSeparation(project, [request.render.outputPath, ...(request.fcpxml ? [request.fcpxml.path] : [])]);
    if (!request.plan.shots.length) throw new Error("HEADLESS_ROUGH_CUT_EMPTY_PLAN: rough-cut plan must contain at least one shot");
    const operations = structuredClone(request.operations ?? []);
    validateMediaReferences(operations, project.timeline);
    const sourceAudioPolicy = request.sourceAudioPolicy ?? "preserve-and-mix";
    const straightCuts = !project.timeline.sequence.transitions?.length && !operations.some(op => op.type === "add-transition");
    const outputIntent = {
      ...(request.delivery ? { delivery: structuredClone(request.delivery) } : {}),
      sourceAudioPolicy,
      render: structuredClone(request.render),
      ...(request.fcpxml ? { fcpxml: {
        path: request.fcpxml.path,
        target: structuredClone(request.fcpxml.target),
        overwrite: request.fcpxml.overwrite === true,
      } } : {}),
    };
    const inputDigest = digestRoughCutPlan(request.plan, operations, outputIntent);
    const existingOccurrenceIds = new Set(project.timeline.sequence.occurrences.map(({ id }) => id));
    const resourceByMediaId = new Map(project.timeline.resources.map((resource) => [resource.id, resource]));
    const hasPrimaryStoryContent = project.timeline.sequence.occurrences.some(({ track }) => track === 0)
      || project.timeline.sequence.storyElements.length > 0;
    const provenance: HeadlessRoughCutShotProvenance[] = [];
    const planOperations: TimelineIrEditOperation[] = [];
    for (const shot of request.plan.shots) {
      const shotWithEvidence = shot as RoughCutShotWithEvidence;
      const baseOccurrenceId = `rough-cut-${shot.order}`;
      let occurrenceId = baseOccurrenceId;
      let suffix = 2;
      while (existingOccurrenceIds.has(occurrenceId)) {
        occurrenceId = `${baseOccurrenceId}-${suffix++}`;
      }
      existingOccurrenceIds.add(occurrenceId);
      const resource = resourceByMediaId.get(shot.sourceIdentity.mediaId);
      if (!resource) throw new Error(`HEADLESS_ROUGH_CUT_SOURCE_NOT_FOUND: ${shot.sourceIdentity.mediaId}`);
      assertSourceIdentity(resource, shot.sourceIdentity);
      assertSourceRange(resource, shot.range);
      const sourceRange = alignInferredRoughCutRange(resource, shot.range, project.timeline.sequence.frameDuration, !!shot.visualEvidence);
      assertSourceRange(resource, sourceRange);
      const sourceStartTime = sourceRange.startTime ?? secondsToRational(sourceRange.start);
      const durationTime = sourceRange.durationTime ?? secondsToRational(sourceRange.end - sourceRange.start);
      const sourceRate = resource.metadata?.streams.find(stream => stream.kind === "video")?.frameRate;
      const outputRate = request.render.frameRate;
      const appendToPrimaryStoryline = hasPrimaryStoryContent || planOperations.length > 0;
      planOperations.push({
        type: "insert-occurrence",
        ...(appendToPrimaryStoryline ? { placement: "append" as const } : {}),
        occurrence: {
          id: occurrenceId,
          name: `Rough cut ${shot.order}: ${shot.rationale}`,
          startTime: { value: "0", timescale: "1" },
          durationTime,
          sourceStartTime,
          track: 0,
          role: "video",
          mediaId: resource.id,
          binding: { provider: "framekit.rough-cut", kind: "occurrence", identity: `${inputDigest}:${shot.order}` },
        },
      });
      provenance.push({
        order: shot.order,
        occurrenceId,
        mediaId: resource.id,
        sourceIdentity: structuredClone(shot.sourceIdentity),
        sourceRange: structuredClone(sourceRange),
        ...(straightCuts && sourceRate && compareRationalTimes(sourceRate, outputRate) !== 0 ? {
          conform: { sourceRate: structuredClone(sourceRate), outputRate: structuredClone(outputRate), sampling: VIDEO_SAMPLING },
        } : {}),
        confidence: shot.confidence,
        matchedProperties: [...shot.matchedProperties],
        rationale: shot.rationale,
        ...(shot.visualEvidence ? { visualEvidence: structuredClone(shot.visualEvidence) } : {}),
        ...(shotWithEvidence.evidence ? { evidence: structuredClone(shotWithEvidence.evidence) } : {}),
      });
    }
    // An existing bound title requires newly added titles to carry the same
    // selected font before the first FCPXML compilation and transaction replay.
    const existingTitles = project.timeline.sequence.titles ?? [];
    if (existingTitles.some((title) => title.font) && operations.some((operation) => operation.type === "add-title" && !operation.title.font)) {
      const selected = this.selectTitleFont([
        ...existingTitles.map((title) => title.text),
        ...operations.flatMap((operation) => operation.type === "add-title" ? [operation.title.text] : []),
      ]);
      for (const operation of operations) {
        if (operation.type === "add-title" && !operation.title.font) operation.title.font = structuredClone(selected);
      }
    }
    const editOperations = [...planOperations, ...operations];
    const command: ProjectEditCommand = {
      schemaVersion: 1,
      target: { projectId: request.projectId, sequenceId: request.sequenceId },
      expectedRevision: structuredClone(request.plan.revision),
      operations: editOperations,
    };
    return { command, inputDigest, provenance, outputIntent, project };
  }

  private async previewPreparedRoughCut(
    request: HeadlessRoughCutRequest,
    prepared: PreparedRoughCut,
    timestamp: string,
    transaction = new ProjectTransactionService(this.snapshotStore(request.projectId, prepared.project), { clock: () => timestamp }),
  ): Promise<{ preview: ProjectEditPreview; fcpxml: TimelineIrToFcpxmlResult | undefined }> {
    const rawPreview = await transaction.preview(prepared.command);
    await this.verifyConnectedMediaMetadata(request.projectId, rawPreview.after.timeline);
    const canonicalRevision: ContextRevision = {
      id: `ir:${timelineIrDigest(rawPreview.after.timeline)}`,
      sequence: rawPreview.before.timeline.revision.sequence + 1,
      timestamp,
    };
    const canonicalTimeline = structuredClone(rawPreview.after.timeline);
    canonicalTimeline.revision = canonicalRevision;
    const preview: ProjectEditPreview = {
      ...rawPreview,
      after: { ...rawPreview.after, timeline: canonicalTimeline },
    };
    // Check the final placements after append and any extra edit operations.
    // A source in-point never has to land on either delivery grid.
    const sequence = canonicalTimeline.sequence;
    const rate = request.render.frameRate;
    const outputUnit = { value: rate.timescale, timescale: rate.value };
    for (const clip of sequence.occurrences.filter(item => item.track === 0)) {
      for (const [clock, unit] of [["sequence", sequence.frameDuration], ["output", outputUnit]] as const) {
        if ([clip.startTime, clip.durationTime].some(time => compareRationalTimes(time, nearestFrameTime(time, unit)) !== 0)) {
          throw new Error(`HEADLESS_ROUGH_CUT_RANGE_INVALID: ${clip.id} must start and end on whole ${clock} frames (${unit.value}/${unit.timescale}s each). Choose a representable duration and preview again.`);
        }
      }
    }
    await this.verifyDissolveMetadata(canonicalTimeline);
    const fcpxml = request.fcpxml ? compileTimelineIrToFcpxml(canonicalTimeline, {
      target: request.fcpxml.target,
      sequenceDimensions: request.render,
    }) : undefined;
    return { preview, fcpxml };
  }

  private async verifyConnectedMediaMetadata(projectId: string, timeline: TimelineIr, previousTimeline?: TimelineIr): Promise<void> {
    const resources = connectedMediaToVerify(timeline, previousTimeline);
    if (!resources.length) return;
    if (!this.mediaProbe) throw new Error("HEADLESS_MEDIA_PROBE_UNAVAILABLE: connected media require a source metadata probe");
    await new LocalMediaRegistrar(this.store(projectId), this.mediaProbe).verifyMetadata(resources);
  }

  private async verifyDissolveMetadata(timeline: TimelineIr): Promise<void> {
    if (!timeline.sequence.transitions?.length) return;
    if (!this.mediaProbe) throw new Error("HEADLESS_MEDIA_PROBE_UNAVAILABLE: dissolve handoff requires a source metadata probe");
    const ids = new Set(timeline.sequence.occurrences.map((occurrence) => occurrence.mediaId).filter((id): id is string => id !== undefined));
    const resources = timeline.resources.filter((resource) => ids.has(resource.id));
    if (resources.length !== ids.size) throw new Error("MEDIA_METADATA_CHANGED: dissolve source metadata is unavailable");
    await new LocalMediaRegistrar(this.store(timeline.project.id), this.mediaProbe).verifyMetadata(resources);
  }
}

async function publishHistory(path: string, contents: string, allowIdentical = false): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { encoding: "utf8", flag: "wx" });
    try {
      // Linking a fully written file fails atomically if the destination exists.
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (allowIdentical && await readFile(path, "utf8") === contents) return;
      throw new Error("HEADLESS_HISTORY_COLLISION: history destination already exists", { cause: error });
    }
  } finally {
    try { await unlink(temporary); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

interface PreparedRoughCut {
  project: FramekitProjectDocument;
  command: ProjectEditCommand;
  inputDigest: string;
  provenance: HeadlessRoughCutShotProvenance[];
  outputIntent: HeadlessRoughCutPreview["outputIntent"];
}

function createRoughCutApproval(
  fields: Omit<HeadlessRoughCutApprovalRecord, "schemaVersion" | "planDigest" | "evidenceDigest">,
): Omit<HeadlessRoughCutApprovalRecord, "evidenceDigest"> {
  const digestFields = { schemaVersion: 1 as const, ...fields };
  const planDigest = hash(stableJson(digestFields));
  return { ...digestFields, planDigest };
}

function digestRoughCutPlan(
  plan: RoughCutPlan,
  operations: TimelineIrEditOperation[],
  outputIntent: HeadlessRoughCutPreview["outputIntent"],
): string {
  return createHash("sha256").update(stableJson({ plan, operations, outputIntent })).digest("hex");
}

function sceneDigest(project: FramekitProjectDocument) {
  return createHash("sha256").update(stableJson(project.scenes ?? null)).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value).filter(([, child]) => child !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(",")}}`;
}

function assertSourceIdentity(resource: TimelineIr["resources"][number], source: RoughCutPlan["shots"][number]["sourceIdentity"]): void {
  if (resource.source !== source.source) throw new Error(`HEADLESS_ROUGH_CUT_SOURCE_MISMATCH: source path differs for ${source.mediaId}`);
  if (source.sourceDigest !== undefined && resource.sourceDigest !== source.sourceDigest) {
    throw new Error(`HEADLESS_ROUGH_CUT_SOURCE_MISMATCH: source digest differs for ${source.mediaId}`);
  }
  if (source.mediaKind !== undefined && resource.mediaKind !== source.mediaKind) {
    throw new Error(`HEADLESS_ROUGH_CUT_SOURCE_MISMATCH: media kind differs for ${source.mediaId}`);
  }
  if (resource.mediaKind !== "video") throw new Error(`HEADLESS_ROUGH_CUT_VIDEO_REQUIRED: ${source.mediaId}`);
  if (source.duration !== undefined && resource.metadata?.durationTime !== undefined
    && Math.abs(source.duration - rationalSeconds(resource.metadata.durationTime)) > 0.01) {
    throw new Error(`HEADLESS_ROUGH_CUT_SOURCE_MISMATCH: source duration differs for ${source.mediaId}`);
  }
}

function assertSourceRange(
  resource: TimelineIr["resources"][number],
  range: RoughCutPlan["shots"][number]["range"],
): void {
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 || range.end <= range.start) {
    throw new Error("HEADLESS_ROUGH_CUT_RANGE_INVALID: source range must be finite and non-empty");
  }
  if (resource.metadata?.durationTime !== undefined && range.end > rationalSeconds(resource.metadata.durationTime) + 0.001) {
    throw new Error(`HEADLESS_ROUGH_CUT_RANGE_INVALID: source range exceeds ${resource.id}`);
  }
  const sourceStartTime = range.startTime ?? secondsToRational(range.start);
  const durationTime = range.durationTime ?? secondsToRational(range.end - range.start);
  if (rationalSeconds(sourceStartTime) < 0 || rationalSeconds(durationTime) <= 0
    || Math.abs(rationalSeconds(sourceStartTime) - range.start) > 0.001
    || Math.abs(rationalSeconds(durationTime) - (range.end - range.start)) > 0.001) {
    throw new Error("HEADLESS_ROUGH_CUT_RANGE_INVALID: rational source range must be non-negative and non-empty");
  }
}

function alignInferredRoughCutRange(
  resource: TimelineIr["resources"][number],
  range: RoughCutPlan["shots"][number]["range"],
  sequenceFrameDuration: TimelineIr["sequence"]["frameDuration"],
  visual: boolean,
): RoughCutPlan["shots"][number]["range"] {
  if ((!visual && (range.startTime !== undefined || range.durationTime !== undefined))
    || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) {
    return structuredClone(range);
  }
  const frameRate = resource.metadata?.streams.find((stream) => stream.kind === "video" && stream.frameRate)?.frameRate;
  if (!frameRate || BigInt(frameRate.value) <= 0n || BigInt(frameRate.timescale) <= 0n
    || BigInt(sequenceFrameDuration.value) <= 0n || BigInt(sequenceFrameDuration.timescale) <= 0n) {
    return structuredClone(range);
  }
  const sourceFrameDuration = { value: frameRate.timescale, timescale: frameRate.value };
  const lower = range.startTime ?? secondsToRational(range.start);
  let startTime = nearestFrameTime(lower, sourceFrameDuration);
  if (visual && rationalSeconds(startTime) < range.start) startTime = addRationalTimes(startTime, sourceFrameDuration);
  const upper = range.startTime && range.durationTime
    ? addRationalTimes(range.startTime, range.durationTime) : secondsToRational(range.end);
  const sourceEndTime = visual ? upper : nearestFrameTime(upper, sourceFrameDuration);
  const available = subtractRationalTimes(sourceEndTime, startTime);
  let durationTime = nearestFrameTime(available, sequenceFrameDuration);
  if (visual && rationalSeconds(addRationalTimes(startTime, durationTime)) > range.end) {
    durationTime = subtractRationalTimes(durationTime, sequenceFrameDuration);
  }
  if (resource.metadata?.durationTime !== undefined) {
    const available = subtractRationalTimes(resource.metadata.durationTime, startTime);
    const maxDuration = floorFrameTime(available, sequenceFrameDuration);
    if (compareRationalTimes(durationTime, maxDuration) > 0) durationTime = maxDuration;
  }
  if (BigInt(durationTime.value) <= 0n) {
    throw new Error("HEADLESS_ROUGH_CUT_RANGE_INVALID: frame alignment produced an empty source range");
  }
  const endTime = addRationalTimes(startTime, durationTime);
  return {
    ...structuredClone(range),
    start: rationalSeconds(startTime),
    end: rationalSeconds(endTime),
    startTime,
    durationTime,
  };
}

function floorFrameTime(
  time: { value: string; timescale: string },
  frameDuration: { value: string; timescale: string },
): { value: string; timescale: string } {
  const numerator = BigInt(time.value) * BigInt(frameDuration.timescale);
  const denominator = BigInt(time.timescale) * BigInt(frameDuration.value);
  const frames = numerator > 0n ? numerator / denominator : 0n;
  return normalizeRationalTime(frames * BigInt(frameDuration.value), BigInt(frameDuration.timescale));
}

function nearestFrameTime(
  time: { value: string; timescale: string },
  frameDuration: { value: string; timescale: string },
): { value: string; timescale: string } {
  const timeValue = BigInt(time.value);
  const timeScale = BigInt(time.timescale);
  const frameValue = BigInt(frameDuration.value);
  const frameScale = BigInt(frameDuration.timescale);
  const numerator = timeValue * frameScale;
  const denominator = timeScale * frameValue;
  const frameCount = (numerator * 2n + denominator) / (denominator * 2n);
  return normalizeRationalTime(frameCount * frameValue, frameScale);
}

function compareRationalTimes(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): number {
  const difference = BigInt(left.value) * BigInt(right.timescale) - BigInt(right.value) * BigInt(left.timescale);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function subtractRationalTimes(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): { value: string; timescale: string } {
  const leftValue = BigInt(left.value);
  const leftScale = BigInt(left.timescale);
  const rightValue = BigInt(right.value);
  const rightScale = BigInt(right.timescale);
  return normalizeRationalTime(leftValue * rightScale - rightValue * leftScale, leftScale * rightScale);
}

function addRationalTimes(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): { value: string; timescale: string } {
  const leftValue = BigInt(left.value);
  const leftScale = BigInt(left.timescale);
  const rightValue = BigInt(right.value);
  const rightScale = BigInt(right.timescale);
  return normalizeRationalTime(leftValue * rightScale + rightValue * leftScale, leftScale * rightScale);
}

function normalizeRationalTime(value: bigint, timescale: bigint): { value: string; timescale: string } {
  const divisor = greatestCommonDivisorBigInt(value < 0n ? -value : value, timescale);
  return { value: String(value / divisor), timescale: String(timescale / divisor) };
}

function greatestCommonDivisorBigInt(left: bigint, right: bigint): bigint {
  let a = left;
  let b = right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a || 1n;
}

function secondsToRational(seconds: number): { value: string; timescale: string } {
  const timescale = 1_000_000;
  const value = Math.round(seconds * timescale);
  const divisor = greatestCommonDivisor(Math.abs(value), timescale);
  return { value: String(value / divisor), timescale: String(timescale / divisor) };
}

function rationalSeconds(time: { value: string; timescale: string }): number {
  return Number(time.value) / Number(time.timescale);
}

function greatestCommonDivisor(left: number, right: number): number {
  while (right !== 0) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left || 1;
}

function sameRevision(left: TimelineIr["revision"], right: TimelineIr["revision"]): boolean {
  return left.id === right.id && left.sequence === right.sequence && left.timestamp === right.timestamp;
}

function selectFcpxmlMetadata(result: TimelineIrToFcpxmlResult): Pick<TimelineIrToFcpxmlResult, "digest" | "target" | "destination" | "coverage" | "provenance"> {
  return {
    digest: result.digest,
    target: structuredClone(result.target),
    destination: structuredClone(result.destination),
    coverage: structuredClone(result.coverage),
    provenance: structuredClone(result.provenance),
  };
}

// Resolve symlinked ancestors even for a destination that does not exist yet.
async function canonicalOutputPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(await canonicalOutputPath(parent), basename(absolute));
  }
}

async function sameExistingFile(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([stat(left), stat(right)]);
    return a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function stateTree(directory: string): Promise<{ directories: string[]; files: string[] }> {
  const directories: string[] = [];
  const files: string[] = [];
  const visited = new Set<string>();
  async function visit(path: string, root = false): Promise<void> {
    let canonical: string;
    try { canonical = await realpath(path); }
    catch (error) {
      if (root && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const info = await stat(canonical);
    if (!info.isDirectory()) { files.push(canonical); return; }
    directories.push(canonical);
    if (visited.has(canonical)) return;
    visited.add(canonical);
    for (const entry of await readdir(canonical, { withFileTypes: true })) {
      await visit(join(canonical, entry.name));
    }
  }
  await visit(directory, true);
  return { directories, files };
}

function isInside(directory: string, path: string): boolean {
  const fromDirectory = relative(directory, path);
  return !fromDirectory || (!isAbsolute(fromDirectory) && fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`));
}

async function assertOutputSeparation(projects: FramekitProjectDocument[], stateDirectory: string, paths: string[]): Promise<void> {
  const state = await canonicalOutputPath(stateDirectory);
  const outputs = await Promise.all(paths.map(canonicalOutputPath));
  const sources = await Promise.all(projects.flatMap((project) => project.timeline.resources)
    .filter((resource) => resource.sourceKind === "local-file" && resource.source)
    .map((resource) => canonicalOutputPath(resource.source!)));
  const protectedState = await stateTree(state);
  const lexicalState = resolve(stateDirectory);
  const collides = async (a: string, b: string) => a === b || await sameExistingFile(a, b);
  for (let index = 0; index < outputs.length; index++) {
    const output = outputs[index]!;
    if (isInside(lexicalState, resolve(paths[index]!)) || isInside(state, output)
      || protectedState.directories.some((directory) => isInside(directory, output))) {
      throw new Error("HEADLESS_OUTPUT_COLLISION: output is inside Framekit state");
    }
    for (const protectedFile of [...sources, ...protectedState.files]) {
      if (await collides(output, protectedFile)) throw new Error("HEADLESS_OUTPUT_COLLISION: output aliases protected state or registered media");
    }
  }
  for (let i = 0; i < outputs.length; i++) {
    for (let j = i + 1; j < outputs.length; j++) {
      if (await collides(outputs[i]!, outputs[j]!)) throw new Error("HEADLESS_OUTPUT_COLLISION: outputs alias each other");
    }
  }
}

async function writeVerifiedFcpxml(path: string, xml: string, digest: string, overwrite: boolean): Promise<{ path: string; digest: string; bytes: number; verified: true }> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let persisted: string;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporary, xml, { encoding: "utf8", flag: "wx" });
    if (overwrite) await rename(temporary, path);
    else await link(temporary, path);
    persisted = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new Error(`FCPXML_OUTPUT_EXISTS: destination already exists: ${path}; choose a new path or explicitly allow overwrite`, { cause: error });
    throw new Error(`FCPXML_OUTPUT_FAILED: could not write or verify ${path}; check the destination and permissions`, { cause: error });
  } finally {
    await unlink(temporary).catch(() => {});
  }
  const persistedDigest = createHash("sha256").update(persisted).digest("hex");
  if (persistedDigest !== digest) throw new Error("HEADLESS_ROUGH_CUT_FCPXML_VERIFY_FAILED: persisted XML digest differs from the compiled artifact");
  return { path, digest, bytes: Buffer.byteLength(persisted), verified: true };
}

function toSummary(project: FramekitProjectDocument, path: string): HeadlessProjectSummary {
  return {
    projectId: project.timeline.project.id,
    projectName: project.timeline.project.name,
    sequenceId: project.timeline.sequence.id,
    sequenceName: project.timeline.sequence.name,
    revision: project.timeline.revision,
    path,
  };
}

function validateProjectId(projectId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(projectId)) throw new Error("HEADLESS_PROJECT_INVALID: projectId must be a safe logical identifier");
}

function validateRenderId(renderId: string): void {
  if (!/^render-[0-9a-f-]{36}$/.test(renderId)) throw new Error("HEADLESS_RENDER_INVALID: renderId is invalid");
}

function validateExecutionId(executionId: string): void {
  if (!/^rough-cut-[0-9a-f-]{36}$/.test(executionId)) throw new Error("HEADLESS_ROUGH_CUT_EXECUTION_INVALID: executionId is invalid");
}

function validatePlanDigest(planDigest: string): void {
  if (!/^[a-f0-9]{64}$/.test(planDigest)) throw new Error("HEADLESS_ROUGH_CUT_APPROVAL_INVALID: planDigest is invalid");
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
