import { createConnection, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createProjectSelectionResult, withCanonicalTimelineMode, withCapabilityFamilies } from "@framekit/runtime";
import type {
  ContextRevision,
  EditOperation,
  EditorChange,
  EditorLiveState,
  EditorIdentity,
  RuntimeCapabilities,
  LiveEditorStatePort,
  ProjectCatalog,
  ProjectSnapshot,
  ProjectSelection,
  ProjectSelectionResult,
  RationalTime,
} from "@framekit/runtime";

export const FINAL_CUT_LIVE_PROTOCOL_VERSION = 1;

/** Shared deterministic endpoint used by both the Node client and Swift host. */
export const DEFAULT_FINAL_CUT_LIVE_SOCKET = join(
  homedir(),
  "Library/Containers/com.framekit.finalcut.workflow.extension/Data/framekit.sock",
);

export type FinalCutLiveMethod = "capabilities" | "state" | "changes" | "projects" | "select-project" | "snapshot" | "apply" | "restore" | "deliver-fcpxml";

export interface FinalCutFcpxmlDeliveryRequest {
  artifactPath: string;
  targetLibraryLocation?: string;
  activates: boolean;
}

export interface FinalCutFcpxmlDelivery {
  status: "dispatched" | "user-interaction-required" | "failed";
  route: "background-document-open";
  attempted: boolean;
  imported: boolean;
  requestedActivates: boolean;
  activation: "preserved" | "activated" | "unknown";
  ui: "none" | "prompted" | "displayed" | "unknown";
  target: {
    requestedLibraryLocation?: string;
    guarantee: "requested-unverified" | "unavailable";
  };
  error?: { code: string; message: string };
}

export interface FinalCutLiveRequest {
  version: number;
  id: string;
  method: FinalCutLiveMethod;
  afterSequence?: number;
  waitMs?: number;
  projectId?: string;
  sequenceId?: string;
  artifactPath?: string;
  targetLibraryLocation?: string;
  activates?: boolean;
  operation?: EditOperation;
  expectedRevision?: ContextRevision;
  snapshot?: ProjectSnapshot;
}

export type FinalCutLiveResponse =
  | {
      version: number;
      id: string;
      ok: true;
      result: {
        identity: EditorIdentity;
        capabilities: RuntimeCapabilities;
        state?: EditorLiveState;
        changes?: EditorChange[];
        catalog?: ProjectCatalog;
        snapshot?: ProjectSnapshot;
        revision?: ContextRevision;
        delivery?: FinalCutFcpxmlDelivery;
      };
    }
  | {
      version: number;
      id: string;
      ok: false;
      error: { code: string; message: string };
    };

export interface FinalCutLiveTransport {
  request(request: FinalCutLiveRequest): Promise<FinalCutLiveResponse>;
}

export interface FinalCutLiveInspection {
  identity: EditorIdentity;
  capabilities: RuntimeCapabilities;
}

const READ_ONLY_LIVE_METHODS = new Set<FinalCutLiveMethod>([
  "capabilities",
  "state",
  "changes",
  "projects",
  "snapshot",
]);
// The extension waits up to five seconds for NSWorkspace's completion handler.
const DOCUMENT_DELIVERY_TIMEOUT_MS = 7_000;

/** Newline-delimited JSON transport for the local Workflow Extension socket. */
export class UnixSocketFinalCutLiveTransport implements FinalCutLiveTransport {
  public constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = 2_000,
  ) {}

  public async request(request: FinalCutLiveRequest): Promise<FinalCutLiveResponse> {
    const attempts = READ_ONLY_LIVE_METHODS.has(request.method) ? 3 : 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.requestOnce(request);
      } catch (error) {
        lastError = error;
        if (attempt === attempts - 1) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private requestOnce(request: FinalCutLiveRequest): Promise<FinalCutLiveResponse> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = "";
      let socket: Socket | undefined;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (socket && !socket.destroyed) socket.destroy();
        callback();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error(`FINAL_CUT_LIVE_TIMEOUT: ${this.socketPath}`)));
      }, request.method === "deliver-fcpxml" ? Math.max(this.timeoutMs, DOCUMENT_DELIVERY_TIMEOUT_MS) : this.timeoutMs);

      socket = createConnection(this.socketPath);
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        socket?.write(`${JSON.stringify(request)}\n`);
      });
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        clearTimeout(timer);
        const line = buffer.slice(0, newline);
        finish(() => {
          try {
            resolve(JSON.parse(line) as FinalCutLiveResponse);
          } catch (error) {
            reject(new Error(`FINAL_CUT_LIVE_PROTOCOL: invalid JSON response (${String(error)})`));
          }
        });
      });
      socket.on("error", (error) => {
        clearTimeout(timer);
        finish(() => reject(new Error(`FINAL_CUT_LIVE_UNAVAILABLE: ${error.message}`)));
      });
      socket.on("end", () => {
        if (!settled) {
          clearTimeout(timer);
          finish(() => reject(new Error("FINAL_CUT_LIVE_PROTOCOL: bridge closed before response")));
        }
      });
    });
  }
}

export class NoActiveSequenceError extends Error {}

export class FinalCutLiveAdapter implements LiveEditorStatePort {
  private selectedTarget?: { projectId: string; sequenceId: string };

  public constructor(
    private readonly transport: FinalCutLiveTransport,
    private readonly socketPath = "configured-socket",
  ) {}

  public async inspect(): Promise<FinalCutLiveInspection> {
    const response = await this.request({ method: "capabilities" });
    return {
      identity: response.identity,
      capabilities: withCanonicalTimelineMode(withCapabilityFamilies(response.capabilities, {
        backend: response.identity.backend,
      })),
    };
  }

  public async getIdentity(): Promise<EditorIdentity> {
    return (await this.inspect()).identity;
  }

  public async getCapabilities(): Promise<RuntimeCapabilities> {
    return (await this.inspect()).capabilities;
  }

  public async read(): Promise<ProjectSnapshot> {
    return this.readProject();
  }

  public async readProject(): Promise<ProjectSnapshot> {
    const capabilities = await this.getCapabilities();
    if (!capabilities.editor.timelineSnapshotRead || capabilities.editor.canonicalTimelineMode === "metadata-only") {
      if (!capabilities.editor.projectCatalogRead || !capabilities.editor.projectSelection) {
        throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut canonical snapshot targeting");
      }
      throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut canonical snapshot");
    }
    const response = await this.request({ method: "snapshot" });
    if (!response.snapshot) throw new Error("FINAL_CUT_LIVE_PROTOCOL: snapshot response was empty");
    validateCanonicalSnapshot(response.snapshot);
    validateSnapshotTarget(response.snapshot, await this.listProjects());
    if (this.selectedTarget
      && (response.snapshot.projectId !== this.selectedTarget.projectId
        || response.snapshot.timeline.id !== this.selectedTarget.sequenceId)) {
      throw new Error("TARGET_MISMATCH: live canonical snapshot differs from the explicitly selected project and sequence");
    }
    return response.snapshot;
  }

  public async apply(operation: EditOperation, expectedRevision: ContextRevision): Promise<ContextRevision> {
    validateRevision(expectedRevision, "expected revision");
    const capabilities = await this.getCapabilities();
    if (capabilities.editor.canonicalTimelineMode !== "canonical-write") {
      throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut canonical mutation");
    }
    await this.assertSelectedTargetActive();
    const response = await this.request({ method: "apply", operation, expectedRevision });
    if (!response.revision) throw new Error("FINAL_CUT_LIVE_PROTOCOL: apply response revision was empty");
    validateRevision(response.revision, "apply response revision");
    if (
      response.revision.sequence <= expectedRevision.sequence
      || response.revision.id === expectedRevision.id
    ) {
      protocolError("apply response revision must advance expected revision");
    }
    return response.revision;
  }

  public async restore(snapshot: ProjectSnapshot, expectedRevision: ContextRevision): Promise<void> {
    const capabilities = await this.getCapabilities();
    if (capabilities.editor.canonicalTimelineMode !== "canonical-write") {
      throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut canonical rollback");
    }
    await this.assertSelectedTargetActive();
    if (this.selectedTarget && (snapshot.projectId !== this.selectedTarget.projectId || snapshot.timeline.id !== this.selectedTarget.sequenceId)) {
      throw new Error("TARGET_MISMATCH: rollback snapshot differs from the explicitly selected project and sequence");
    }
    await this.request({ method: "restore", snapshot, expectedRevision });
  }

  public async readLiveState(): Promise<EditorLiveState> {
    const response = await this.request({ method: "state" });
    if (!response.state) throw new Error("FINAL_CUT_LIVE_PROTOCOL: state response was empty");
    validateLiveState(response.state, "live state");
    return response.state;
  }

  public async liveChangesSince(revision: ContextRevision, waitMs = 0): Promise<EditorChange[]> {
    const response = await this.request({
      method: "changes",
      afterSequence: revision.sequence,
      waitMs,
    });
    const changes = response.changes ?? [];
    changes.forEach((change, index) => validateLiveChange(change, `live change ${index}`));
    return changes;
  }

  public async deliverFcpxml(request: FinalCutFcpxmlDeliveryRequest): Promise<FinalCutFcpxmlDelivery> {
    requireNonEmpty(request.artifactPath, "FCPXML artifact path");
    const response = await this.request({
      method: "deliver-fcpxml",
      artifactPath: request.artifactPath,
      ...(request.targetLibraryLocation ? { targetLibraryLocation: request.targetLibraryLocation } : {}),
      activates: request.activates,
    });
    if (!response.delivery) throw new Error("FINAL_CUT_LIVE_PROTOCOL: FCPXML delivery response was empty");
    validateFcpxmlDelivery(response.delivery, request);
    return response.delivery;
  }

  public async listProjects(): Promise<ProjectCatalog> {
    const response = await this.request({ method: "projects" });
    if (!response.catalog) throw new Error("FINAL_CUT_LIVE_PROTOCOL: project catalog response was empty");
    validateProjectCatalog(response.catalog);
    return response.catalog;
  }

  public async selectProject(selection: ProjectSelection): Promise<ProjectSelectionResult> {
    requireNonEmpty(selection.projectId, "selected project id");
    if (selection.sequenceId !== undefined) {
      requireNonEmpty(selection.sequenceId, "selected sequence id");
    }
    const response = await this.request({
      method: "select-project",
      projectId: selection.projectId,
      sequenceId: selection.sequenceId,
    });
    if (!response.catalog) throw new Error("FINAL_CUT_LIVE_PROTOCOL: project selection response was empty");
    validateProjectCatalog(response.catalog);
    validateProjectSelection(response.catalog, selection);
    if (!response.revision) throw new Error("FINAL_CUT_LIVE_PROTOCOL: project selection response revision was empty");
    validateRevision(response.revision, "project selection response revision");
    const result = createProjectSelectionResult(response.catalog, selection, response.revision);
    this.selectedTarget = { ...result.observedActiveTarget };
    return result;
  }

  private async assertSelectedTargetActive(): Promise<void> {
    const selected = this.selectedTarget;
    if (!selected) return;
    const catalog = await this.listProjects();
    if (this.selectedTarget !== selected
      || catalog.activeProjectId !== selected.projectId || catalog.activeSequenceId !== selected.sequenceId) {
      throw new Error("TARGET_MISMATCH: active project and sequence differ from the explicitly selected target");
    }
  }

  private async request(input: Pick<FinalCutLiveRequest, "method" | "afterSequence" | "waitMs" | "projectId" | "sequenceId" | "artifactPath" | "targetLibraryLocation" | "activates" | "operation" | "expectedRevision" | "snapshot">) {
    const response = await this.transport.request({
      version: FINAL_CUT_LIVE_PROTOCOL_VERSION,
      id: randomUUID(),
      ...input,
    });
    if (response.version !== FINAL_CUT_LIVE_PROTOCOL_VERSION) {
      throw new Error(`FINAL_CUT_LIVE_PROTOCOL: unsupported version ${response.version}`);
    }
    if (!response.ok) {
      if (input.method === "state" && response.error.code === "NO_ACTIVE_SEQUENCE") {
        throw new NoActiveSequenceError(`NO_ACTIVE_SEQUENCE: ${response.error.message}`);
      }
      throw new Error(`${response.error.code}: ${response.error.message}`);
    }
    return response.result;
  }
}

export function createFinalCutLiveAdapter(
  socketPath = process.env.FRAMEKIT_FINAL_CUT_SOCKET ?? DEFAULT_FINAL_CUT_LIVE_SOCKET,
): FinalCutLiveAdapter {
  return new FinalCutLiveAdapter(new UnixSocketFinalCutLiveTransport(socketPath), socketPath);
}

function validateFcpxmlDelivery(delivery: FinalCutFcpxmlDelivery, request: FinalCutFcpxmlDeliveryRequest): void {
  if (!["dispatched", "user-interaction-required", "failed"].includes(delivery.status)
    || delivery.route !== "background-document-open"
    || typeof delivery.attempted !== "boolean"
    || typeof delivery.imported !== "boolean"
    || delivery.requestedActivates !== request.activates
    || !["preserved", "activated", "unknown"].includes(delivery.activation)
    || !["none", "prompted", "displayed", "unknown"].includes(delivery.ui)
    || !delivery.target
    || !["requested-unverified", "unavailable"].includes(delivery.target.guarantee)) {
    throw new Error("FINAL_CUT_LIVE_PROTOCOL: invalid FCPXML delivery response");
  }
  if (delivery.status !== "dispatched" && (!delivery.error?.code?.trim() || !delivery.error.message.trim())) {
    throw new Error("FINAL_CUT_LIVE_PROTOCOL: blocked FCPXML delivery response is missing an error");
  }
  if (request.targetLibraryLocation && delivery.target.requestedLibraryLocation !== request.targetLibraryLocation) {
    throw new Error("FINAL_CUT_LIVE_PROTOCOL: FCPXML delivery target does not match the request");
  }
}

function validateCanonicalSnapshot(snapshot: ProjectSnapshot): void {
  requireNonEmpty(snapshot.projectId, "project id");
  requireNonEmpty(snapshot.projectName, "project name");
  requireNonEmpty(snapshot.timeline?.id, "timeline id");
  requireNonEmpty(snapshot.timeline?.name, "timeline name");
  requireFiniteNonNegative(snapshot.timeline?.duration, "timeline duration");
  requireRational(snapshot.timeline?.durationTime, "timeline duration time");
  requireArray(snapshot.timeline?.clips, "timeline clips");
  requireArray(snapshot.timeline?.storyElements, "timeline story elements");
  requireArray(snapshot.timeline?.markers, "timeline markers");
  requireArray(snapshot.timeline?.captions, "timeline captions");
  requireArray(snapshot.media, "media references");
  validateRevision(snapshot.revision, "revision");

  for (const media of snapshot.media) {
    requireRecord(media, "media");
    requireNonEmpty(media.mediaId, "media id");
    requireNonEmpty(media.source, `media ${media.mediaId} source`);
    if (media.duration !== undefined) requireFiniteNonNegative(media.duration, `media ${media.mediaId} duration`);
    if (media.sourceRange !== undefined) {
      requireRecord(media.sourceRange, `media ${media.mediaId} source range`);
      requireRational(media.sourceRange.start, `media ${media.mediaId} source range start`);
      requireRational(media.sourceRange.duration, `media ${media.mediaId} source range duration`);
      if (BigInt(media.sourceRange.duration.value) <= 0n) {
        protocolError(`media ${media.mediaId} source range duration must be positive`);
      }
    }
  }
  const mediaIds = uniqueIds(snapshot.media, ({ mediaId }) => mediaId, "media");
  uniqueIds(snapshot.timeline.markers, ({ id }) => id, "marker");
  uniqueIds(snapshot.timeline.captions, ({ id }) => id, "caption");
  const occurrenceIds = uniqueIds(snapshot.timeline.clips, ({ id }) => id, "timeline occurrence");
  const storyElementIds = uniqueIds(snapshot.timeline.storyElements, ({ id }) => id, "story element");
  const timelineDuration = rationalSeconds(snapshot.timeline.durationTime, "timeline duration time");
  assertMatchingSeconds(snapshot.timeline.duration, timelineDuration, "timeline duration");
  for (const storyElement of snapshot.timeline.storyElements) {
    requireNonEmpty(storyElement.kind, `story element ${storyElement.id} kind`);
    validateCanonicalCoordinates(storyElement, `story element ${storyElement.id}`);
    if (storyElement.lane !== undefined && !Number.isInteger(storyElement.lane)) {
      protocolError(`story element ${storyElement.id} lane must be an integer`);
    }
    if (storyElement.mediaId && !mediaIds.has(storyElement.mediaId)) {
      protocolError(`story element ${storyElement.id} references missing media ${storyElement.mediaId}`);
    }
  }
  for (const marker of snapshot.timeline.markers) {
    validateCanonicalCoordinates(marker, `marker ${marker.id}`);
    requireNonEmpty(marker.name, `marker ${marker.id} name`);
  }
  for (const caption of snapshot.timeline.captions) {
    validateCanonicalCoordinates(caption, `caption ${caption.id}`);
    if (typeof caption.text !== "string") protocolError(`caption ${caption.id} text must be a string`);
  }
  for (const clip of snapshot.timeline.clips) {
    requireNonEmpty(clip.name, `occurrence ${clip.id} name`);
    validateCanonicalCoordinates(clip, `occurrence ${clip.id}`);
    if (!Number.isInteger(clip.track)) protocolError(`occurrence ${clip.id} track must be an integer`);
    const storyElement = snapshot.timeline.storyElements.find(({ id }) => id === clip.id);
    if (!storyElement) protocolError(`occurrence ${clip.id} has no storyline relationship`);
    if (storyElement && (storyElement.start !== clip.start || storyElement.duration !== clip.duration)) {
      protocolError(`occurrence ${clip.id} does not match its storyline coordinates`);
    }
    if (clip.mediaId && !mediaIds.has(clip.mediaId)) {
      protocolError(`occurrence ${clip.id} references missing media ${clip.mediaId}`);
    }
    if (!storyElementIds.has(clip.id)) protocolError(`occurrence ${clip.id} has no storyline relationship`);
  }
  for (const occurrenceId of occurrenceIds) {
    if (mediaIds.has(occurrenceId)) protocolError(`occurrence identity ${occurrenceId} must be distinct from media identity`);
  }
}

function validateLiveState(state: EditorLiveState, field: string): void {
  if (!state || typeof state !== "object") protocolError(`${field} must be an object`);
  validateRevision(state.revision, `${field} revision`);
  if (state.project) {
    requireNonEmpty(state.project.id, `${field} project id`);
    requireNonEmpty(state.project.name, `${field} project name`);
  }
  if (state.sequence) {
    requireNonEmpty(state.sequence.id, `${field} sequence id`);
    requireNonEmpty(state.sequence.name, `${field} sequence name`);
    requireRational(state.sequence.startTime, `${field} sequence start time`);
    requireRational(state.sequence.duration, `${field} sequence duration`);
    requireRational(state.sequence.frameDuration, `${field} sequence frame duration`);
  }
  if (state.playheadTime) requireRational(state.playheadTime, `${field} playhead time`);
  if (state.sequenceTimeRange) {
    requireRational(state.sequenceTimeRange.start, `${field} range start`);
    requireRational(state.sequenceTimeRange.duration, `${field} range duration`);
  }
}

function validateLiveChange(change: EditorChange, field: string): void {
  if (!change || typeof change !== "object") protocolError(`${field} must be an object`);
  if (!["active-sequence-changed", "playhead-changed", "sequence-time-range-changed"].includes(change.kind)) {
    protocolError(`${field} has an unsupported kind`);
  }
  validateRevision(change.revision, `${field} revision`);
  validateLiveState(change.state, `${field} state`);
  if (change.state.revision.sequence !== change.revision.sequence) {
    protocolError(`${field} revision does not match its state revision`);
  }
}

function validateSnapshotTarget(snapshot: ProjectSnapshot, catalog: ProjectCatalog): void {
  if (catalog.activeProjectId !== snapshot.projectId || catalog.activeSequenceId !== snapshot.timeline.id) {
    throw new Error(
      `TARGET_MISMATCH: live canonical snapshot ${snapshot.projectId}/${snapshot.timeline.id} does not match active target ${catalog.activeProjectId ?? "unknown"}/${catalog.activeSequenceId ?? "unknown"}`,
    );
  }
  const project = catalog.projects.find(({ id }) => id === snapshot.projectId);
  if (!project?.sequences.some(({ id }) => id === snapshot.timeline.id)) {
    protocolError("active canonical snapshot target is absent from the project catalog");
  }
}

function validateProjectCatalog(catalog: ProjectCatalog): void {
  if (!Array.isArray(catalog.projects)) protocolError("project catalog projects must be an array");
  const projectIds = new Set<string>();
  for (const project of catalog.projects) {
    requireRecord(project, "project");
    requireNonEmpty(project.id, "project id");
    requireNonEmpty(project.name, `project ${project.id} name`);
    if (projectIds.has(project.id)) protocolError(`duplicate project id ${project.id}`);
    projectIds.add(project.id);
    if (!Array.isArray(project.sequences)) protocolError(`project ${project.id} sequences must be an array`);
    const sequenceIds = new Set<string>();
    for (const sequence of project.sequences) {
      requireRecord(sequence, `sequence in project ${project.id}`);
      requireNonEmpty(sequence.id, `sequence in project ${project.id} id`);
      requireNonEmpty(sequence.name, `sequence ${sequence.id} name`);
      if (sequenceIds.has(sequence.id)) protocolError(`duplicate sequence id ${sequence.id} in project ${project.id}`);
      sequenceIds.add(sequence.id);
    }
  }
  if (catalog.activeProjectId !== undefined) {
    requireNonEmpty(catalog.activeProjectId, "active project id");
    if (!projectIds.has(catalog.activeProjectId)) {
      protocolError(`active project ${catalog.activeProjectId} is absent from the project catalog`);
    }
  }
  if (catalog.activeSequenceId !== undefined) {
    requireNonEmpty(catalog.activeSequenceId, "active sequence id");
    const activeProject = catalog.projects.find(({ id }) => id === catalog.activeProjectId);
    if (!activeProject?.sequences.some(({ id }) => id === catalog.activeSequenceId)) {
      protocolError(`active sequence ${catalog.activeSequenceId} is absent from the active project catalog`);
    }
  }
}

function validateProjectSelection(catalog: ProjectCatalog, selection: ProjectSelection): void {
  if (catalog.activeProjectId !== selection.projectId) {
    throw new Error(
      `TARGET_MISMATCH: live project selection did not activate requested target ${selection.projectId}/${selection.sequenceId ?? "unknown"}`,
    );
  }
  const project = catalog.projects.find(({ id }) => id === selection.projectId);
  if (!project) {
    throw new Error(`TARGET_MISMATCH: selected project ${selection.projectId} is absent from the project catalog`);
  }
  if (selection.sequenceId !== undefined) {
    if (catalog.activeSequenceId !== selection.sequenceId) {
      throw new Error(
        `TARGET_MISMATCH: live project selection did not activate requested target ${selection.projectId}/${selection.sequenceId}`,
      );
    }
    return;
  }
  if (project.sequences.length !== 1 || catalog.activeSequenceId !== project.sequences[0]?.id) {
    throw new Error(`AMBIGUOUS_PROJECT_TARGET: sequenceId is required for project ${selection.projectId}`);
  }
}

function uniqueIds<T>(values: T[], identify: (value: T) => string, kind: string): Set<string> {
  const ids = new Set<string>();
  for (const value of values) {
    const id = identify(value);
    requireNonEmpty(id, `${kind} id`);
    if (ids.has(id)) protocolError(`duplicate ${kind} id ${id}`);
    ids.add(id);
  }
  return ids;
}

function requireArray(value: unknown, field: string): asserts value is unknown[] {
  if (!Array.isArray(value)) protocolError(`${field} must be an array`);
}

function requireRecord(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    protocolError(`${field} must be an object`);
  }
}

function requireNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) protocolError(`${field} must be a non-empty string`);
}

function requireFiniteNonNegative(value: unknown, field: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    protocolError(`${field} must be finite and non-negative`);
  }
}

function validateCanonicalCoordinates(
  value: { start: number; duration: number; startTime?: RationalTime; durationTime?: RationalTime },
  field: string,
): void {
  requireFiniteNonNegative(value.start, `${field} start`);
  requireFiniteNonNegative(value.duration, `${field} duration`);
  assertMatchingSeconds(value.start, rationalSeconds(value.startTime, `${field} start time`), `${field} start`);
  assertMatchingSeconds(value.duration, rationalSeconds(value.durationTime, `${field} duration time`), `${field} duration`);
}

function rationalSeconds(value: unknown, field: string): number {
  const candidate = value as { value?: unknown; timescale?: unknown } | undefined;
  requireRational(candidate, field);
  const seconds = Number(candidate!.value) / Number(candidate!.timescale);
  if (!Number.isFinite(seconds)) protocolError(`${field} must represent a finite time`);
  return seconds;
}

function assertMatchingSeconds(actual: number, expected: number, field: string): void {
  if (Math.abs(actual - expected) > Math.max(1e-9, Math.abs(actual) * 1e-12)) {
    protocolError(`${field} time does not match seconds`);
  }
}

function validateRevision(revision: ContextRevision | undefined, field: string): asserts revision is ContextRevision {
  requireNonEmpty(revision?.id, `${field} id`);
  if (!Number.isInteger(revision?.sequence) || revision.sequence < 0) {
    protocolError(`${field} sequence must be a non-negative integer`);
  }
  requireNonEmpty(revision?.timestamp, `${field} timestamp`);
}

function requireRational(value: unknown, field: string): void {
  const candidate = value as { value?: unknown; timescale?: unknown } | undefined;
  if (
    !candidate
    || typeof candidate.value !== "string"
    || !/^-?\d+$/.test(candidate.value)
    || typeof candidate.timescale !== "string"
    || !/^\d+$/.test(candidate.timescale)
    || BigInt(candidate.timescale) <= 0n
  ) {
    protocolError(`${field} must use an integer value and positive timescale`);
  }
}

function protocolError(message: string): never {
  throw new Error(`FINAL_CUT_LIVE_PROTOCOL: ${message}`);
}
