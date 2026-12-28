import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { access, constants, lstat, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { assertValidTimelineTarget } from "@framekit/runtime";
import type {
  ContextRevision,
  EditorAsset,
  EditorLiveState,
  PictureInPictureCrop,
  PictureInPictureFrame,
  PictureInPicturePosition,
  RationalTime,
  TimelineTarget,
} from "@framekit/runtime";
import type { NativeOperationLease } from "./native-operation.js";

const execFile = promisify(execFileCallback);

class NativeFinalCutPreflightError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly context?: NativeFinalCutContext,
  ) {
    super(`${code}: ${message}`);
    this.name = "NativeFinalCutPreflightError";
  }
}

export type NativeFinalCutEdit =
  | { type: "rename-selected-clip"; name: string }
  | { type: "trim-selected-clip-to-playhead"; edge: "start" | "end" }
  | { type: "set-selected-clip-gain"; gainDb: number }
  | { type: "add-marker-at-playhead"; name: string; duration?: number };

export interface NativeFinalCutMediaMatch {
  handle: string;
  name: string;
  role?: string;
  identity?: string;
  sourceIdentity?: string;
  /** Independently observed local source path or file URL; never inferred from the query. */
  source?: string;
  browserContext?: string;
  uiIndex?: number;
}

export interface NativeFinalCutMediaSearchQueryError {
  code: "FINAL_CUT_NATIVE_SEARCH_WILDCARD_UNSUPPORTED";
  message: string;
  querySemantics: "literal";
  unsupportedSyntax: "wildcard";
}

export function nativeMediaSearchQueryError(query: string): NativeFinalCutMediaSearchQueryError | undefined {
  if (!/[*?]/.test(query)) return undefined;
  return {
    code: "FINAL_CUT_NATIVE_SEARCH_WILDCARD_UNSUPPORTED",
    message: "Final Cut Browser search accepts literal text; wildcard operators * and ? are unsupported",
    querySemantics: "literal",
    unsupportedSyntax: "wildcard",
  };
}

export type NativeFinalCutMediaImportStage =
  | "pre-import-browser-discovery"
  | "native-import-ui"
  | "post-import-browser-discovery";

export interface NativeFinalCutMediaImportFailureDetails {
  stage: NativeFinalCutMediaImportStage;
  elapsedMs: number;
  stageElapsedMs: number;
  partialImportPossible: boolean;
  diagnostics?: string;
}

export class NativeFinalCutMediaImportError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly details: NativeFinalCutMediaImportFailureDetails,
  ) {
    const diagnostics = details.diagnostics ? `; diagnostics=${details.diagnostics}` : "";
    super(`${code}: ${message}; stage=${details.stage}; elapsedMs=${details.elapsedMs}; stageElapsedMs=${details.stageElapsedMs}; partialImportPossible=${details.partialImportPossible}${diagnostics}`);
    this.name = "NativeFinalCutMediaImportError";
  }
}

export interface NativeFinalCutMediaImportErrorPayload {
  code: string;
  message: string;
  details: NativeFinalCutMediaImportFailureDetails;
}

export function serializeNativeFinalCutMediaImportError(error: unknown): NativeFinalCutMediaImportErrorPayload | undefined {
  if (!(error instanceof NativeFinalCutMediaImportError)) return undefined;
  return {
    code: error.code,
    message: error.message,
    details: error.details,
  };
}

export interface NativeFinalCutMediaImportResult {
  sourceDigest: string;
  mediaHandle: string;
  sourcePath: string;
  sourceIdentity: string;
  name: string;
  kind: "video" | "audio";
  verification: {
    verified: true;
    stage: "post-import-browser-discovery";
    detail: string;
  };
}

export const NATIVE_MEDIA_IMPORT_DIRECTORY_ERROR_CODE = "FINAL_CUT_NATIVE_MEDIA_DIRECTORY_INPUT" as const;

export class NativeFinalCutMediaImportDirectoryError extends Error {
  public readonly code = NATIVE_MEDIA_IMPORT_DIRECTORY_ERROR_CODE;
  public readonly guidance = {
    previewTool: "editor.native.media.directory.preview",
    executeTool: "editor.native.media.directory.execute",
  } as const;

  public constructor(public readonly directoryPath: string) {
    super(`${NATIVE_MEDIA_IMPORT_DIRECTORY_ERROR_CODE}: ${directoryPath} is a directory; editor.native.media.import accepts one readable local media file. Use editor.native.media.directory.preview followed by editor.native.media.directory.execute with confirm=true to enumerate and batch import the directory`);
    this.name = "NativeFinalCutMediaImportDirectoryError";
  }
}

export const SUPPORTED_VIDEO_EXTENSIONS = Object.freeze([".m4v", ".mov", ".mp4"]);

export interface NativeFinalCutMediaImportDirectoryFile {
  sourceDigest: string;
  sourcePath: string;
  name: string;
  kind: "video";
}

interface NativeFinalCutMediaImportDirectoryFileIdentity {
  device: number;
  inode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface NativeFinalCutMediaImportDirectoryPreviewRecord {
  directoryPath: string;
  files: NativeFinalCutMediaImportDirectoryFile[];
  fileIdentities: Map<string, NativeFinalCutMediaImportDirectoryFileIdentity>;
  expectedImportTarget?: NativeFinalCutImportTarget;
  expiresAt: number;
}

export interface NativeFinalCutMediaImportDirectoryPreview {
  previewToken: string;
  directoryPath: string;
  files: NativeFinalCutMediaImportDirectoryFile[];
  command: "Import all previewed video files";
  expectedImportTarget?: NativeFinalCutImportTarget;
  expiresAt: string;
}

export interface NativeFinalCutMediaImportDirectoryFileResult {
  sourcePath: string;
  name: string;
  status: "imported" | "failed" | "not-attempted";
  media?: NativeFinalCutMediaImportResult;
  error?: { code: string; message: string; details?: NativeFinalCutMediaImportFailureDetails };
}

export interface NativeFinalCutMediaImportDirectoryResult {
  previewToken: string;
  directoryPath: string;
  files: NativeFinalCutMediaImportDirectoryFile[];
  results: NativeFinalCutMediaImportDirectoryFileResult[];
  importedCount: number;
  failedCount: number;
  notAttemptedCount?: number;
  partial: boolean;
  status: "completed" | "partial" | "failed";
}

/** Independent provider evidence, never populated from the Browser request or clip name. */
export interface NativeFinalCutOccurrenceSourceObservation {
  identity: string;
  occurrenceId: string;
  projectId: string;
  sequenceId: string;
  /** Live editor revision. A generated canonical revision is not an editor observation. */
  revision: Pick<ContextRevision, "id" | "sequence">;
  representation: "original-media" | "proxy-media";
  sourceDigest?: string;
  online: boolean;
  source: string;
  sourceStartTime: RationalTime;
  durationTime: RationalTime;
}

export interface NativeFinalCutOccurrence {
  observedSource?: NativeFinalCutOccurrenceSourceObservation;
  handle: string;
  mediaHandle: string;
  name: string;
  identity?: string;
  start?: string;
  duration?: string;
  timelineOffset?: number;
  sourceIdentity?: string;
  role?: string;
  sequence?: string;
  sequenceId?: string;
  revision?: string;
  uiContext?: string;
  nativeIdentity?: string;
}

export interface NativeFinalCutOccurrenceSearchResult {
  status: "none" | "unique" | "ambiguous";
  occurrences: NativeFinalCutOccurrence[];
}

export type NativeFinalCutTargetKind = "selected-clip" | "browser-media" | "playhead" | "unknown" | "none";

export type NativeFinalCutReadinessState = "ready" | "unavailable" | "timeout" | "cancelled" | "stale";
export type NativeFinalCutReadinessAction = "none" | "retry" | "queue" | "unavailable";
export type NativeFinalCutReadinessRequirement =
  | "frontmost"
  | "timeline-window"
  | "timeline-focus"
  | "overlay"
  | "permission"
  | "target"
  | "undo"
  | "readback";

export interface NativeFinalCutReadiness {
  state: NativeFinalCutReadinessState;
  nextAction: NativeFinalCutReadinessAction;
  retryable: boolean;
  firstMissing?: NativeFinalCutReadinessRequirement;
  frontmost: boolean;
  timelineFocus: boolean;
  selectedTarget: boolean;
  targetKind?: NativeFinalCutTargetKind;
  targetBound?: boolean;
  overlay: "clear" | "blocked" | "unknown";
  permission: "granted" | "required" | "unknown";
  undo: "available" | "unavailable" | "unknown";
  guidance: string;
}

export interface NativeFinalCutTargetResult {
  query: string;
  status: "unique";
  media: NativeFinalCutMediaMatch;
  occurrence: NativeFinalCutOccurrence;
  target: TimelineTarget;
  selected: boolean;
  playheadTime?: string;
}

export interface NativeFinalCutBladePreview {
  previewToken: string;
  occurrence: NativeFinalCutOccurrence;
  playheadTime?: string;
  command: "Blade at playhead";
  expiresAt: string;
}

export interface NativeFinalCutBladeResult {
  operationId: string;
  previewToken: string;
  occurrence: NativeFinalCutOccurrence;
  resultingSegments: NativeFinalCutOccurrence[];
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  verification: {
    verified: boolean;
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export interface NativeFinalCutMaskBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeFinalCutMaskConfiguration {
  mode: "rectangle";
  bounds: NativeFinalCutMaskBounds;
}

export interface NativeFinalCutMaskRequest {
  occurrenceHandle: string;
  mask: NativeFinalCutMaskConfiguration;
}

export interface NativeFinalCutMaskPreview {
  previewToken: string;
  occurrence: NativeFinalCutOccurrence;
  mask: NativeFinalCutMaskConfiguration;
  sequenceId?: string;
  revision: string;
  command: "Add native Draw Mask";
  expiresAt: string;
}

export interface NativeFinalCutMaskResult {
  operationId: string;
  previewToken: string;
  occurrence: NativeFinalCutOccurrence;
  mask: NativeFinalCutMaskConfiguration;
  observedMask: NativeFinalCutMaskConfiguration;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  beforeRevision: ContextRevision;
  afterRevision: ContextRevision;
  verification: {
    verified: boolean;
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export type NativeFinalCutMediaInsertionOperation = "append" | "insert";

export interface NativeFinalCutMediaInsertionPreview {
  previewToken: string;
  operation: NativeFinalCutMediaInsertionOperation;
  media: NativeFinalCutMediaMatch;
  beforeDuration: RationalTime;
  insertionTime: RationalTime;
  sequenceId?: string;
  revision: string;
  command: "Append selected media" | "Insert selected media at playhead";
  expiresAt: string;
}

export interface NativeFinalCutMediaInsertionResult {
  operationId: string;
  previewToken: string;
  operation: NativeFinalCutMediaInsertionOperation;
  media: NativeFinalCutMediaMatch;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  beforeDuration: RationalTime;
  afterDuration: RationalTime;
  beforeRevision: ContextRevision;
  afterRevision: ContextRevision;
  verification: {
    verified: boolean;
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export interface NativeFinalCutTitleRequest {
  asset: EditorAsset;
  text: string;
  /** Omit start to place the title at the current live playhead. */
  start?: RationalTime;
  duration: RationalTime;
}

export interface NativeFinalCutTitlePreview {
  previewToken: string;
  asset: Pick<EditorAsset, "id" | "kind" | "name" | "vendor">;
  text: string;
  target: "playhead" | "selected-range";
  start: RationalTime;
  end: RationalTime;
  duration: RationalTime;
  sequenceId?: string;
  revision: string;
  command: "Add native title";
  expiresAt: string;
}

export interface NativeFinalCutTitleResult {
  operationId: string;
  previewToken: string;
  asset: Pick<EditorAsset, "id" | "kind" | "name" | "vendor">;
  text: string;
  target: "playhead" | "selected-range";
  start: RationalTime;
  end: RationalTime;
  duration: RationalTime;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  beforeRevision: ContextRevision;
  afterRevision: ContextRevision;
  verification: {
    verified: boolean;
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export interface NativeFinalCutPictureInPictureRequest {
  mediaHandle: string;
  anchorOccurrenceHandle: string;
  start: RationalTime;
  duration: RationalTime;
  position: PictureInPicturePosition;
  scale: number;
  crop?: PictureInPictureCrop;
  frame?: PictureInPictureFrame;
}

export interface NativeFinalCutPictureInPictureReadback {
  position: PictureInPicturePosition;
  scale: number;
  crop?: PictureInPictureCrop;
  frame?: PictureInPictureFrame;
}

export interface NativeFinalCutPictureInPicturePreview {
  previewToken: string;
  media: NativeFinalCutMediaMatch;
  anchorOccurrence: NativeFinalCutOccurrence;
  start: RationalTime;
  end: RationalTime;
  duration: RationalTime;
  position: PictureInPicturePosition;
  scale: number;
  crop?: PictureInPictureCrop;
  frame?: PictureInPictureFrame;
  sequenceId?: string;
  revision: string;
  command: "Add native picture-in-picture";
  expiresAt: string;
}

export interface NativeFinalCutPictureInPictureResult {
  operationId: string;
  previewToken: string;
  media: NativeFinalCutMediaMatch;
  anchorOccurrence: NativeFinalCutOccurrence;
  occurrence: NativeFinalCutOccurrence;
  start: RationalTime;
  end: RationalTime;
  duration: RationalTime;
  position: PictureInPicturePosition;
  scale: number;
  crop?: PictureInPictureCrop;
  frame?: PictureInPictureFrame;
  observed: NativeFinalCutPictureInPictureReadback;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  beforeRevision: ContextRevision;
  afterRevision: ContextRevision;
  verification: {
    verified: boolean;
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export interface NativeFinalCutTransitionMatch {
  id: string;
  kind: "transition";
  name: string;
  vendor: string;
  identity: string;
}

export interface NativeFinalCutTitleMatch {
  id: string;
  kind: "title";
  name: string;
  vendor: string;
  identity: string;
}

export interface NativeFinalCutTransitionPreview {
  previewToken: string;
  asset: NativeFinalCutTransitionMatch;
  beforeOccurrence: NativeFinalCutOccurrence;
  afterOccurrence: NativeFinalCutOccurrence;
  editPoint: RationalTime;
  duration: RationalTime;
  sequenceId?: string;
  revision: string;
  command: "Add native transition";
  expiresAt: string;
}

export interface NativeFinalCutTransitionResult {
  operationId: string;
  previewToken: string;
  asset: NativeFinalCutTransitionMatch;
  beforeOccurrence: NativeFinalCutOccurrence;
  afterOccurrence: NativeFinalCutOccurrence;
  editPoint: RationalTime;
  duration: RationalTime;
  observedDuration: RationalTime;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  beforeRevision: ContextRevision;
  afterRevision: ContextRevision;
  verification: {
    verified: boolean;
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export type NativeFinalCutRangeOperation = "delete-range" | "trim-to-duration";

export interface NativeFinalCutRange {
  start: RationalTime;
  end: RationalTime;
}

export interface NativeFinalCutRangePreview {
  previewToken: string;
  operation: NativeFinalCutRangeOperation;
  range: NativeFinalCutRange;
  beforeDuration: RationalTime;
  expectedAfterDuration: RationalTime;
  sequenceId?: string;
  revision?: string;
  targetIdentity?: string;
  command: "Delete primary storyline range" | "Trim sequence to duration";
  expiresAt: string;
}

export interface NativeFinalCutRangeResult {
  operationId: string;
  previewToken: string;
  operation: NativeFinalCutRangeOperation;
  range: NativeFinalCutRange;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  beforeDuration: RationalTime;
  afterDuration: RationalTime;
  expectedAfterDuration: RationalTime;
  beforeRevision: ContextRevision;
  afterRevision: ContextRevision;
  verification: {
    verified: boolean;
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export interface NativeFinalCutContext {
  available: boolean;
  application: "Final Cut Pro";
  frontmost: boolean;
  frontWindow?: string;
  timelineWindowAvailable: boolean;
  timelineFocused: boolean;
  focusTarget: "timeline" | "browser" | "text-field" | "modal" | "unknown" | "none";
  focusAttempts?: number;
  focusedName?: string;
  focusedRole?: string;
  focusedDescription?: string;
  focusedWindowName?: string;
  framekitWindowAvailable?: boolean;
  framekitWindowMinimized?: boolean;
  overlayBlocked?: boolean;
  project?: string;
  sequence?: string;
  playheadTime?: string;
  target: {
    kind: NativeFinalCutTargetKind;
    name?: string;
    role?: string;
    identity?: string;
    projectId?: string;
    sequenceId?: string;
    revision?: ContextRevision;
    occurrenceIndex?: number;
  };
  bladeAvailable: boolean;
  undoAvailable: boolean;
  undoCommand?: string;
  readiness: NativeFinalCutReadiness;
  error?: {
    code: string;
    message: string;
    state?: NativeFinalCutReadinessState;
    retryable?: boolean;
  };
}

export interface NativeFinalCutCapabilities {
  selectionEdit: boolean;
  undo: boolean;
  mediaLibrarySearch: boolean;
  mediaImport: boolean;
  mediaSelection: boolean;
  mediaAppendSelected: boolean;
  timelineOccurrenceLocate: boolean;
  /** True only when Browser source paths and occurrence source identities are independently observed and comparable. */
  timelineOccurrenceSourceBinding?: boolean;
  bladeAtPlayhead: boolean;
  deleteRange: boolean;
  trimToDuration: boolean;
  mediaAppend: boolean;
  mediaInsert: boolean;
  titlePlacement: boolean;
  titleDiscovery?: boolean;
  pictureInPicture?: boolean;
  transitionDiscovery?: boolean;
  transitionPlacement?: boolean;
  masking?: boolean;
  timelineFocus: boolean;
  requiresAccessibility: true;
  requiresFinalCutFrontmost: true;
}

export interface NativeFinalCutEditResult {
  operationId: string;
  operation: NativeFinalCutEdit;
  command: string;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  verification: {
    verified: boolean;
    level: "native-command-accepted" | "selection-observed";
    detail: string;
  };
  undoAvailable: boolean;
  undoCommand?: string;
}

export interface NativeFinalCutRollbackEvidence {
  beforeRevision?: string;
  afterRevision?: string;
  revisionAdvanced: boolean;
  projectId?: string;
  sequenceId?: string;
  timelineScopeBound: boolean;
  beforeTargetIdentity?: string;
  afterTargetIdentity?: string;
  targetBound: boolean;
  beforeUndoCommand?: string;
  afterUndoCommand?: string;
  undoCommandChanged: boolean;
  mutationObserved: boolean;
  beforeDuration?: RationalTime;
  afterDuration?: RationalTime;
}

export interface NativeFinalCutPartialMutationDetails {
  operationId: string;
  recoveryHandle: string;
  operation: string;
  mutationApplied: true;
  safeToRetry: false;
  recovery: {
    tool: "editor.native.undo";
    operationId: string;
  };
  evidence: NativeFinalCutRollbackEvidence;
  cause: {
    code: string;
    message: string;
  };
}

export class NativeFinalCutPartialMutationError extends Error {
  public readonly code = "FINAL_CUT_NATIVE_PARTIAL_MUTATION" as const;

  public constructor(public readonly details: NativeFinalCutPartialMutationDetails) {
    super(`FINAL_CUT_NATIVE_PARTIAL_MUTATION: ${details.cause.message}; operationId=${details.operationId}; mutationApplied=true; safeToRetry=false; recoveryHandle=${details.recoveryHandle}`);
    this.name = "NativeFinalCutPartialMutationError";
  }
}

export interface NativeFinalCutPartialMutationErrorPayload {
  code: NativeFinalCutPartialMutationError["code"];
  message: string;
  details: NativeFinalCutPartialMutationDetails;
}

export function serializeNativeFinalCutPartialMutationError(error: unknown): NativeFinalCutPartialMutationErrorPayload | undefined {
  if (!(error instanceof NativeFinalCutPartialMutationError)) return undefined;
  return {
    code: error.code,
    message: error.message,
    details: error.details,
  };
}

export interface NativeFinalCutUndoResult {
  operationId: string;
  undone: boolean;
  context: NativeFinalCutContext;
  verification: {
    verified: boolean;
    detail: string;
  };
}

type NativeOperationKind = "selection" | "blade" | "range" | "media-insertion" | "title-placement" | "picture-in-picture" | "transition-placement" | "masking";
type NativeRetryValidator = (context: NativeFinalCutContext) => Promise<void> | void;

interface NativeOperationRecord {
  kind: NativeOperationKind;
  before: NativeFinalCutContext;
  after: NativeFinalCutContext;
  beforeLive?: EditorLiveState;
  afterLive?: EditorLiveState;
  beforeDuration?: RationalTime;
  undoCommand?: string;
  undoDispatched?: boolean;
  rollbackEvidence?: NativeFinalCutRollbackEvidence;
}

/** An independent provider must observe the original source and exact native target. */
export interface NativeFinalCutImportTarget {
  libraryId: string;
  eventId: string;
  projectId: string;
  sequenceId: string;
  revision: string;
}

export interface NativeFinalCutImportSourceObserver {
  captureTarget(): Promise<NativeFinalCutImportTarget>;
  observeImportedSource(sourceIdentity: string): Promise<{
    sourceIdentity: string;
    originalSourcePath: string;
    online: boolean;
    target: NativeFinalCutImportTarget;
  }>;
}

export interface NativeFinalCutAutomationOptions {
  enabled?: boolean;
  /** Home directory used to expand ~/ media paths; defaults to the process home. */
  homeDirectory?: string;
  executor?: NativeFinalCutExecutor;
  nativeMouseExecutor?: NativeFinalCutMouseExecutor;
  liveState?: () => Promise<EditorLiveState>;
  /** No bundled observer exists; an injected provider must make independent observations. */
  importSourceObserver?: NativeFinalCutImportSourceObserver;
  nativeOperationLease?: NativeOperationLease;
  suspendLiveConnection?: () => void;
  resumeLiveConnection?: () => void;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  nativePreflightTimeoutMs?: number;
  mediaImportTimeoutMs?: number;
  mediaImportDiscoveryTimeoutMs?: number;
  mediaImportPollMs?: number;
}

export interface NativeFinalCutRequestOptions {
  expectedSourceDigest?: string;
  signal?: AbortSignal;
  expectedImportTarget?: NativeFinalCutImportTarget;
}

export interface NativeFinalCutExecutorOptions {
  signal?: AbortSignal;
}

export type NativeFinalCutExecutor = (
  script: string,
  options?: NativeFinalCutExecutorOptions,
) => Promise<string>;

export type NativeFinalCutMouseExecutor = (source: string) => Promise<void>;

export interface NativeFinalCutEditor {
  trackNativeDispatch?<T>(operation: () => Promise<T>, onDispatch: () => void): Promise<T>;
  capabilities(): NativeFinalCutCapabilities;
  inspect(options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutContext>;
  focusTimeline(options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutContext>;
  edit(operation: NativeFinalCutEdit, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutEditResult>;
  trimSelectedClipToRange(range: NativeFinalCutRange, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutEditResult>;
  addMarkerAtTime(marker: { start: RationalTime; duration: RationalTime; name: string }, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutEditResult>;
  undo(operationId: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutUndoResult>;
  importMedia(sourcePath: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaImportResult>;
  previewImportMediaDirectory(directoryPath: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaImportDirectoryPreview>;
  executeImportMediaDirectory(previewToken: string, confirm: boolean, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaImportDirectoryResult>;
  searchMedia(query: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaMatch[]>;
  /** Searches a known canonical source basename for internal target binding, outside the public wildcard-query contract. */
  searchMediaForCanonicalTarget?(query: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaMatch[]>;
  selectMedia(handle: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutContext>;
  locateOccurrence(mediaHandle: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutOccurrenceSearchResult>;
  locateOccurrenceForCanonicalTarget?(mediaHandle: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutOccurrenceSearchResult>;
  selectOccurrence(occurrenceHandle: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutContext>;
  /** Observe Inspector source and range independently, binding them to the currently selected identity; fail closed on drift. */
  inspectSelectedOccurrenceSource?(options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutOccurrenceSourceObservation | undefined>;
  selectCanonicalOccurrence(name: string, occurrenceIndex: number, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutContext>;
  targetMedia(query: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutTargetResult>;
  previewBlade(occurrenceHandle: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutBladePreview>;
  executeBlade(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutBladeResult>;
  previewMask(request: NativeFinalCutMaskRequest, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMaskPreview>;
  executeMask(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMaskResult>;
  previewDeleteRange(range: NativeFinalCutRange, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutRangePreview>;
  executeDeleteRange(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutRangeResult>;
  previewTrimToDuration(duration: RationalTime, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutRangePreview>;
  executeTrimToDuration(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutRangeResult>;
  previewAppendMedia(mediaHandle: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaInsertionPreview>;
  executeAppendMedia(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaInsertionResult>;
  previewAppendSelectedMedia(options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaInsertionPreview>;
  executeAppendSelectedMedia(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaInsertionResult>;
  previewInsertMedia(mediaHandle: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaInsertionPreview>;
  executeInsertMedia(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutMediaInsertionResult>;
  previewTitleAdd(request: NativeFinalCutTitleRequest, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutTitlePreview>;
  executeTitleAdd(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutTitleResult>;
  searchTitles(query: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutTitleMatch[]>;
  previewPictureInPicture(request: NativeFinalCutPictureInPictureRequest, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutPictureInPicturePreview>;
  executePictureInPicture(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutPictureInPictureResult>;
  searchTransitions(query: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutTransitionMatch[]>;
  previewTransitionAdd(request: NativeFinalCutTransitionRequest, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutTransitionPreview>;
  executeTransitionAdd(previewToken: string, options?: NativeFinalCutRequestOptions): Promise<NativeFinalCutTransitionResult>;
}

export interface NativeFinalCutTransitionRequest {
  asset: NativeFinalCutTransitionMatch;
  beforeOccurrenceHandle: string;
  afterOccurrenceHandle: string;
  duration: RationalTime;
}

export class FinalCutNativeAutomationAdapter implements NativeFinalCutEditor {
  private readonly enabled: boolean;
  private readonly homeDirectory: string;
  private titleDiscoveryAvailable: boolean;
  private readonly executor: NativeFinalCutExecutor;
  private readonly nativeMouseExecutor?: NativeFinalCutMouseExecutor;
  private readonly canDriveNativeMouse: boolean;
  private readonly liveState?: () => Promise<EditorLiveState>;
  private readonly importSourceObserver?: NativeFinalCutImportSourceObserver;
  private readonly nativeOperationLease?: NativeOperationLease;
  private readonly suspendLiveConnection?: () => void;
  private readonly resumeLiveConnection?: () => void;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly nativePreflightTimeoutMs: number;
  private readonly mediaImportTimeoutMs: number;
  private readonly mediaImportDiscoveryTimeoutMs: number;
  private readonly mediaImportPollMs: number;
  private readonly requestContext = new AsyncLocalStorage<NativeFinalCutRequestOptions>();
  private readonly dispatchContext = new AsyncLocalStorage<() => void>();
  private nativeUiDepth = 0;
  private readonly operations = new Map<string, NativeOperationRecord>();
  private latestOperationId?: string;
  private readonly mediaHandles = new Map<string, NativeFinalCutMediaMatch>();
  private selectedMediaHandle?: string;
  private readonly stableMediaHandles = new Map<string, string>();
  private readonly occurrenceHandles = new Map<string, NativeFinalCutOccurrence>();
  private readonly ambiguousMediaHandles = new Set<string>();
  private readonly mediaImportDirectoryPreviews = new Map<string, NativeFinalCutMediaImportDirectoryPreviewRecord>();
  private readonly bladePreviews = new Map<string, { occurrence: NativeFinalCutOccurrence; media?: NativeFinalCutMediaMatch; context: NativeFinalCutContext; live?: EditorLiveState; expiresAt: number }>();
  private readonly maskPreviews = new Map<string, {
    occurrence: NativeFinalCutOccurrence;
    mask: NativeFinalCutMaskConfiguration;
    sequenceId?: string;
    revision: string;
    expiresAt: number;
  }>();
  private readonly rangePreviews = new Map<string, {
    operation: NativeFinalCutRangeOperation;
    range: NativeFinalCutRange;
    beforeDuration: RationalTime;
    expectedAfterDuration: RationalTime;
    sequenceId?: string;
    revision?: string;
    targetIdentity?: string;
    expiresAt: number;
  }>();
  private readonly mediaInsertionPreviews = new Map<string, {
    operation: NativeFinalCutMediaInsertionOperation;
    mediaHandle: string;
    selectionMode: "handle" | "selected";
    beforeDuration: RationalTime;
    insertionTime: RationalTime;
    projectId: string;
    sequenceId: string;
    revision: string;
    expiresAt: number;
  }>();
  private readonly titlePreviews = new Map<string, {
    asset: EditorAsset;
    text: string;
    target: "playhead" | "selected-range";
    start: RationalTime;
    end: RationalTime;
    duration: RationalTime;
    sequenceId?: string;
    revision: string;
    expiresAt: number;
  }>();
  private readonly pictureInPicturePreviews = new Map<string, {
    mediaHandle: string;
    anchorOccurrence: NativeFinalCutOccurrence;
    start: RationalTime;
    end: RationalTime;
    duration: RationalTime;
    position: PictureInPicturePosition;
    scale: number;
    crop?: PictureInPictureCrop;
    frame?: PictureInPictureFrame;
    sequenceId?: string;
    revision: string;
    expiresAt: number;
  }>();
  private readonly transitionPreviews = new Map<string, {
    asset: NativeFinalCutTransitionMatch;
    beforeOccurrence: NativeFinalCutOccurrence;
    afterOccurrence: NativeFinalCutOccurrence;
    editPoint: RationalTime;
    duration: RationalTime;
    sequenceId?: string;
    revision: string;
    expiresAt: number;
  }>();

  public constructor(options: NativeFinalCutAutomationOptions = {}) {
    this.enabled = options.enabled ?? process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES === "1";
    this.homeDirectory = options.homeDirectory ?? homedir();
    this.titleDiscoveryAvailable = this.enabled;
    this.executor = options.executor ?? runAppleScript;
    this.nativeMouseExecutor = options.nativeMouseExecutor;
    this.canDriveNativeMouse = options.executor === undefined;
    this.liveState = options.liveState;
    this.importSourceObserver = options.importSourceObserver;
    this.nativeOperationLease = options.nativeOperationLease;
    this.suspendLiveConnection = options.suspendLiveConnection;
    this.resumeLiveConnection = options.resumeLiveConnection;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.nativePreflightTimeoutMs = options.nativePreflightTimeoutMs ?? 10_000;
    this.mediaImportTimeoutMs = options.mediaImportTimeoutMs ?? 30_000;
    this.mediaImportDiscoveryTimeoutMs = options.mediaImportDiscoveryTimeoutMs ?? 30_000;
    this.mediaImportPollMs = options.mediaImportPollMs ?? 100;
  }

  public capabilities(): NativeFinalCutCapabilities {
    return {
      selectionEdit: this.enabled,
      undo: this.enabled,
      mediaLibrarySearch: this.enabled,
      mediaImport: this.enabled && Boolean(this.importSourceObserver),
      mediaSelection: this.enabled,
      mediaAppendSelected: this.enabled,
      timelineOccurrenceLocate: this.enabled,
      timelineOccurrenceSourceBinding: false,
      bladeAtPlayhead: this.enabled,
      deleteRange: this.enabled,
      trimToDuration: this.enabled,
      mediaAppend: this.enabled,
      mediaInsert: this.enabled,
      titlePlacement: this.enabled,
      titleDiscovery: this.titleDiscoveryAvailable,
      pictureInPicture: this.enabled,
      transitionDiscovery: this.enabled,
      transitionPlacement: this.enabled,
      masking: this.enabled,
      timelineFocus: this.enabled,
      requiresAccessibility: true,
      requiresFinalCutFrontmost: true,
    };
  }

  public async inspect(options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutContext> {
    return this.requestContext.run(options, () => this.inspectNative());
  }

  public async focusTimeline(options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutContext> {
    return this.withNativeUi(() => this.focusTimelineNative(), options.signal);
  }

  private async inspectNative(): Promise<NativeFinalCutContext> {
    if (!this.enabled) {
      return unavailableContext("CAPABILITY_UNAVAILABLE", "Final Cut native writes are disabled; set FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1");
    }
    try {
      const deadline = this.now() + this.nativePreflightTimeoutMs;
      const context = await this.inspectRawNative(deadline, passiveTimelinePreflightScript());
      if (shouldRetryPassiveInspection(context) && this.now() < deadline) {
        return await this.inspectRawNative(deadline, passiveTimelinePreflightScript());
      }
      return context;
    } catch (error) {
      return unavailableContext(nativeErrorCode(error), nativeErrorMessage(error), preflightContext(error));
    }
  }

  private async focusTimelineNative(): Promise<NativeFinalCutContext> {
    if (!this.enabled) {
      return unavailableContext("CAPABILITY_UNAVAILABLE", "Final Cut native writes are disabled; set FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1");
    }
    try {
      const focused = await this.attachLiveState(await this.ensureTimelineReady());
      if (!this.liveState || focused.target.kind === "selected-clip") return focused;

      // Timeline focus and target selection are separate Accessibility states.
      // Re-read the bounded selection tree after focus so a selected occurrence
      // is not reported as a playhead-only target.
      const reread = await this.inspectRawNative(undefined, passiveTimelinePreflightScript());
      if (!reread.available) return reread;

      const targetScope = (context: NativeFinalCutContext) => {
        const target = context.target as NativeFinalCutContext["target"] & {
          projectId?: string;
          sequenceId?: string;
          revision?: { id?: string; sequence?: number };
        };
        if (!target.projectId || !target.sequenceId || !target.revision?.id || !Number.isInteger(target.revision.sequence)) {
          return undefined;
        }
        return {
          projectId: target.projectId,
          sequenceId: target.sequenceId,
          revisionId: target.revision.id,
          revisionSequence: target.revision.sequence,
        };
      };
      const beforeScope = targetScope(focused);
      const afterScope = targetScope(reread);
      if (!beforeScope || !afterScope) {
        return unavailableContext(
          "FINAL_CUT_NATIVE_TARGET_BINDING_UNAVAILABLE",
          "Final Cut project, sequence, and revision could not be confirmed across focus recovery",
          reread,
        );
      }
      if (beforeScope.projectId !== afterScope.projectId
        || beforeScope.sequenceId !== afterScope.sequenceId
        || beforeScope.revisionId !== afterScope.revisionId
        || beforeScope.revisionSequence !== afterScope.revisionSequence) {
        return unavailableContext(
          "STALE_CONTEXT",
          "Final Cut project, sequence, or revision changed while resolving the selected occurrence",
          reread,
        );
      }
      return reread;
    } catch (error) {
      return unavailableContext(nativeErrorCode(error), nativeErrorMessage(error), preflightContext(error));
    }
  }

  private async inspectRawNative(
    deadline = this.now() + this.nativePreflightTimeoutMs,
    script = inspectScript(),
  ): Promise<NativeFinalCutContext> {
    try {
      return await this.attachLiveState(parseContext(await this.executeNativeScript(
        script,
        deadline,
        "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT",
      )));
    } catch (error) {
      return unavailableContext(nativeErrorCode(error), nativeErrorMessage(error));
    }
  }

  private async attachLiveState(context: NativeFinalCutContext): Promise<NativeFinalCutContext> {
    if (!this.liveState) return context;
    try {
      const live = await this.liveState();
      context.project = live.project?.name;
      context.sequence = live.sequence?.name;
      context.playheadTime = live.playheadTime
        ? `${live.playheadTime.value}/${live.playheadTime.timescale}`
        : undefined;
      if (live.project?.id && live.sequence?.id) {
        context.target = {
          ...context.target,
          projectId: live.project.id,
          sequenceId: live.sequence.id,
          revision: structuredClone(live.revision),
        };
      }
    } catch {
      // Native UI inspection remains useful when the optional live socket is down.
    }
    context.readiness = readinessForContext(context);
    return context;
  }

  private async readLiveState(): Promise<EditorLiveState | undefined> {
    if (!this.liveState) return undefined;
    try {
      return await this.liveState();
    } catch {
      return undefined;
    }
  }

  private rememberOperation(operationId: string, record: NativeOperationRecord): void {
    record.rollbackEvidence ??= nativeRollbackEvidence(record);
    this.operations.set(operationId, record);
    this.latestOperationId = operationId;
  }

  public async edit(operation: NativeFinalCutEdit, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutEditResult> {
    return this.withNativeUi(() => this.editNative(operation), options.signal);
  }

  public async trackNativeDispatch<T>(operation: () => Promise<T>, onDispatch: () => void): Promise<T> {
    return this.dispatchContext.run(onDispatch, operation);
  }

  public async trimSelectedClipToRange(
    range: NativeFinalCutRange,
    options: NativeFinalCutRequestOptions = {},
  ): Promise<NativeFinalCutEditResult> {
    return this.withNativeUi(() => this.trimSelectedClipToRangeNative(range), options.signal);
  }

  private async trimSelectedClipToRangeNative(range: NativeFinalCutRange): Promise<NativeFinalCutEditResult> {
    this.assertEnabled();
    const live = await this.requireLiveState();
    const sequenceStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
    const sequenceDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
    const frameDuration = live.sequence?.frameDuration;
    if (!sequenceStart || !sequenceDuration || !frameDuration) {
      throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence frame rate and duration are unavailable");
    }
    const duration = subtractRational(range.end, range.start);
    const sequenceEnd = addRational(sequenceStart, sequenceDuration);
    if (compareRational(duration, zeroRational()) <= 0) {
      throw new Error("INVALID_OPERATION: canonical trim range must have start before end");
    }
    if (compareRational(range.start, sequenceStart) < 0 || compareRational(range.end, sequenceEnd) > 0) {
      throw new Error("FINAL_CUT_NATIVE_RANGE_OUT_OF_BOUNDS: canonical trim range must be inside the active sequence");
    }
    if (!isFrameAligned(range.start, sequenceStart, frameDuration) || !isFrameAligned(range.end, sequenceStart, frameDuration)) {
      throw new Error("INVALID_OPERATION: canonical trim range must be frame-aligned");
    }

    await this.requireTimelineTarget({ type: "trim-selected-clip-to-playhead", edge: "end" });
    if (!live.sequence?.id) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence identity is unavailable");
    await this.executeNativeScript(setPlayheadScript(this.toTimecode(range.end, live)));
    await this.waitForPlayhead(range.end, live.sequence.id);
    return this.editNative({ type: "trim-selected-clip-to-playhead", edge: "end" });
  }

  public async addMarkerAtTime(
    marker: { start: RationalTime; duration: RationalTime; name: string },
    options: NativeFinalCutRequestOptions = {},
  ): Promise<NativeFinalCutEditResult> {
    return this.withNativeUi(async () => {
      this.assertEnabled();
      const live = await this.requireLiveState();
      const sequenceStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
      const sequenceDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
      const frameDuration = live.sequence?.frameDuration;
      if (!sequenceStart || !sequenceDuration || !frameDuration) {
        throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence timing is unavailable");
      }
      validateNativeMarkerRange(marker, sequenceStart, sequenceDuration, frameDuration);
      await this.requireNativeWriteContext();

      const startTimecode = this.toTimecode(marker.start, live);
      await this.executeNativeScript(setPlayheadScript(startTimecode));
      await this.waitForPlayhead(marker.start, live.sequence?.id);
      if (compareRational(marker.duration, zeroRational()) > 0) {
        const end = addRational(marker.start, marker.duration);
        const endTimecode = this.toTimecode(end, live);
        await this.executeNativeScript(markRangeStartScript());
        await this.executeNativeScript(setPlayheadScript(endTimecode));
        await this.waitForPlayhead(end, live.sequence?.id);
        await this.executeNativeScript(markRangeEndScript());
      }
      return this.editNative({
        type: "add-marker-at-playhead",
        name: marker.name,
        duration: rationalSeconds(marker.duration),
      });
    }, options.signal);
  }

  private async editNative(operation: NativeFinalCutEdit): Promise<NativeFinalCutEditResult> {
    this.assertEnabled();
    const before = await this.requireTimelineTarget(operation);
    const beforeLive = await this.readLiveState();
    const operationId = `native-op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const command = commandName(operation);
    const requiresPlayhead = operation.type === "trim-selected-clip-to-playhead" || operation.type === "add-marker-at-playhead";
    try {
      if (operation.type === "rename-selected-clip" && (this.canDriveNativeMouse || this.nativeMouseExecutor)) {
        await this.executeNativeMouseScript(nativeRenameSource(operation.name));
      } else {
        await this.executeNativeCommand(editScript(operation), (recovered) => this.assertRetryContext(before, recovered, requiresPlayhead));
      }
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
    const after = await this.requireTimelineContext();
    const afterLive = await this.readLiveState();
    const verification = verifyNativeEdit(operation, before, after);
    const operationRecord = {
      kind: "selection" as const,
      before,
      after,
      beforeLive,
      afterLive,
      undoCommand: after.undoCommand,
    } satisfies NativeOperationRecord;
    if (!verification.verified) {
      const evidence = nativeRollbackEvidence(operationRecord);
      if (evidence.mutationObserved) {
        this.rememberOperation(operationId, operationRecord);
        throw new NativeFinalCutPartialMutationError({
          operationId,
          recoveryHandle: operationId,
          operation: command,
          mutationApplied: true,
          safeToRetry: false,
          recovery: { tool: "editor.native.undo", operationId },
          evidence,
          cause: {
            code: "FINAL_CUT_NATIVE_VERIFICATION_FAILED",
            message: verification.detail,
          },
        });
      }
      throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}`);
    }
    this.rememberOperation(operationId, operationRecord);
    this.assertNativeRollbackReady(operationId, command, operationRecord);
    return { operationId, operation, command, before, after, verification, undoAvailable: after.undoAvailable, ...(after.undoCommand ? { undoCommand: after.undoCommand } : {}) };
  }

  public async undo(operationId: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutUndoResult> {
    return this.withNativeUi(() => this.undoNative(operationId), options.signal);
  }

  private async undoNative(operationId: string): Promise<NativeFinalCutUndoResult> {
    this.assertEnabled();
    const operation = this.operations.get(operationId);
    if (!operation) throw new Error(`FINAL_CUT_NATIVE_UNDO_UNAVAILABLE: unknown operation ${operationId}`);
    if (this.latestOperationId !== operationId) throw new Error("FINAL_CUT_NATIVE_UNDO_STALE: operation is no longer the latest native edit");
    if (operation.kind === "blade" && operation.undoDispatched) {
      throw new Error("FINAL_CUT_NATIVE_UNDO_OUTCOME_UNCERTAIN: Blade Undo may already have been dispatched; recovery is required");
    }
    if (operation.kind === "media-insertion" && operation.undoDispatched) {
      throw new Error("FINAL_CUT_NATIVE_UNDO_UNCERTAIN: placement Undo may already have been dispatched");
    }
    const before = await this.requireTimelineContext();
    const currentLive = await this.readLiveState();
    if (operation.kind === "blade") {
      const projectId = operation.beforeLive?.project?.id;
      const sequenceId = operation.beforeLive?.sequence?.id;
      if (!projectId || !sequenceId || operation.afterLive?.project?.id !== projectId
        || operation.afterLive?.sequence?.id !== sequenceId || currentLive?.project?.id !== projectId
        || currentLive?.sequence?.id !== sequenceId || before.target.projectId !== projectId
        || before.target.sequenceId !== sequenceId || before.target.revision?.id !== currentLive?.revision.id
        || before.target.revision?.sequence !== currentLive?.revision.sequence
        || operation.afterLive.revision.sequence !== currentLive?.revision.sequence) {
        throw new Error("FINAL_CUT_NATIVE_UNDO_TARGET_CHANGED: Blade target or revision is unavailable or changed");
      }
    }
    if (operation.kind === "media-insertion") {
      const expectedProject = operation.beforeLive?.project?.id;
      const expectedSequence = operation.beforeLive?.sequence?.id;
      if (!expectedProject || !expectedSequence
        || operation.afterLive?.project?.id !== expectedProject || operation.afterLive?.sequence?.id !== expectedSequence
        || currentLive?.project?.id !== expectedProject || currentLive?.sequence?.id !== expectedSequence
        || before.target.projectId !== expectedProject || before.target.sequenceId !== expectedSequence
        || !before.target.revision?.id || before.target.revision.id !== currentLive.revision?.id
        || before.target.revision.sequence !== currentLive.revision?.sequence
        || operation.afterLive.revision.id !== currentLive.revision?.id
        || operation.afterLive.revision.sequence !== currentLive.revision?.sequence) {
        throw new Error("FINAL_CUT_NATIVE_UNDO_TARGET_CHANGED: placement target is unavailable or changed");
      }
    }
    if (operation.afterLive && currentLive && operation.afterLive.revision.id !== currentLive.revision.id) {
      throw new Error("FINAL_CUT_NATIVE_UNDO_STALE: Final Cut timeline changed after the native edit");
    }
    if (!before.undoAvailable || !before.undoCommand) throw new Error("FINAL_CUT_NATIVE_UNDO_UNAVAILABLE: Final Cut has no available Undo command");
    if ((operation.before.undoAvailable || operation.before.undoCommand)
      && (!operation.before.undoCommand || operation.undoCommand === operation.before.undoCommand)) {
      throw new Error("FINAL_CUT_NATIVE_UNDO_UNBOUND: operation does not have an Undo command distinct from pre-existing Final Cut history");
    }
    if (!operation.undoCommand) {
      if (operation.before.undoAvailable || operation.before.undoCommand) {
        throw new Error("FINAL_CUT_NATIVE_UNDO_UNBOUND: operation does not have an Undo command distinct from pre-existing Final Cut history");
      }
      operation.undoCommand = before.undoCommand;
    }
    if (before.undoCommand !== operation.undoCommand) {
      throw new Error("FINAL_CUT_NATIVE_UNDO_COMMAND_CHANGED: Final Cut's current Undo command does not match the native edit");
    }
    try {
      if (operation.kind === "blade" || operation.kind === "media-insertion") {
        if (operation.undoDispatched) {
          throw new Error(operation.kind === "blade"
            ? "FINAL_CUT_NATIVE_UNDO_OUTCOME_UNCERTAIN: Blade Undo may already have been dispatched; recovery is required"
            : "FINAL_CUT_NATIVE_UNDO_UNCERTAIN: placement Undo may already have been dispatched");
        }
        // Once invocation begins, neither an error nor stale readback proves Undo did not run.
        operation.undoDispatched = true;
        await this.executeNativeScript(undoScript(operation.undoCommand));
      } else {
        await this.executeNativeCommand(undoScript(operation.undoCommand), (recovered) => {
          this.assertRetryContext(before, recovered);
          if (!recovered.undoAvailable || recovered.undoCommand !== operation.undoCommand) {
            throw new Error("FINAL_CUT_NATIVE_UNDO_COMMAND_CHANGED: Final Cut's current Undo command does not match the native edit");
          }
        });
      }
    } catch (error) {
      if (operation.kind === "blade") throw new Error(`FINAL_CUT_NATIVE_UNDO_OUTCOME_UNCERTAIN: Blade Undo may have been applied; recovery is required: ${String(error)}`);
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
    if (operation.kind === "blade") {
      throw new Error("FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED: canonical restoration and source coverage are unavailable; recovery is required");
    }
    const after = await this.requireTimelineContext();
    const afterLive = await this.waitForUndo(operation);
    const verification = verifyNativeUndo(operation, after, afterLive);
    if (!verification.verified) throw new Error(`FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED: ${verification.detail}`);
    this.operations.delete(operationId);
    this.latestOperationId = undefined;
    return { operationId, undone: true, context: after, verification };
  }

  public async importMedia(sourcePath: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaImportResult> {
    this.assertEnabled();
    if (!this.importSourceObserver) {
      throw new NativeFinalCutMediaImportError("CAPABILITY_UNAVAILABLE", "native media import requires independently observed original source binding", {
        stage: "pre-import-browser-discovery", elapsedMs: 0, stageElapsedMs: 0, partialImportPossible: false,
      });
    }
    const expectedTarget = normalizeNativeImportTarget(options.expectedImportTarget);
    if (!expectedTarget) {
      throw new NativeFinalCutMediaImportError("TARGET_MISMATCH", "an approved native import target is required", {
        stage: "pre-import-browser-discovery", elapsedMs: 0, stageElapsedMs: 0, partialImportPossible: false,
      });
    }
    return this.withNativeUi(() => this.importMediaNative(sourcePath, expectedTarget, options.expectedSourceDigest), options.signal);
  }

  public async previewImportMediaDirectory(directoryPath: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaImportDirectoryPreview> {
    return this.requestContext.run(options, () => this.previewImportMediaDirectoryNative(directoryPath));
  }

  private async previewImportMediaDirectoryNative(directoryPath: string): Promise<NativeFinalCutMediaImportDirectoryPreview> {
    this.assertEnabled();
    const trimmedPath = directoryPath.trim();
    if (!trimmedPath) throw new Error("INVALID_OPERATION: local media directory path cannot be empty");
    const normalizedPath = resolveLocalPath(trimmedPath, this.homeDirectory);
    const snapshot = await snapshotSupportedVideoFiles(normalizedPath, this.requestContext.getStore()?.signal);
    const expectedImportTarget = normalizeNativeImportTarget(this.requestContext.getStore()?.expectedImportTarget);
    const expiresAt = this.now() + 30_000;
    const previewToken = opaqueHandle("media-directory-preview");
    this.mediaImportDirectoryPreviews.set(previewToken, {
      directoryPath: normalizedPath,
      files: snapshot.files,
      fileIdentities: snapshot.fileIdentities,
      ...(expectedImportTarget ? { expectedImportTarget } : {}),
      expiresAt,
    });
    return {
      previewToken,
      directoryPath: normalizedPath,
      files: structuredClone(snapshot.files),
      command: "Import all previewed video files",
      ...(expectedImportTarget ? { expectedImportTarget } : {}),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  public async executeImportMediaDirectory(
    previewToken: string,
    confirm: boolean,
    options: NativeFinalCutRequestOptions = {},
  ): Promise<NativeFinalCutMediaImportDirectoryResult> {
    if (!this.importSourceObserver) return this.executeImportMediaDirectoryNative(previewToken, confirm);
    if (!this.mediaImportDirectoryPreviews.get(previewToken)?.expectedImportTarget) {
      throw new Error("TARGET_MISMATCH: an approved native import target must be bound to the directory preview");
    }
    return this.withNativeUi(() => this.executeImportMediaDirectoryNative(previewToken, confirm), options.signal);
  }

  private async importMediaNative(sourcePath: string, approvedTarget: NativeFinalCutImportTarget, expectedDigest?: string): Promise<NativeFinalCutMediaImportResult> {
    this.assertEnabled();
    const importStartedAt = this.now();
    let stage: NativeFinalCutMediaImportStage = "pre-import-browser-discovery";
    let stageStartedAt = importStartedAt;
    let partialImportPossible = false;
    const beginStage = (nextStage: NativeFinalCutMediaImportStage): void => {
      stage = nextStage;
      stageStartedAt = this.now();
    };
    const fail = (code: string, message: string, partialImportPossible: boolean, diagnostics?: string): never => {
      throw new NativeFinalCutMediaImportError(code, message, {
        stage,
        elapsedMs: Math.max(0, this.now() - importStartedAt),
        stageElapsedMs: Math.max(0, this.now() - stageStartedAt),
        partialImportPossible,
        ...(diagnostics ? { diagnostics } : {}),
      });
    };
    const normalizedPath = resolveLocalPath(sourcePath, this.homeDirectory);
    const name = basename(normalizedPath);
    if (!sourcePath.trim()) throw new Error("INVALID_OPERATION: local media path cannot be empty");
    try {
      const details = await stat(normalizedPath);
      await access(normalizedPath, constants.R_OK);
      if (details.isDirectory()) throw new NativeFinalCutMediaImportDirectoryError(normalizedPath);
      if (!details.isFile()) throw new Error("path is not a file");
    } catch (error) {
      if (error instanceof NativeFinalCutMediaImportDirectoryError) throw error;
      throw new Error(`FINAL_CUT_NATIVE_MEDIA_PATH_UNAVAILABLE: ${normalizedPath} is not a readable local media file (${String(error)})`);
    }

    try {
      const observer = this.importSourceObserver;
      if (!observer) return fail("CAPABILITY_UNAVAILABLE", "independent original source observation is unavailable", false);
      if (!expectedDigest || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
        return fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH", "an approved source SHA-256 digest is required", false);
      }
      const signal = this.requestContext.getStore()?.signal;
      const approved = await importSourceEvidence(normalizedPath, signal);
      if (approved.digest !== expectedDigest) {
        return fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH", "source bytes do not match approval", false);
      }
      const expectedTarget = normalizeNativeImportTarget(await observer.captureTarget());
      if (!expectedTarget) return fail("CAPABILITY_UNAVAILABLE", "independent native import target observation is unavailable", false);
      if (!sameNativeImportTarget(approvedTarget, expectedTarget)) return fail("TARGET_MISMATCH", "observed native import target does not match approval", false);
      const beforeDiscoveryDeadline = this.now() + this.mediaImportDiscoveryTimeoutMs;
      await this.ensureBrowserReady(beforeDiscoveryDeadline, "FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT");
      const beforeMatches = await this.searchMediaNative(name, beforeDiscoveryDeadline, "FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT", false);
      const beforeIdentities = new Set(
        beforeMatches
          .map((match) => browserMediaIdentity(match))
          .filter((identity): identity is string => Boolean(identity)),
      );
      const hasIndistinguishablePreExistingMatch = beforeMatches.some(
        (match) => match.name.toLowerCase() === name.toLowerCase() && !browserMediaIdentity(match),
      );
      if (hasIndistinguishablePreExistingMatch) {
        fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_IDENTITY_UNAVAILABLE", `Final Cut did not expose an immutable Browser source identity for pre-existing ${name}`, false);
      }

      // Browser discovery can change the active context. Recheck immediately
      // before dispatch; this does not replace receiver-side target fencing.
      const dispatchTarget = normalizeNativeImportTarget(await observer.captureTarget());
      if (!sameNativeImportTarget(expectedTarget, dispatchTarget)) {
        return fail("TARGET_MISMATCH", "native import target changed during Browser discovery", false);
      }

      if (approved.identity !== await importSourceIdentity(normalizedPath)) {
        return fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH", "source changed during Browser discovery", false);
      }
      beginStage("native-import-ui");
      partialImportPossible = true;
      try {
        await this.executeNativeScript(importMediaScript(dirname(normalizedPath), name), this.now() + this.mediaImportTimeoutMs);
      } catch (error) {
        fail(nativeErrorCode(error), nativeErrorMessage(error), true);
      }

      beginStage("post-import-browser-discovery");
      const discoveryDeadline = this.now() + this.mediaImportDiscoveryTimeoutMs;
      let sawPreExistingMatch = false;
      while (this.now() < discoveryDeadline) {
        let matches: NativeFinalCutMediaMatch[] = [];
        try {
          matches = await this.searchMediaNative(name, discoveryDeadline, "FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT", false);
        } catch (error) {
          const code = nativeMediaImportErrorCode(error);
          const diagnostics = code === "FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT"
            ? await this.readBrowserMediaDiagnostics(name)
            : undefined;
          fail(code, nativeErrorMessage(error), true, diagnostics);
        }
        const exactMatches = matches.filter((match) => match.name.toLowerCase() === name.toLowerCase());
        if (exactMatches.some((match) => !browserMediaIdentity(match))) {
          fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_IDENTITY_UNAVAILABLE", `Final Cut did not expose an immutable Browser source identity for ${name}`, true);
        }
        const newMatches = exactMatches.filter((match) => {
          const identity = browserMediaIdentity(match);
          if (!identity) return false;
          if (beforeIdentities.has(identity)) {
            sawPreExistingMatch = true;
            return false;
          }
          return true;
        });
        if (newMatches.length > 1) {
          fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_AMBIGUOUS", `Final Cut exposed multiple newly appearing Browser results for ${name}`, true);
        }
        const match = newMatches[0];
        if (match) {
          const identity = browserMediaIdentity(match);
          if (!identity) {
            fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_IDENTITY_UNAVAILABLE", `Final Cut did not expose an immutable Browser source identity for ${name}`, true);
            throw new Error("unreachable");
          }
          // The observer receives only the independently identified Browser item,
          // never the requested source path. A matching name or requested path is
          // not evidence that the item actually references the original source.
          const observed = await observer.observeImportedSource(identity);
          const observedTarget = normalizeNativeImportTarget(observed?.target);
          if (!observed || observed.online !== true || observed.sourceIdentity !== identity
            || typeof observed.originalSourcePath !== "string" || !isAbsolute(observed.originalSourcePath)
            || observed.originalSourcePath !== normalizedPath
            || !sameNativeImportTarget(expectedTarget, observedTarget)) {
            return fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH", "independent original source or native target observation does not match the approved import", true);
          }
          const verified = await importSourceEvidence(normalizedPath, signal);
          if (approved.identity !== verified.identity || verified.digest !== expectedDigest) {
            return fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH", "original source changed during import", true);
          }
          const currentTarget = normalizeNativeImportTarget(await observer.captureTarget());
          if (!sameNativeImportTarget(expectedTarget, currentTarget)) {
            return fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH", "native target changed during source verification", true);
          }
          // The independent target read can yield after hashing. Do not issue
          // a handle for an original that changed while that read was pending.
          if (approved.identity !== await importSourceIdentity(normalizedPath)) {
            return fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH", "source changed during final target verification", true);
          }
          signal?.throwIfAborted();
          const mediaHandle = this.stableMediaHandle(identity);
          const stableMatch = { ...match, handle: mediaHandle };
          this.stableMediaHandles.set(identity, mediaHandle);
          this.mediaHandles.set(mediaHandle, stableMatch);
          return {
            mediaHandle,
            sourceDigest: verified.digest,
            sourcePath: normalizedPath,
            sourceIdentity: identity,
            name,
            kind: mediaKind(normalizedPath),
            verification: {
              verified: true,
              stage: "post-import-browser-discovery",
              detail: "An independent observation bound the imported Browser identity to the original source and native target",
            },
          };
        }
        if (this.now() >= discoveryDeadline) break;
        await this.sleep(Math.min(this.mediaImportPollMs, discoveryDeadline - this.now()));
      }
      const diagnostics = await this.readBrowserMediaDiagnostics(name);
      if (sawPreExistingMatch) {
        fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_PRE_EXISTING", `Final Cut exposed only pre-existing Browser results for ${name}`, true, diagnostics);
      }
      fail("FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT", `Final Cut imported ${name}, but Browser Accessibility did not expose a stable media identity before the ${this.mediaImportDiscoveryTimeoutMs}ms discovery deadline`, true, diagnostics);
    } catch (error) {
      if (error instanceof NativeFinalCutMediaImportError && error.details.partialImportPossible === partialImportPossible) throw error;
      fail(nativeMediaImportErrorCode(error), nativeErrorMessage(error), partialImportPossible);
    }
    return fail("FINAL_CUT_NATIVE_AUTOMATION_FAILED", "native media import ended without a result", partialImportPossible);
  }

  private async executeImportMediaDirectoryNative(
    previewToken: string,
    confirm: boolean,
  ): Promise<NativeFinalCutMediaImportDirectoryResult> {
    this.assertEnabled();
    if (!confirm) throw new Error("FINAL_CUT_NATIVE_CONFIRMATION_REQUIRED: batch media import requires confirm=true");
    const preview = this.mediaImportDirectoryPreviews.get(previewToken);
    if (!preview) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: unknown media directory preview");
    this.mediaImportDirectoryPreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: media directory preview has expired");
    await assertMediaImportDirectoryPreviewFresh(preview, this.requestContext.getStore()?.signal);

    const results: NativeFinalCutMediaImportDirectoryFileResult[] = [];
    let stopped = false;
    for (const file of preview.files) {
      if (stopped) {
        results.push({ sourcePath: file.sourcePath, name: file.name, status: "not-attempted" });
        continue;
      }
      try {
        const media = await this.importMedia(file.sourcePath, { expectedImportTarget: preview.expectedImportTarget, expectedSourceDigest: file.sourceDigest });
        results.push({
          sourcePath: file.sourcePath,
          name: file.name,
          status: "imported",
          media,
        });
      } catch (error) {
        // A failed provider may have dispatched or scheduled work even when
        // it did not acknowledge it. Do not start another file in this batch.
        stopped = true;
        const serializedError = serializeNativeFinalCutMediaImportError(error);
        results.push({
          sourcePath: file.sourcePath,
          name: file.name,
          status: "failed",
          error: serializedError ?? {
            code: nativeErrorCode(error),
            message: String(error),
          },
        });
      }
    }
    const importedCount = results.filter((result) => result.status === "imported").length;
    const failedCount = results.filter((result) => result.status === "failed").length;
    const notAttemptedCount = results.filter((result) => result.status === "not-attempted").length;
    return {
      previewToken,
      directoryPath: preview.directoryPath,
      files: structuredClone(preview.files),
      results,
      importedCount,
      failedCount,
      ...(notAttemptedCount > 0 ? { notAttemptedCount } : {}),
      partial: importedCount > 0 && failedCount > 0,
      status: failedCount === 0 ? "completed" : importedCount > 0 ? "partial" : "failed",
    };
  }

  public async searchMedia(query: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaMatch[]> {
    const queryError = nativeMediaSearchQueryError(query);
    if (queryError) throw new Error(`${queryError.code}: ${queryError.message}`);
    return this.withNativeUi(() => this.searchMediaNative(query), options.signal);
  }

  public async searchMediaForCanonicalTarget(
    query: string,
    options: NativeFinalCutRequestOptions = {},
  ): Promise<NativeFinalCutMediaMatch[]> {
    const queryError = nativeMediaSearchQueryError(query);
    if (queryError) throw new Error(`${queryError.code}: ${queryError.message}`);
    return this.withNativeUi(() => this.searchMediaNative(query), options.signal);
  }

  private async searchMediaNative(query: string, deadline?: number, timeoutCode = "FINAL_CUT_NATIVE_SEARCH_TIMEOUT", publishHandles = true): Promise<NativeFinalCutMediaMatch[]> {
    this.assertEnabled();
    if (!query.trim()) throw new Error("INVALID_OPERATION: media search query cannot be empty");
    if (/[\0\r\n\x1e\x1f]/.test(query)) throw new Error("INVALID_OPERATION: unsupported Browser query control character");
    try {
      const searchDeadline = deadline ?? this.now() + this.mediaImportDiscoveryTimeoutMs;
      await this.ensureBrowserReady(searchDeadline, timeoutCode);
      const response = await this.executeNativeScript(searchMediaScript(query), searchDeadline, timeoutCode);
      if (!response.trim()) throw new Error("FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: missing Browser media scan output");
      const output = response.trim() === "__FRAMEKIT_BROWSER_SCAN_EMPTY__" ? "" : response;
      if (output.split(String.fromCharCode(30)).some((record) => record === "__FRAMEKIT_BROWSER_SCAN_INCOMPLETE__")) {
        throw new Error("FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser media scan was incomplete");
      }
      const explicitFailure = output.trim();
      if (explicitFailure.startsWith("FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE")) {
        throw new Error(explicitFailure);
      }
      const rawMatches = parseBrowserSearchRows(output, query);
      if (rawMatches.some(match => !browserMediaIdentity(match))) {
        const diagnostics = await this.readBrowserMediaDiagnostics(query);
        throw new Error(`FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: matching Browser media has no AXIdentifier${diagnostics ? `; diagnostics=${diagnostics}` : ""}`);
      }
      // Import discovery must not publish a usable handle until independent
      // original-source and target verification has completed.
      if (!publishHandles) return rawMatches;
      const matches = rawMatches.map(match => {
        const identity = browserMediaIdentity(match)!;
        const stableHandle = this.stableMediaHandles.get(identity) ?? this.stableMediaHandle(identity);
        this.stableMediaHandles.set(identity, stableHandle);
        return { ...match, handle: stableHandle };
      });
      const stableHandles = new Set(this.stableMediaHandles.values());
      for (const handle of this.mediaHandles.keys()) {
        if (!stableHandles.has(handle)) this.mediaHandles.delete(handle);
      }
      this.selectedMediaHandle = undefined;
      for (const match of matches) this.mediaHandles.set(match.handle, match);
      return matches;
    } catch (error) {
      // A failed scan cannot establish that a previous handle is still unique.
      this.mediaHandles.clear();
      this.occurrenceHandles.clear();
      this.selectedMediaHandle = undefined;
      if (nativeErrorCode(error) === "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE") throw error;
      if (deadline !== undefined && nativeErrorCode(error) === timeoutCode) throw error;
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
  }

  private async readBrowserMediaDiagnostics(query: string): Promise<string> {
    try {
      const output = await this.executeNativeScript(browserMediaDiagnosticScript(query), this.now() + 2_000, "FINAL_CUT_NATIVE_MEDIA_DIAGNOSTIC_TIMEOUT");
      return output.trim().slice(0, 8_000);
    } catch {
      return "";
    }
  }

  public async previewAppendSelectedMedia(options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaInsertionPreview> {
    return this.withNativeUi(() => this.previewSelectedMediaInsertionNative(), options.signal);
  }

  private async previewSelectedMediaInsertionNative(): Promise<NativeFinalCutMediaInsertionPreview> {
    this.assertEnabled();
    const media = await this.readSelectedMediaNative();
    const mediaHandle = this.stableMediaHandle(media.sourceIdentity!);
    const stableMedia = { ...media, handle: mediaHandle };
    this.stableMediaHandles.set(media.sourceIdentity!, mediaHandle);
    this.mediaHandles.set(mediaHandle, stableMedia);
    this.selectedMediaHandle = mediaHandle;
    return this.previewMediaInsertionNative("append", mediaHandle, "selected");
  }

  private async readSelectedMediaNative(): Promise<NativeFinalCutMediaMatch> {
    const context = await this.ensureBrowserReady();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's Browser must be frontmost");
    try {
      const matches = parseBrowserSearchRows(await this.executeNativeScript(selectedBrowserMediaScript()), "");
      if (matches.length === 0) throw new Error("FINAL_CUT_NATIVE_MEDIA_SELECTION_UNAVAILABLE: no selected Browser media was exposed by Accessibility");
      if (matches.length > 1) throw new Error("FINAL_CUT_NATIVE_AMBIGUOUS_TARGET: multiple selected Browser media items were exposed");
      const media = matches[0]!;
      if (!browserMediaIdentity(media)) {
        const diagnostics = await this.readBrowserMediaDiagnostics(media.name);
        throw new Error(`FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: selected Browser media has no AXIdentifier${diagnostics ? `; diagnostics=${diagnostics}` : ""}`);
      }
      return media;
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
  }

  public async selectMedia(handle: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutContext> {
    return this.withNativeUi(() => this.selectMediaNative(handle), options.signal);
  }

  private async selectMediaNative(handle: string): Promise<NativeFinalCutContext> {
    this.assertEnabled();
    const match = this.mediaHandles.get(handle);
    if (!match) throw new Error(`FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE: unknown media handle ${handle}`);
    const before = await this.ensureBrowserReady();
    if (!before.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's Browser must be frontmost");
    try {
      await this.executeNativeScript(selectMediaScript(match));
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
    const after = await this.requireAvailableContext();
    this.selectedMediaHandle = handle;
    const context: NativeFinalCutContext = {
      ...after,
      target: { kind: "browser-media", name: match.name, ...(match.role ? { role: match.role } : {}) },
    };
    return { ...context, readiness: readinessForContext(context) };
  }

  public async locateOccurrence(mediaHandle: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutOccurrenceSearchResult> {
    return this.withNativeUi(() => this.locateOccurrenceNative(mediaHandle), options.signal);
  }

  public async locateOccurrenceForCanonicalTarget(mediaHandle: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutOccurrenceSearchResult> {
    if (this.capabilities().timelineOccurrenceSourceBinding !== true) {
      throw new Error("CAPABILITY_UNAVAILABLE: canonical occurrence source binding is unavailable");
    }
    return this.withNativeUi(() => this.locateOccurrenceNative(mediaHandle, false, false), options.signal);
  }

  public async selectOccurrence(occurrenceHandle: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutContext> {
    return this.withNativeUi(() => this.selectOccurrenceNative(occurrenceHandle), options.signal);
  }

  public async selectCanonicalOccurrence(name: string, occurrenceIndex: number, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutContext> {
    return this.withNativeUi(() => this.selectCanonicalOccurrenceNative(name, occurrenceIndex), options.signal);
  }

  public async targetMedia(query: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutTargetResult> {
    return this.withNativeUi(() => this.targetMediaNative(query), options.signal);
  }

  private async targetMediaNative(query: string): Promise<NativeFinalCutTargetResult> {
    this.assertEnabled();
    const matches = await this.searchMediaNative(query);
    if (matches.length === 0) throw new Error("FINAL_CUT_NATIVE_MEDIA_NOT_FOUND: no Browser media matched the query");
    if (matches.length > 1) throw new Error("FINAL_CUT_NATIVE_AMBIGUOUS_TARGET: media query matched multiple Browser items");

    const media = matches[0]!;
    await this.selectMediaNative(media.handle);
    const located = await this.locateOccurrenceNative(media.handle, true);
    if (located.status === "none") {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_NOT_FOUND: selected Browser media has no timeline occurrence");
    }
    if (located.status === "ambiguous") {
      throw new Error("FINAL_CUT_NATIVE_AMBIGUOUS_TARGET: media has multiple timeline occurrences");
    }
    if (located.occurrences[0]?.timelineOffset === undefined) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_POSITION_UNAVAILABLE: unique timeline occurrence has no selectable position");
    }

    const live = await this.readLiveState();
    if (!live?.playheadTime) {
      throw new Error("FINAL_CUT_NATIVE_PLAYHEAD_UNAVAILABLE: deterministic targeting requires live playhead state");
    }
    const occurrence = located.occurrences[0]!;
    if (!occurrence.sourceIdentity || occurrence.sourceIdentity !== media.sourceIdentity) {
      throw new Error("FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: timeline occurrence source identity was not independently observed");
    }
    const occurrenceIdentity = occurrence.identity ?? occurrence.nativeIdentity;
    if (!occurrenceIdentity) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_IDENTITY_UNAVAILABLE: timeline occurrence has no stable identity");
    }
    if (!occurrence.start || !occurrence.duration) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_POSITION_UNAVAILABLE: timeline occurrence has no rational coordinates");
    }
    if (!live.project?.id || !live.sequence?.id) {
      throw new Error("FINAL_CUT_NATIVE_STABLE_TARGET_UNAVAILABLE: live project and sequence identities are required");
    }
    const target: TimelineTarget = {
      projectId: live.project.id,
      sequenceId: live.sequence.id,
      revision: structuredClone(live.revision),
      timelineStartTime: structuredClone(live.sequence.startTime),
      frameDuration: structuredClone(live.sequence.frameDuration),
      mediaId: occurrence.sourceIdentity,
      occurrence: {
        id: occurrenceIdentity,
        mediaId: occurrence.sourceIdentity,
        startTime: parseRationalString(occurrence.start, "occurrence start"),
        durationTime: parseRationalString(occurrence.duration, "occurrence duration"),
      },
    };
    assertValidTimelineTarget(target);
    return {
      query,
      status: "unique",
      media,
      occurrence,
      target,
      selected: true,
      playheadTime: `${live.playheadTime.value}/${live.playheadTime.timescale}`,
    };
  }

  private async locateOccurrenceNative(mediaHandle: string, scanAll = false, selectForIdentity = true): Promise<NativeFinalCutOccurrenceSearchResult> {
    this.assertEnabled();
    const match = this.mediaHandles.get(mediaHandle);
    if (!match) throw new Error(`FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE: unknown media handle ${mediaHandle}`);
    if (!match.sourceIdentity) throw new Error("FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: Browser result has no shared source-media identifier");
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    try {
      const liveBefore = this.liveState ? await this.liveState().catch(() => undefined) : undefined;
      let occurrenceOutput = "";
      const maxAttempts = selectForIdentity ? 2 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          occurrenceOutput = await this.executeNativeScript(locateOccurrenceScript(match, scanAll, selectForIdentity));
          break;
        } catch (error) {
          if (attempt + 1 >= maxAttempts) throw error;
          await this.sleep(300);
        }
      }
      const occurrences = parseOccurrences(occurrenceOutput, mediaHandle);
      normalizeOccurrenceTimes(occurrences, liveBefore?.sequence);
      if (selectForIdentity && occurrences.length === 1 && this.canDriveNativeMouse) {
        const timelineOffset = occurrences[0]?.timelineOffset;
        if (timelineOffset === undefined) {
          throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_POSITION_UNAVAILABLE: unique timeline occurrence has no selectable position");
        }
        await this.selectTimelineOccurrence(timelineOffset);
        await this.ensureOccurrenceRange(occurrences[0]!);
        const selectedContext = await this.inspectRawNative();
        if (selectedContext.target.kind !== "selected-clip" || !selectedContext.target.identity) {
          throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_IDENTITY_UNAVAILABLE: selected timeline occurrence has no stable native identity");
        }
        occurrences[0]!.nativeIdentity = selectedContext.target.identity;
      }
      const live = this.liveState ? await this.liveState().catch(() => undefined) : liveBefore;
      for (const occurrence of occurrences) {
        occurrence.sequence = live?.sequence?.name;
        occurrence.sequenceId = live?.sequence?.id;
        occurrence.revision = live?.revision.id;
        occurrence.uiContext = context.frontWindow;
      }
      for (const [handle, occurrence] of this.occurrenceHandles) {
        if (occurrence.mediaHandle === mediaHandle) this.occurrenceHandles.delete(handle);
      }
      this.ambiguousMediaHandles.delete(mediaHandle);
      for (const occurrence of occurrences) this.occurrenceHandles.set(occurrence.handle, occurrence);
      if (occurrences.length !== 1) this.ambiguousMediaHandles.add(mediaHandle);
      return {
        status: occurrences.length === 0 ? "none" : occurrences.length === 1 ? "unique" : "ambiguous",
        occurrences,
      };
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
  }

  private async selectOccurrenceNative(occurrenceHandle: string): Promise<NativeFinalCutContext> {
    this.assertEnabled();
    const occurrence = this.occurrenceHandles.get(occurrenceHandle);
    if (!occurrence) throw new Error(`FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: unknown occurrence handle ${occurrenceHandle}`);
    await this.validateOccurrenceBinding(occurrence);
    if (occurrence.timelineOffset === undefined) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_POSITION_UNAVAILABLE: occurrence has no selectable timeline position");
    }
    await this.selectTimelineOccurrence(occurrence.timelineOffset);
    const context = await this.requireTimelineContext();
    if (context.target.kind !== "selected-clip") {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_SELECTION_UNAVAILABLE: Final Cut did not expose the selected occurrence");
    }
    const expectedIdentity = occurrence.nativeIdentity ?? occurrence.identity;
    if (expectedIdentity && context.target.identity !== expectedIdentity) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: selected native occurrence identity changed");
    }
    if (context.target.identity) occurrence.nativeIdentity = context.target.identity;
    return context;
  }

  private async selectCanonicalOccurrenceNative(name: string, occurrenceIndex: number): Promise<NativeFinalCutContext> {
    this.assertEnabled();
    if (!name.trim() || !Number.isInteger(occurrenceIndex) || occurrenceIndex < 1) {
      throw new Error("INVALID_OPERATION: canonical native occurrence name and positive occurrence index are required");
    }
    const coordinates = (await this.executeNativeScript(canonicalTimelineSelectionScript(name, occurrenceIndex)))
      .split("|").map(Number);
    const [x, y] = coordinates;
    if (![x, y].every(Number.isFinite)) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_POSITION_UNAVAILABLE: canonical timeline occurrence has no selectable position");
    }
    await this.executeNativeMouseScript(nativeMouseSelectionSource(Math.round(x), Math.round(y)));
    const context = await this.requireTimelineContext();
    if (context.target.kind !== "selected-clip" || context.target.name !== name) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_SELECTION_UNAVAILABLE: selected timeline occurrence does not match the canonical target");
    }
    if (context.target.occurrenceIndex !== undefined && context.target.occurrenceIndex !== occurrenceIndex) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_SELECTION_UNAVAILABLE: selected timeline occurrence index does not match the canonical target");
    }
    return context;
  }

  public async previewBlade(occurrenceHandle: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutBladePreview> {
    return this.withNativeUi(() => this.previewBladeNative(occurrenceHandle), options.signal);
  }

  private async previewBladeNative(occurrenceHandle: string): Promise<NativeFinalCutBladePreview> {
    this.assertEnabled();
    const occurrence = this.occurrenceHandles.get(occurrenceHandle);
    if (!occurrence) throw new Error(`FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: unknown occurrence handle ${occurrenceHandle}`);
    if (this.ambiguousMediaHandles.has(occurrence.mediaHandle)) {
      throw new Error("FINAL_CUT_NATIVE_AMBIGUOUS_OCCURRENCE: automatic Blade requires exactly one timeline occurrence");
    }
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    if (context.target.kind !== "selected-clip") throw new Error("FINAL_CUT_NATIVE_SELECTION_REQUIRED: select exactly one timeline occurrence");
    if (context.target.name && context.target.name !== occurrence.name) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: selected timeline occurrence changed");
    }
    if (!occurrence.nativeIdentity || context.target.identity !== occurrence.nativeIdentity) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: selected timeline occurrence identity is unavailable or changed");
    }
    await this.validateOccurrenceBinding(occurrence);
    if (!context.bladeAvailable) throw new Error("FINAL_CUT_NATIVE_PLAYHEAD_OUTSIDE_OCCURRENCE: Final Cut has disabled Blade for the current selection/playhead");
    const live = await this.readLiveState();
    const media = this.mediaHandles.get(occurrence.mediaHandle);
    const expiresAtMs = this.now() + 30_000;
    const previewToken = opaqueHandle("blade-preview");
    this.bladePreviews.set(previewToken, { occurrence: structuredClone(occurrence), ...(media ? { media: structuredClone(media) } : {}), context: structuredClone(context), ...(live ? { live: structuredClone(live) } : {}), expiresAt: expiresAtMs });
    return {
      previewToken,
      occurrence,
      ...(context.playheadTime ? { playheadTime: context.playheadTime } : {}),
      command: "Blade at playhead",
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  public async executeBlade(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutBladeResult> {
    return this.withNativeUi(() => this.executeBladeNative(previewToken), options.signal);
  }

  public async previewMask(request: NativeFinalCutMaskRequest, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMaskPreview> {
    return this.withNativeUi(() => this.previewMaskNative(request), options.signal);
  }

  public async executeMask(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMaskResult> {
    return this.withNativeUi(() => this.executeMaskNative(previewToken), options.signal);
  }

  private async previewMaskNative(request: NativeFinalCutMaskRequest): Promise<NativeFinalCutMaskPreview> {
    this.assertEnabled();
    assertNativeMaskConfiguration(request.mask);
    const occurrence = this.occurrenceHandles.get(request.occurrenceHandle);
    if (!occurrence) throw new Error(`FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: unknown occurrence handle ${request.occurrenceHandle}`);
    if (this.ambiguousMediaHandles.has(occurrence.mediaHandle)) {
      throw new Error("FINAL_CUT_NATIVE_AMBIGUOUS_OCCURRENCE: masking requires exactly one timeline occurrence");
    }
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    assertNativeMaskTarget(context, occurrence);
    await this.validateOccurrenceBinding(occurrence);
    const live = await this.requireLiveState();
    const expiresAt = this.now() + 30_000;
    const previewToken = opaqueHandle("mask-preview");
    const mask = structuredClone(request.mask);
    this.maskPreviews.set(previewToken, {
      occurrence: structuredClone(occurrence),
      mask,
      sequenceId: live.sequence?.id,
      revision: live.revision.id,
      expiresAt,
    });
    return {
      previewToken,
      occurrence: structuredClone(occurrence),
      mask,
      ...(live.sequence?.id ? { sequenceId: live.sequence.id } : {}),
      revision: live.revision.id,
      command: "Add native Draw Mask",
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async executeMaskNative(previewToken: string): Promise<NativeFinalCutMaskResult> {
    this.assertEnabled();
    const preview = this.maskPreviews.get(previewToken);
    if (!preview) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: unknown native mask preview");
    this.maskPreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: native mask preview has expired");

    const before = await this.requireNativeWriteContext();
    const beforeLive = await this.requireLiveState();
    if (!before.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    if (before.target.kind !== "selected-clip") throw new Error("FINAL_CUT_NATIVE_SELECTION_REQUIRED: select exactly one timeline occurrence");
    assertNativeMaskTarget(before, preview.occurrence);
    validateMaskPreviewBinding(preview, beforeLive);
    await this.validateOccurrenceBinding(preview.occurrence);

    let observedAfter: NativeFinalCutContext | undefined;
    let observedLive: EditorLiveState | undefined;
    try {
      const observedMask = parseNativeMaskReadback(await this.executeNativeScript(applyMaskScript(preview.mask)));
      observedAfter = await this.requireTimelineContext();
      observedLive = await this.waitForRevision(beforeLive.revision.id);
      const verification = verifyNativeMask(preview, observedAfter, beforeLive, observedLive, observedMask);
      if (!verification.verified) {
        throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}`);
      }
      const operationId = opaqueHandle("native-mask");
      const operation = {
        kind: "masking" as const,
        before,
        after: observedAfter,
        beforeLive,
        afterLive: observedLive,
        undoCommand: observedAfter.undoCommand,
      } satisfies NativeOperationRecord;
      this.rememberOperation(operationId, operation);
      this.assertNativeRollbackReady(operationId, "Mask", operation);
      return {
        operationId,
        previewToken,
        occurrence: structuredClone(preview.occurrence),
        mask: structuredClone(preview.mask),
        observedMask,
        before,
        after: observedAfter,
        beforeRevision: beforeLive.revision,
        afterRevision: observedLive.revision,
        verification,
        undoAvailable: observedAfter.undoAvailable,
        ...(observedAfter.undoCommand ? { undoCommand: observedAfter.undoCommand } : {}),
      };
    } catch (error) {
      if (error instanceof NativeFinalCutPartialMutationError) throw error;
      const rollback = await this.rollbackFailedMask(before, beforeLive, previewToken, error, observedAfter, observedLive);
      const failure = `${nativeErrorCode(error)}: ${String(error)}`;
      if (rollback.rolledBack) throw new Error(`${failure}; mask placement was rolled back`);
      throw new Error(`${failure}; rollback unavailable: ${rollback.detail}`);
    }
  }

  private async rollbackFailedMask(
    before: NativeFinalCutContext,
    beforeLive: EditorLiveState,
    previewToken: string,
    error: unknown,
    after?: NativeFinalCutContext,
    afterLive?: EditorLiveState,
  ): Promise<{ rolledBack: boolean; detail: string }> {
    const observedAfter = after ?? await this.inspectRawNative();
    const observedLive = afterLive ?? await this.readLiveState();
    if (!observedAfter.available || !observedAfter.undoAvailable || !observedAfter.undoCommand) {
      return {
        rolledBack: false,
        detail: observedAfter.error?.message ?? "Final Cut did not expose a matching Undo command",
      };
    }
    const revisionChanged = Boolean(observedLive && observedLive.revision.id !== beforeLive.revision.id);
    const undoChanged = observedAfter.undoCommand !== before.undoCommand;
    if (!revisionChanged && !undoChanged) {
      return { rolledBack: false, detail: "Final Cut did not expose a changed revision or Undo command after mask placement" };
    }
    const operationId = opaqueHandle("native-mask-failed");
    this.rememberOperation(operationId, {
      kind: "masking",
      before,
      after: observedAfter,
      beforeLive,
      afterLive: observedLive,
      undoCommand: observedAfter.undoCommand,
    });
    try {
      const undoResult = await this.undo(operationId);
      if (!undoResult.verification.verified) {
        return { rolledBack: false, detail: undoResult.verification.detail };
      }
    } catch (rollbackError) {
      return {
        rolledBack: false,
        detail: `operationId=${operationId}; native rollback failed: ${String(rollbackError)}`,
      };
    }
    return { rolledBack: true, detail: `preview=${previewToken}; original failure=${String(error)}` };
  }

  private async executeBladeNative(previewToken: string): Promise<NativeFinalCutBladeResult> {
    this.assertEnabled();
    const preview = this.bladePreviews.get(previewToken);
    if (!preview) throw new Error(`FINAL_CUT_NATIVE_PREVIEW_STALE: unknown Blade preview ${previewToken}`);
    this.bladePreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: Blade preview has expired");
    const before = await this.requireNativeWriteContext();
    const beforeLive = await this.readLiveState();
    if (!before.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    if (before.target.kind !== "selected-clip") throw new Error("FINAL_CUT_NATIVE_SELECTION_REQUIRED: select exactly one timeline occurrence");
    if (before.target.name && before.target.name !== preview.occurrence.name) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: selected timeline occurrence changed");
    }
    this.assertBladePreviewBinding(preview, before, beforeLive);
    await this.validateOccurrenceBinding(preview.occurrence);
    const finalContext = await this.requireNativeWriteContext();
    const finalLive = await this.readLiveState();
    this.assertBladePreviewBinding(preview, finalContext, finalLive);
    if (!finalContext.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    if (!finalContext.bladeAvailable) throw new Error("FINAL_CUT_NATIVE_PLAYHEAD_OUTSIDE_OCCURRENCE: Final Cut has disabled Blade for the current selection/playhead");
    const media = this.mediaHandles.get(preview.occurrence.mediaHandle);
    if (!preview.media || !media || media.name !== preview.occurrence.name || media.name !== preview.media.name
      || !browserMediaIdentity(media) || browserMediaIdentity(media) !== browserMediaIdentity(preview.media)) {
      throw new Error("FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE: Blade Browser identity is unavailable or changed");
    }
    try {
      await this.executeNativeScript(bladeScript());
    } catch (error) {
      throw new Error(`FINAL_CUT_NATIVE_BLADE_OUTCOME_UNCERTAIN: Blade may have been applied; do not retry without recovery: ${String(error)}`);
    }
    try {
      const after = await this.requireTimelineContext();
      if (!after.frontmost) throw new Error("FINAL_CUT_NATIVE_VERIFICATION_FAILED: Final Cut changed focus during Blade");
      const afterLive = await this.readLiveState();
      const resultingSegments = parseOccurrences(
        await this.executeNativeScript(locateOccurrenceScript(media, true)),
        preview.occurrence.mediaHandle,
      );
      normalizeOccurrenceTimes(resultingSegments, afterLive?.sequence);
      if (resultingSegments.length < 2) {
        throw new Error("FINAL_CUT_NATIVE_VERIFICATION_FAILED: Final Cut did not expose two resulting timeline segments after Blade");
      }
      const operationId = opaqueHandle("native-blade");
      const operation = {
        kind: "blade" as const,
        before: finalContext,
        after,
        beforeLive: finalLive,
        afterLive,
        undoCommand: after.undoCommand,
      } satisfies NativeOperationRecord;
      this.rememberOperation(operationId, operation);
      this.assertNativeRollbackReady(operationId, "Blade", operation);
      return {
        operationId,
        previewToken,
        occurrence: preview.occurrence,
        resultingSegments,
        before: finalContext,
        after,
        verification: { verified: false, detail: "Final Cut exposed UI rows after Blade; original source and canonical split remain unverified; do not retry without recovery" },
        undoAvailable: after.undoAvailable,
        ...(after.undoCommand ? { undoCommand: after.undoCommand } : {}),
      };
    } catch (error) {
      if (error instanceof NativeFinalCutPartialMutationError) throw error;
      throw new Error(`FINAL_CUT_NATIVE_BLADE_OUTCOME_UNCERTAIN: Blade may have been applied; do not retry without recovery: ${String(error)}`);
    }
  }

  private assertBladePreviewBinding(
    preview: { context: NativeFinalCutContext; occurrence: NativeFinalCutOccurrence; live?: EditorLiveState },
    before: NativeFinalCutContext,
    beforeLive: EditorLiveState | undefined,
  ): void {
    const original = preview.live;
    const originalScope = preview.context.target;
    const currentScope = before.target;
    if (!original?.project?.id || !original.sequence?.id || !original.playheadTime
      || !beforeLive?.project?.id || !beforeLive.sequence?.id || !beforeLive.playheadTime
      || !preview.context.playheadTime || !before.playheadTime
      || currentScope.kind !== "selected-clip" || !preview.occurrence.nativeIdentity
      || originalScope.identity !== preview.occurrence.nativeIdentity || currentScope.identity !== preview.occurrence.nativeIdentity
      || currentScope.name !== originalScope.name
      || originalScope.projectId !== original.project.id || originalScope.sequenceId !== original.sequence.id
      || originalScope.revision?.id !== original.revision.id || originalScope.revision?.sequence !== original.revision.sequence
      || currentScope.projectId !== beforeLive.project.id || currentScope.sequenceId !== beforeLive.sequence.id
      || currentScope.revision?.id !== beforeLive.revision.id || currentScope.revision?.sequence !== beforeLive.revision.sequence
      || original.project.id !== beforeLive.project.id || original.sequence.id !== beforeLive.sequence.id
      || original.revision.id !== beforeLive.revision.id || original.revision.sequence !== beforeLive.revision.sequence
      || compareRational(parseRationalString(preview.context.playheadTime, "preview playhead"), original.playheadTime) !== 0
      || compareRational(parseRationalString(before.playheadTime, "current playhead"), beforeLive.playheadTime) !== 0
      || compareRational(original.playheadTime, beforeLive.playheadTime) !== 0
      || compareRational(original.sequence.startTime, beforeLive.sequence.startTime) !== 0
      || compareRational(original.sequence.frameDuration, beforeLive.sequence.frameDuration) !== 0) {
      throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: Blade target, frame grid, revision, or playhead changed or is unavailable");
    }
  }

  public async previewDeleteRange(range: NativeFinalCutRange, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutRangePreview> {
    return this.withNativeUi(() => this.previewRangeNative("delete-range", range), options.signal);
  }

  public async executeDeleteRange(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutRangeResult> {
    return this.withNativeUi(() => this.executeRangeNative(previewToken), options.signal);
  }

  public async previewTrimToDuration(duration: RationalTime, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutRangePreview> {
    return this.withNativeUi(async () => {
      this.assertEnabled();
      const live = await this.requireLiveState();
      const context = await this.requireTimelineContext();
      if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline window must be frontmost");
      const sequenceStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
      const currentDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
      if (!sequenceStart || !currentDuration) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence duration is unavailable");
      if (compareRational(duration, zeroRational()) <= 0) throw new Error("INVALID_OPERATION: target duration must be positive");
      if (compareRational(duration, currentDuration) >= 0) {
        const token = this.createRangePreview("trim-to-duration", { start: sequenceStart, end: sequenceStart }, currentDuration, currentDuration, live, undefined, context.target.identity);
        return { ...token, command: "Trim sequence to duration" };
      }
      const range = { start: addRational(sequenceStart, duration), end: addRational(sequenceStart, currentDuration) };
      return this.createRangePreview("trim-to-duration", range, currentDuration, duration, live, duration, context.target.identity);
    }, options.signal);
  }

  public async executeTrimToDuration(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutRangeResult> {
    return this.withNativeUi(() => this.executeRangeNative(previewToken, "trim-to-duration"), options.signal);
  }

  public async previewAppendMedia(mediaHandle: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaInsertionPreview> {
    return this.withNativeUi(() => this.previewMediaInsertionNative("append", mediaHandle), options.signal);
  }

  public async executeAppendMedia(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaInsertionResult> {
    return this.withNativeUi(() => this.executeMediaInsertionNative(previewToken, "append", "handle"), options.signal);
  }

  public async executeAppendSelectedMedia(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaInsertionResult> {
    return this.withNativeUi(() => this.executeMediaInsertionNative(previewToken, "append", "selected"), options.signal);
  }

  public async previewInsertMedia(mediaHandle: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaInsertionPreview> {
    return this.withNativeUi(() => this.previewMediaInsertionNative("insert", mediaHandle), options.signal);
  }

  public async executeInsertMedia(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutMediaInsertionResult> {
    return this.withNativeUi(() => this.executeMediaInsertionNative(previewToken, "insert"), options.signal);
  }

  public async previewTitleAdd(request: NativeFinalCutTitleRequest, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutTitlePreview> {
    return this.withNativeUi(() => this.previewTitleAddNative(request), options.signal);
  }

  public async executeTitleAdd(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutTitleResult> {
    return this.withNativeUi(() => this.executeTitleAddNative(previewToken), options.signal);
  }

  public async searchTitles(query: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutTitleMatch[]> {
    return this.withNativeUi(() => this.searchTitlesNative(query), options.signal);
  }

  public async previewPictureInPicture(request: NativeFinalCutPictureInPictureRequest, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutPictureInPicturePreview> {
    return this.withNativeUi(() => this.previewPictureInPictureNative(request), options.signal);
  }

  public async executePictureInPicture(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutPictureInPictureResult> {
    return this.withNativeUi(() => this.executePictureInPictureNative(previewToken), options.signal);
  }

  public async searchTransitions(query: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutTransitionMatch[]> {
    return this.withNativeUi(() => this.searchTransitionsNative(query), options.signal);
  }

  public async previewTransitionAdd(request: NativeFinalCutTransitionRequest, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutTransitionPreview> {
    return this.withNativeUi(() => this.previewTransitionAddNative(request), options.signal);
  }

  public async executeTransitionAdd(previewToken: string, options: NativeFinalCutRequestOptions = {}): Promise<NativeFinalCutTransitionResult> {
    return this.withNativeUi(() => this.executeTransitionAddNative(previewToken), options.signal);
  }

  private async searchTitlesNative(query: string): Promise<NativeFinalCutTitleMatch[]> {
    this.assertEnabled();
    try {
      await this.ensureTitleBrowserReady();
      const normalizedQuery = query.trim();
      const identity = titleIdentityFromId(normalizedQuery);
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const matches = parseTitleMatches(await this.executeNativeScript(
            titleSearchScript(identity ?? normalizedQuery, identity !== undefined),
          ));
          if (matches.length === 0) {
            this.titleDiscoveryAvailable = false;
            throw new Error("FINAL_CUT_NATIVE_TITLE_DISCOVERY_EMPTY: Final Cut's Titles browser returned no title assets");
          }
          this.titleDiscoveryAvailable = true;
          return matches;
        } catch (error) {
          lastError = error;
          if (attempt === 0) await this.sleep(250);
        }
      }
      throw lastError;
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
  }

  private async ensureTitleBrowserReady(): Promise<void> {
    const output = await this.executeNativeScript(titleBrowserPreflightScript());
    const [frontmost = "false", windowAvailable = "false"] = output.split(String.fromCharCode(31));
    if (frontmost !== "true") throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut must be frontmost for title discovery");
    if (windowAvailable !== "true") throw new Error("FINAL_CUT_NATIVE_TITLE_BROWSER_UNAVAILABLE: Final Cut's Titles browser is unavailable");
  }

  private async searchTransitionsNative(query: string): Promise<NativeFinalCutTransitionMatch[]> {
    this.assertEnabled();
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut must be frontmost for transition discovery");
    try {
      const identity = transitionIdentityFromId(query);
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return parseTransitionMatches(await this.executeNativeScript(transitionSearchScript(identity ?? query, identity !== undefined)));
        } catch (error) {
          lastError = error;
          if (attempt === 0) await this.sleep(250);
        }
      }
      throw lastError;
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
  }

  private async previewTransitionAddNative(request: NativeFinalCutTransitionRequest): Promise<NativeFinalCutTransitionPreview> {
    this.assertEnabled();
    assertNativeTransitionAsset(request.asset);
    const beforeOccurrence = this.occurrenceHandles.get(request.beforeOccurrenceHandle);
    if (!beforeOccurrence) throw new Error(`FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: unknown before occurrence ${request.beforeOccurrenceHandle}`);
    const afterOccurrence = this.occurrenceHandles.get(request.afterOccurrenceHandle);
    if (!afterOccurrence) throw new Error(`FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: unknown after occurrence ${request.afterOccurrenceHandle}`);
    await this.ensureOccurrenceRange(beforeOccurrence);
    await this.ensureOccurrenceRange(afterOccurrence);
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    const live = await this.requireLiveState();
    const editPoint = validateTransitionEditPoint(beforeOccurrence, afterOccurrence, request.duration, live);
    const expiresAt = this.now() + 30_000;
    const previewToken = opaqueHandle("transition-preview");
    this.transitionPreviews.set(previewToken, {
      asset: structuredClone(request.asset),
      beforeOccurrence: structuredClone(beforeOccurrence),
      afterOccurrence: structuredClone(afterOccurrence),
      editPoint,
      duration: structuredClone(request.duration),
      sequenceId: live.sequence?.id,
      revision: live.revision.id,
      expiresAt,
    });
    return {
      previewToken,
      asset: structuredClone(request.asset),
      beforeOccurrence: structuredClone(beforeOccurrence),
      afterOccurrence: structuredClone(afterOccurrence),
      editPoint,
      duration: structuredClone(request.duration),
      ...(live.sequence?.id ? { sequenceId: live.sequence.id } : {}),
      revision: live.revision.id,
      command: "Add native transition",
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async executeTransitionAddNative(previewToken: string): Promise<NativeFinalCutTransitionResult> {
    this.assertEnabled();
    const preview = this.transitionPreviews.get(previewToken);
    if (!preview) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: unknown native transition preview");
    this.transitionPreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: native transition preview has expired");

    const before = await this.requireNativeWriteContext();
    const beforeLive = await this.requireLiveState();
    validateTransitionPreviewBinding(preview, beforeLive);
    const frameDuration = beforeLive.sequence?.frameDuration;
    if (!frameDuration) {
      throw new Error("FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: Final Cut sequence frame duration is unavailable");
    }
    if (!before.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    let observedDuration: RationalTime | undefined;
    const validatePreparationRetry = async (recovered: NativeFinalCutContext): Promise<void> => {
      if (!recovered.frontmost || !recovered.timelineWindowAvailable) {
        throw new Error("FINAL_CUT_NATIVE_RETRY_TARGET_CHANGED: Final Cut timeline became unavailable during transition placement");
      }
      const recoveredLive = await this.requireLiveState();
      if (preview.sequenceId && recoveredLive.sequence?.id !== preview.sequenceId) {
        throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active sequence changed");
      }
    };
    try {
      await this.executeNativeCommand(
        transitionAssetSelectionScript(preview.asset.name, preview.asset.identity),
        validatePreparationRetry,
      );
      await this.executeNativeCommand(
        selectTransitionEditPointScript(this.toTimecode(preview.editPoint, beforeLive)),
        validatePreparationRetry,
      );
      await this.waitForPlayhead(preview.editPoint, beforeLive.sequence?.id);
      // Command-T may mutate before duration editing fails. Never retry this
      // script: the outer recovery path observes and rolls back that mutation.
      observedDuration = parseObservedTransitionDuration(
        await this.executeNativeScript(applyTransitionScript(preview.duration, frameDuration)),
        frameDuration,
      );
      if (compareRational(observedDuration, preview.duration) !== 0) {
        throw new Error(
          `FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: Final Cut read back ${observedDuration.value}/${observedDuration.timescale}, expected ${preview.duration.value}/${preview.duration.timescale}`,
        );
      }
    } catch (error) {
      const observedContext = await this.inspectRawNative();
      const observedLive = await this.readLiveState();
      if (observedLive && observedLive.revision.id !== beforeLive.revision.id && observedContext.undoCommand) {
        const failedOperationId = opaqueHandle("native-transition");
        this.rememberOperation(failedOperationId, {
          kind: "transition-placement",
          before,
          after: observedContext,
          beforeLive,
          afterLive: observedLive,
          undoCommand: observedContext.undoCommand,
        });
        try {
          await this.undo(failedOperationId);
        } catch (rollbackError) {
          throw new Error(`${nativeErrorCode(error)}: ${String(error)}; operationId=${failedOperationId}; native rollback failed: ${String(rollbackError)}`);
        }
        throw new Error(`${nativeErrorCode(error)}: ${String(error)}; transition placement was rolled back`);
      }
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }

    const after = await this.requireTimelineContext();
    const afterLive = await this.waitForRevision(beforeLive.revision.id);
    if (!observedDuration) {
      throw new Error("FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: Final Cut did not expose the applied transition duration");
    }
    const verification = verifyNativeTransition(preview, after, beforeLive, afterLive, observedDuration);
    const operationId = opaqueHandle("native-transition");
    const operation = {
      kind: "transition-placement" as const,
      before,
      after,
      beforeLive,
      afterLive,
      undoCommand: after.undoCommand,
    } satisfies NativeOperationRecord;
    if (!verification.verified) {
      if (afterLive.revision.id !== beforeLive.revision.id && after.undoAvailable && after.undoCommand) {
        this.rememberOperation(operationId, operation);
        try {
          await this.undo(operationId);
        } catch (rollbackError) {
          throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}; operationId=${operationId}; native rollback failed: ${String(rollbackError)}`);
        }
        throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}; transition placement was rolled back`);
      }
      throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}`);
    }
    this.rememberOperation(operationId, operation);
    this.assertNativeRollbackReady(operationId, "Transition", operation);
    return {
      operationId,
      previewToken,
      asset: structuredClone(preview.asset),
      beforeOccurrence: structuredClone(preview.beforeOccurrence),
      afterOccurrence: structuredClone(preview.afterOccurrence),
      editPoint: structuredClone(preview.editPoint),
      duration: structuredClone(preview.duration),
      observedDuration: structuredClone(observedDuration),
      before,
      after,
      beforeRevision: beforeLive.revision,
      afterRevision: afterLive.revision,
      verification,
      undoAvailable: after.undoAvailable,
      ...(after.undoCommand ? { undoCommand: after.undoCommand } : {}),
    };
  }

  private async previewTitleAddNative(request: NativeFinalCutTitleRequest): Promise<NativeFinalCutTitlePreview> {
    this.assertEnabled();
    assertNativeTitleAsset(request.asset);
    if (!request.text.trim()) throw new Error("INVALID_OPERATION: native title text cannot be empty");

    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    const live = await this.requireLiveState();
    const sequenceStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
    const sequenceDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
    const frameDuration = live.sequence?.frameDuration;
    if (!sequenceStart || !sequenceDuration || !frameDuration) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence timing is unavailable");
    if (compareRational(frameDuration, zeroRational()) <= 0) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence frame duration is invalid");
    if (compareRational(request.duration, zeroRational()) <= 0) {
      throw new Error("INVALID_OPERATION: native title duration must be positive");
    }
    if (compareRational(request.duration, frameDuration) < 0 || !isFrameAligned(request.duration, zeroRational(), frameDuration)) {
      throw new Error("INVALID_OPERATION: native title duration must cover a whole number of sequence frames");
    }

    const start = request.start ?? live.playheadTime;
    if (!start) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut playhead is unavailable for native title placement");
    if (!isFrameAligned(start, sequenceStart, frameDuration)) {
      throw new Error("INVALID_OPERATION: native title start must align to the sequence frame duration");
    }
    const sequenceEnd = addRational(sequenceStart, sequenceDuration);
    const end = addRational(start, request.duration);
    if (compareRational(start, sequenceStart) < 0 || compareRational(end, sequenceEnd) > 0) {
      throw new Error("FINAL_CUT_NATIVE_TITLE_RANGE_OUT_OF_BOUNDS: title placement must be inside the active sequence");
    }

    const expiresAt = this.now() + 30_000;
    const previewToken = opaqueHandle("title-preview");
    const target = request.start ? "selected-range" : "playhead";
    this.titlePreviews.set(previewToken, {
      asset: structuredClone(request.asset),
      text: request.text,
      target,
      start: structuredClone(start),
      end: structuredClone(end),
      duration: structuredClone(request.duration),
      sequenceId: live.sequence?.id,
      revision: live.revision.id,
      expiresAt,
    });
    return {
      previewToken,
      asset: publicTitleAsset(request.asset),
      text: request.text,
      target,
      start: structuredClone(start),
      end: structuredClone(end),
      duration: structuredClone(request.duration),
      ...(live.sequence?.id ? { sequenceId: live.sequence.id } : {}),
      revision: live.revision.id,
      command: "Add native title",
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async executeTitleAddNative(previewToken: string): Promise<NativeFinalCutTitleResult> {
    this.assertEnabled();
    const preview = this.titlePreviews.get(previewToken);
    if (!preview) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: unknown native title preview");
    this.titlePreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: native title preview has expired");

    const before = await this.requireNativeWriteContext();
    const beforeLive = await this.requireLiveState();
    this.validateTitleBinding(preview, beforeLive);
    const startTimecode = this.toTimecode(preview.start, beforeLive);
    const endTimecode = this.toTimecode(preview.end, beforeLive);
    try {
      await this.executeNativeSequence(async () => {
        await this.executeNativeScript(titleAssetSelectionScript(preview.asset.name, nativeTitleIdentity(preview.asset)));
        await this.focusTimelineForMediaInsertion();
        await this.executeNativeScript(setPlayheadScript(startTimecode));
        await this.waitForPlayhead(preview.start, beforeLive.sequence?.id);
        await this.executeNativeScript(markRangeStartScript());
        await this.executeNativeScript(setPlayheadScript(endTimecode));
        await this.waitForPlayhead(preview.end, beforeLive.sequence?.id);
        await this.executeNativeScript(markRangeEndAndConnectTitleScript());
        await this.executeNativeScript(titleTextEditScript(preview.text));
      }, async (recovered) => {
        const targetChanged = before.target.kind !== recovered.target.kind
          || before.target.name !== recovered.target.name
          || before.target.role !== recovered.target.role;
        if (targetChanged) throw new Error("FINAL_CUT_NATIVE_RETRY_TARGET_CHANGED: Final Cut selection changed during focus recovery");
        this.validateTitleBinding(preview, await this.requireLiveState());
      });
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }

    const after = await this.requireTimelineContext();
    const afterLive = await this.waitForRevision(beforeLive.revision.id);
    const verification = verifyNativeTitle(preview, beforeLive, after, afterLive);
    const operationId = opaqueHandle("native-title");
    const operation = {
      kind: "title-placement" as const,
      before,
      after,
      beforeLive,
      afterLive,
      undoCommand: after.undoCommand,
    } satisfies NativeOperationRecord;
    if (!verification.verified) {
      if (afterLive.revision.id !== beforeLive.revision.id && after.undoAvailable && after.undoCommand) {
        this.rememberOperation(operationId, operation);
        try {
          await this.undo(operationId);
        } catch (rollbackError) {
          throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}; operationId=${operationId}; native rollback failed: ${String(rollbackError)}`);
        }
        throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}; title placement was rolled back`);
      }
      throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}`);
    }

    this.rememberOperation(operationId, operation);
    this.assertNativeRollbackReady(operationId, "Title", operation);
    return {
      operationId,
      previewToken,
      asset: publicTitleAsset(preview.asset),
      text: preview.text,
      target: preview.target,
      start: structuredClone(preview.start),
      end: structuredClone(preview.end),
      duration: structuredClone(preview.duration),
      before,
      after,
      beforeRevision: beforeLive.revision,
      afterRevision: afterLive.revision,
      verification,
      undoAvailable: after.undoAvailable,
      ...(after.undoCommand ? { undoCommand: after.undoCommand } : {}),
    };
  }

  private async previewPictureInPictureNative(
    request: NativeFinalCutPictureInPictureRequest,
  ): Promise<NativeFinalCutPictureInPicturePreview> {
    this.assertEnabled();
    const media = this.mediaHandles.get(request.mediaHandle);
    if (!media) throw new Error(`FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE: unknown media handle ${request.mediaHandle}`);
    if (this.selectedMediaHandle !== request.mediaHandle) {
      throw new Error("FINAL_CUT_NATIVE_MEDIA_SELECTION_REQUIRED: select one Browser media result before picture-in-picture placement");
    }
    const anchorOccurrence = this.occurrenceHandles.get(request.anchorOccurrenceHandle);
    if (!anchorOccurrence) {
      throw new Error(`FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: unknown anchor occurrence ${request.anchorOccurrenceHandle}`);
    }
    await this.ensureOccurrenceRange(anchorOccurrence);
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    const live = await this.requireLiveState();
    const sequenceStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
    const sequenceDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
    const frameDuration = live.sequence?.frameDuration;
    if (!sequenceStart || !sequenceDuration || !frameDuration) {
      throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence timing is unavailable");
    }
    const start = structuredClone(request.start);
    const duration = structuredClone(request.duration);
    const end = addRational(start, duration);
    validatePictureInPictureRequest(request, sequenceStart, sequenceDuration, frameDuration, start, end);
    validatePictureInPictureAnchor(anchorOccurrence, live);

    const expiresAt = this.now() + 30_000;
    const previewToken = opaqueHandle("picture-in-picture-preview");
    this.pictureInPicturePreviews.set(previewToken, {
      mediaHandle: request.mediaHandle,
      anchorOccurrence: structuredClone(anchorOccurrence),
      start,
      end,
      duration,
      position: structuredClone(request.position),
      scale: request.scale,
      ...(request.crop ? { crop: structuredClone(request.crop) } : {}),
      ...(request.frame ? { frame: structuredClone(request.frame) } : {}),
      sequenceId: live.sequence?.id,
      revision: live.revision.id,
      expiresAt,
    });
    return {
      previewToken,
      media: structuredClone(media),
      anchorOccurrence: structuredClone(anchorOccurrence),
      start,
      end,
      duration,
      position: structuredClone(request.position),
      scale: request.scale,
      ...(request.crop ? { crop: structuredClone(request.crop) } : {}),
      ...(request.frame ? { frame: structuredClone(request.frame) } : {}),
      ...(live.sequence?.id ? { sequenceId: live.sequence.id } : {}),
      revision: live.revision.id,
      command: "Add native picture-in-picture",
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async executePictureInPictureNative(previewToken: string): Promise<NativeFinalCutPictureInPictureResult> {
    this.assertEnabled();
    const preview = this.pictureInPicturePreviews.get(previewToken);
    if (!preview) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: unknown native picture-in-picture preview");
    this.pictureInPicturePreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: native picture-in-picture preview has expired");
    const media = this.mediaHandles.get(preview.mediaHandle);
    if (!media) throw new Error(`FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE: unknown media handle ${preview.mediaHandle}`);
    if (this.selectedMediaHandle !== preview.mediaHandle) {
      throw new Error("FINAL_CUT_NATIVE_MEDIA_SELECTION_REQUIRED: selected Browser media changed before picture-in-picture placement");
    }
    const before = await this.requireNativeWriteContext();
    const beforeLive = await this.requireLiveState();
    validatePictureInPicturePreviewBinding(preview, beforeLive);
    const anchorOccurrence = this.occurrenceHandles.get(preview.anchorOccurrence.handle) ?? preview.anchorOccurrence;
    validatePictureInPictureAnchor(anchorOccurrence, beforeLive);
    const startTimecode = this.toTimecode(preview.start, beforeLive);
    const endTimecode = this.toTimecode(preview.end, beforeLive);
    const operationId = opaqueHandle("native-picture-in-picture");

    try {
      await this.executeNativeSequence(async () => {
        await this.selectMediaNative(preview.mediaHandle);
        await this.focusTimelineForMediaInsertion();
        if (this.canDriveNativeMouse && anchorOccurrence.timelineOffset !== undefined) {
          await this.selectTimelineOccurrence(anchorOccurrence.timelineOffset);
        }
        await this.validateSelectedPictureInPictureAnchor(anchorOccurrence);
        await this.executeNativeScript(setPlayheadScript(startTimecode));
        await this.waitForPlayhead(preview.start, beforeLive.sequence?.id);
        await this.executeNativeScript(markRangeStartScript());
        await this.executeNativeScript(setPlayheadScript(endTimecode));
        await this.waitForPlayhead(preview.end, beforeLive.sequence?.id);
        await this.executeNativeScript(markRangeEndAndConnectPictureInPictureScript());
        await this.executeNativeScript(pictureInPictureTransformScript(preview));
      }, async (recovered) => {
        this.assertRetryContext(before, recovered, true);
        validatePictureInPicturePreviewBinding(preview, await this.requireLiveState());
        await this.selectMediaNative(preview.mediaHandle);
        await this.focusTimelineForMediaInsertion();
      });
    } catch (error) {
      const observedContext = await this.inspectRawNative();
      const observedLive = await this.readLiveState();
      if (observedLive && observedLive.revision.id !== beforeLive.revision.id && observedContext.undoCommand) {
        this.rememberOperation(operationId, {
          kind: "picture-in-picture",
          before,
          after: observedContext,
          beforeLive,
          afterLive: observedLive,
          undoCommand: observedContext.undoCommand,
        });
        try {
          await this.undo(operationId);
        } catch (rollbackError) {
          throw new Error(`${nativeErrorCode(error)}: ${String(error)}; operationId=${operationId}; native rollback failed: ${String(rollbackError)}`);
        }
        throw new Error(`${nativeErrorCode(error)}: ${String(error)}; picture-in-picture placement was rolled back`);
      }
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }

    let after: NativeFinalCutContext | undefined;
    let afterLive: EditorLiveState | undefined;
    try {
      after = await this.requireTimelineContext();
      afterLive = await this.waitForRevision(beforeLive.revision.id);
      const occurrence = await this.readPictureInPictureOccurrence(preview, anchorOccurrence);
      const observed = parsePictureInPictureReadback(await this.executeNativeScript(pictureInPictureInspectorReadbackScript()));
      const verification = verifyNativePictureInPicture({ ...preview, media }, after, beforeLive, afterLive, observed, occurrence);
      const operation = {
        kind: "picture-in-picture" as const,
        before,
        after,
        beforeLive,
        afterLive,
        undoCommand: after.undoCommand,
      } satisfies NativeOperationRecord;
      if (!verification.verified) {
        if (afterLive.revision.id !== beforeLive.revision.id && after.undoAvailable && after.undoCommand) {
          this.rememberOperation(operationId, operation);
          try {
            await this.undo(operationId);
          } catch (rollbackError) {
            throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}; operationId=${operationId}; native rollback failed: ${String(rollbackError)}`);
          }
          throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}; picture-in-picture placement was rolled back`);
        }
        throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${verification.detail}`);
      }
      this.rememberOperation(operationId, operation);
      this.assertNativeRollbackReady(operationId, "Picture-in-picture", operation);
      return {
        operationId,
        previewToken,
        media: structuredClone(media),
        anchorOccurrence: structuredClone(anchorOccurrence),
        occurrence: structuredClone(occurrence),
        start: structuredClone(preview.start),
        end: structuredClone(preview.end),
        duration: structuredClone(preview.duration),
        position: structuredClone(preview.position),
        scale: preview.scale,
        ...(preview.crop ? { crop: structuredClone(preview.crop) } : {}),
        ...(preview.frame ? { frame: structuredClone(preview.frame) } : {}),
        observed,
        before,
        after,
        beforeRevision: beforeLive.revision,
        afterRevision: afterLive.revision,
        verification,
        undoAvailable: after.undoAvailable,
        ...(after.undoCommand ? { undoCommand: after.undoCommand } : {}),
      };
    } catch (error) {
      if (error instanceof NativeFinalCutPartialMutationError) throw error;
      const observedContext = after ?? await this.inspectRawNative();
      const observedLive = afterLive ?? await this.readLiveState();
      if (observedLive && observedLive.revision.id !== beforeLive.revision.id && observedContext.undoCommand) {
        this.rememberOperation(operationId, {
          kind: "picture-in-picture",
          before,
          after: observedContext,
          beforeLive,
          afterLive: observedLive,
          undoCommand: observedContext.undoCommand,
        });
        try {
          await this.undo(operationId);
        } catch (rollbackError) {
          throw new Error(`${nativeErrorCode(error)}: ${String(error)}; operationId=${operationId}; native rollback failed: ${String(rollbackError)}`);
        }
        throw new Error(`${nativeErrorCode(error)}: ${String(error)}; picture-in-picture placement was rolled back`);
      }
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
  }

  private async previewMediaInsertionNative(
    operation: NativeFinalCutMediaInsertionOperation,
    mediaHandle: string,
    selectionMode: "handle" | "selected" = "handle",
  ): Promise<NativeFinalCutMediaInsertionPreview> {
    this.assertEnabled();
    const media = this.mediaHandles.get(mediaHandle);
    if (!media) throw new Error(`FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE: unknown media handle ${mediaHandle}`);
    if (this.selectedMediaHandle !== mediaHandle) {
      throw new Error("FINAL_CUT_NATIVE_MEDIA_SELECTION_REQUIRED: select one Browser media result before insertion");
    }
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline must be frontmost");
    const live = await this.requireLiveState();
    if (!live.project?.id) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project identity is required for media insertion");
    if (!live.sequence?.id) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence identity is required for media insertion");
    const sequenceStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
    const beforeDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
    if (!sequenceStart || !beforeDuration) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence duration is unavailable");
    const insertionTime = operation === "append"
      ? addRational(sequenceStart, beforeDuration)
      : live.playheadTime;
    if (!insertionTime) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut playhead is unavailable for media insertion");
    const expiresAt = this.now() + 30_000;
    const previewToken = opaqueHandle(`${operation}-media-preview`);
    this.mediaInsertionPreviews.set(previewToken, {
      operation,
      mediaHandle,
      selectionMode,
      beforeDuration,
      insertionTime,
      projectId: live.project.id,
      sequenceId: live.sequence.id,
      revision: live.revision.id,
      expiresAt,
    });
    return {
      previewToken,
      operation,
      media,
      beforeDuration,
      insertionTime,
      ...(live.sequence?.id ? { sequenceId: live.sequence.id } : {}),
      revision: live.revision.id,
      command: operation === "append" ? "Append selected media" : "Insert selected media at playhead",
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async executeMediaInsertionNative(
    previewToken: string,
    expectedOperation?: NativeFinalCutMediaInsertionOperation,
    expectedSelectionMode?: "handle" | "selected",
  ): Promise<NativeFinalCutMediaInsertionResult> {
    this.assertEnabled();
    const preview = this.mediaInsertionPreviews.get(previewToken);
    if (!preview) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: unknown media insertion preview");
    this.mediaInsertionPreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: media insertion preview has expired");
    if (expectedOperation && preview.operation !== expectedOperation) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: preview operation does not match execute operation");
    if (expectedSelectionMode && preview.selectionMode !== expectedSelectionMode) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: preview selection mode does not match execute operation");
    const media = this.mediaHandles.get(preview.mediaHandle);
    if (!media) throw new Error(`FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE: unknown media handle ${preview.mediaHandle}`);
    if (preview.selectionMode === "handle" && this.selectedMediaHandle !== preview.mediaHandle) {
      throw new Error("FINAL_CUT_NATIVE_MEDIA_SELECTION_REQUIRED: selected Browser media changed before insertion");
    }
    const before = await this.requireNativeWriteContext();
    const beforeLive = await this.requireLiveState();
    this.validateMediaInsertionBinding(preview, beforeLive);
    if (preview.selectionMode === "selected") await this.validateSelectedMediaBinding(media);
    try {
      // Re-select by the stable Browser identity immediately before the edit. The
      // cached handle only proves what this process selected, not what Final Cut
      // currently has selected after another UI interaction.
      if (preview.selectionMode === "handle") await this.selectMediaNative(preview.mediaHandle);
      await this.focusTimelineForMediaInsertion();
      this.validateMediaInsertionBinding(preview, await this.requireLiveState());
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
    try {
      // A transport or focus error can arrive after the shortcut was issued.
      // Without a receiver completion receipt, retrying can duplicate the edit.
      await this.executeNativeScript(mediaInsertionScript(preview.operation));
    } catch (error) {
      throw new Error(`FINAL_CUT_NATIVE_PLACEMENT_OUTCOME_UNCERTAIN: placement may have been applied; recovery is required before retry: ${String(error)}`);
    }
    const operationId = opaqueHandle(`native-${preview.operation}-media`);
    let after: NativeFinalCutContext | undefined;
    let afterLive: EditorLiveState | undefined;
    try {
      after = await this.requireTimelineContext();
      afterLive = await this.waitForMediaInsertion(preview.beforeDuration, beforeLive.revision.id);
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}; placement may have been applied and recovery is required before retry`);
    }
    const afterDuration = afterLive.sequenceTimeRange?.duration ?? afterLive.sequence?.duration;
    const observation = mediaInsertionVerificationDetail(afterDuration, preview.beforeDuration, afterLive.revision.id, beforeLive.revision.id);
    const operation = {
      kind: "media-insertion",
      before,
      after,
      beforeLive,
      afterLive,
      beforeDuration: preview.beforeDuration,
      undoCommand: after.undoCommand,
    } satisfies NativeOperationRecord;
    if (!observation.verified) {
      throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${observation.detail}; placement may have been applied and recovery is required before retry`);
    }
    this.rememberOperation(operationId, operation);
    this.assertNativeRollbackReady(operationId, `${preview.operation} media insertion`, operation);
    return {
      operationId,
      previewToken,
      operation: preview.operation,
      media,
      before,
      after,
      beforeDuration: preview.beforeDuration,
      afterDuration: afterDuration!,
      beforeRevision: beforeLive.revision,
      afterRevision: afterLive.revision,
      verification: { verified: false, detail: `${observation.detail}; canonical source and placement are unverified; recovery is required` },
      undoAvailable: after.undoAvailable,
      ...(after.undoCommand ? { undoCommand: after.undoCommand } : {}),
    };
  }

  private async focusTimelineForMediaInsertion(): Promise<void> {
    if (!this.canDriveNativeMouse) return;
    const coordinates = (await this.executeNativeScript(timelineInsertionCoordinatesScript())).split("|").map(Number);
    const [originX, originY, width, height] = coordinates;
    if (![originX, originY, width, height].every(Number.isFinite)) {
      throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: could not resolve Final Cut timeline coordinates");
    }
    const x = Math.round(originX + width * 0.5);
    const y = Math.round(originY + height * 0.82);
    try {
      await this.executeNativeMouseScript(nativeMouseFocusSource(x, y));
    } catch (error) {
      if (nativeErrorCode(error) === "FINAL_CUT_NATIVE_CANCELLED" || nativeErrorCode(error) === "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT") throw error;
      throw new Error(`FINAL_CUT_NATIVE_AUTOMATION_FAILED: native timeline focus failed: ${String(error)}`);
    }
  }

  private async validateSelectedMediaBinding(media: NativeFinalCutMediaMatch): Promise<void> {
    const selected = await this.readSelectedMediaNative();
    if (selected.sourceIdentity !== media.sourceIdentity) {
      throw new Error("FINAL_CUT_NATIVE_MEDIA_SELECTION_CHANGED: selected Browser media changed before insertion");
    }
  }

  private async previewRangeNative(operation: NativeFinalCutRangeOperation, range: NativeFinalCutRange): Promise<NativeFinalCutRangePreview> {
    this.assertEnabled();
    const context = await this.requireTimelineContext();
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut's timeline window must be frontmost");
    const live = await this.requireLiveState();
    const sequenceStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
    const currentDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
    if (!sequenceStart || !currentDuration) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence duration is unavailable");
    const duration = subtractRational(range.end, range.start);
    if (compareRational(duration, zeroRational()) <= 0) throw new Error("INVALID_OPERATION: delete range must have start before end");
    if (compareRational(range.start, sequenceStart) < 0 || compareRational(range.end, addRational(sequenceStart, currentDuration)) > 0) {
      throw new Error("FINAL_CUT_NATIVE_RANGE_OUT_OF_BOUNDS: delete range must be inside the active sequence");
    }
    const expectedAfterDuration = subtractRational(currentDuration, duration);
    return this.createRangePreview(operation, range, currentDuration, expectedAfterDuration, live, undefined, context.target.identity);
  }

  private createRangePreview(
    operation: NativeFinalCutRangeOperation,
    range: NativeFinalCutRange,
    beforeDuration: RationalTime,
    expectedAfterDuration: RationalTime,
    live: EditorLiveState,
    targetDuration?: RationalTime,
    targetIdentity?: string,
  ): NativeFinalCutRangePreview {
    const expiresAt = this.now() + 30_000;
    const previewToken = opaqueHandle(`${operation}-preview`);
    this.rangePreviews.set(previewToken, {
      operation,
      range,
      beforeDuration,
      expectedAfterDuration,
      sequenceId: live.sequence?.id,
      revision: live.revision.id,
      ...(targetIdentity ? { targetIdentity } : {}),
      expiresAt,
    });
    return {
      previewToken,
      operation,
      range,
      beforeDuration,
      expectedAfterDuration: targetDuration ?? expectedAfterDuration,
      ...(live.sequence?.id ? { sequenceId: live.sequence.id } : {}),
      revision: live.revision.id,
      ...(targetIdentity ? { targetIdentity } : {}),
      command: operation === "delete-range" ? "Delete primary storyline range" : "Trim sequence to duration",
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async executeRangeNative(previewToken: string, expectedOperation?: NativeFinalCutRangeOperation): Promise<NativeFinalCutRangeResult> {
    this.assertEnabled();
    const preview = this.rangePreviews.get(previewToken);
    if (!preview) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: unknown range preview");
    this.rangePreviews.delete(previewToken);
    if (this.now() > preview.expiresAt) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: range preview has expired");
    if (expectedOperation && preview.operation !== expectedOperation) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: preview operation does not match execute operation");
    const before = await this.requireNativeWriteContext();
    const beforeLive = await this.requireLiveState();
    this.validateRangeBinding(preview, beforeLive, before);
    const rangeDuration = subtractRational(preview.range.end, preview.range.start);
    if (compareRational(rangeDuration, zeroRational()) === 0) {
      return {
        operationId: opaqueHandle("native-noop"),
        previewToken,
        operation: preview.operation,
        range: preview.range,
        before,
        after: before,
        beforeDuration: preview.beforeDuration,
        afterDuration: preview.beforeDuration,
        expectedAfterDuration: preview.expectedAfterDuration,
        beforeRevision: beforeLive.revision,
        afterRevision: beforeLive.revision,
        verification: { verified: true, detail: "Requested duration is already at or below the active sequence duration" },
        undoAvailable: false,
      };
    }
    try {
      await this.positionAndDeleteRange(preview.range, beforeLive, async () => {
        this.validateRangeBinding(preview, await this.requireLiveState());
      });
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
    const after = await this.requireTimelineContext();
    const afterLive = await this.waitForDuration(preview.expectedAfterDuration, beforeLive.revision.id);
    const detail = durationVerificationDetail(
      afterLive.sequenceTimeRange?.duration ?? afterLive.sequence?.duration,
      preview.expectedAfterDuration,
      afterLive.sequence?.frameDuration ?? beforeLive.sequence?.frameDuration,
    );
    if (!detail.verified) throw new Error(`FINAL_CUT_NATIVE_VERIFICATION_FAILED: ${detail.detail}`);
    const operationId = opaqueHandle(`native-${preview.operation}`);
    const operation = {
      kind: "range",
      before,
      after,
      beforeLive,
      afterLive,
      beforeDuration: preview.beforeDuration,
      undoCommand: after.undoCommand,
    } satisfies NativeOperationRecord;
    this.rememberOperation(operationId, operation);
    this.assertNativeRollbackReady(operationId, preview.operation, operation);
    return {
      operationId,
      previewToken,
      operation: preview.operation,
      range: preview.range,
      before,
      after,
      beforeDuration: preview.beforeDuration,
      afterDuration: afterLive.sequenceTimeRange?.duration ?? afterLive.sequence?.duration ?? preview.expectedAfterDuration,
      expectedAfterDuration: preview.expectedAfterDuration,
      beforeRevision: beforeLive.revision,
      afterRevision: afterLive.revision,
      verification: { verified: true, detail: detail.detail },
      undoAvailable: after.undoAvailable,
      ...(after.undoCommand ? { undoCommand: after.undoCommand } : {}),
    };
  }

  private validateRangeBinding(
    preview: { sequenceId?: string; revision?: string; beforeDuration: RationalTime; targetIdentity?: string },
    live: EditorLiveState,
    context?: NativeFinalCutContext,
  ): void {
    if (preview.sequenceId && live.sequence?.id !== preview.sequenceId) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active sequence changed");
    if (preview.revision && live.revision.id !== preview.revision) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead or timeline revision changed");
    if (preview.targetIdentity && context && context.target.identity !== preview.targetIdentity) {
      throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: native target changed");
    }
    const currentDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
    if (!currentDuration || compareRational(currentDuration, preview.beforeDuration) !== 0) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: sequence duration changed");
  }

  private async requireLiveState(): Promise<EditorLiveState> {
    if (!this.liveState) throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut state is required for range operations");
    return this.liveState();
  }

  private validateMediaInsertionBinding(
    preview: { projectId: string; sequenceId: string; revision: string; beforeDuration: RationalTime; insertionTime: RationalTime; operation: NativeFinalCutMediaInsertionOperation },
    live: EditorLiveState,
  ): void {
    if (live.project?.id !== preview.projectId) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active project changed");
    if (live.sequence?.id !== preview.sequenceId) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active sequence changed");
    if (live.revision.id !== preview.revision) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead or timeline revision changed");
    const currentDuration = live.sequenceTimeRange?.duration ?? live.sequence?.duration;
    if (!currentDuration || compareRational(currentDuration, preview.beforeDuration) !== 0) {
      throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: sequence duration changed");
    }
    const currentStart = live.sequenceTimeRange?.start ?? live.sequence?.startTime;
    if (preview.operation === "append" && (!currentStart || compareRational(addRational(currentStart, currentDuration), preview.insertionTime) !== 0)) {
      throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: append insertion position changed");
    }
    if (preview.operation === "insert" && (!live.playheadTime || compareRational(live.playheadTime, preview.insertionTime) !== 0)) {
      throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead changed");
    }
  }

  private validateTitleBinding(
    preview: { sequenceId?: string; revision: string; start: RationalTime; target: "playhead" | "selected-range" },
    live: EditorLiveState,
  ): void {
    if (preview.sequenceId && live.sequence?.id !== preview.sequenceId) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active sequence changed");
    if (live.revision.id !== preview.revision) throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead or timeline revision changed");
    if (preview.target === "playhead" && (!live.playheadTime || compareRational(live.playheadTime, preview.start) !== 0)) {
      throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead changed");
    }
  }

  private async waitForMediaInsertion(expectedBeforeDuration: RationalTime, previousRevision: string): Promise<EditorLiveState> {
    const deadline = this.now() + 5_000;
    let latest = await this.requireLiveState();
    while (this.now() < deadline) {
      const duration = latest.sequenceTimeRange?.duration ?? latest.sequence?.duration;
      if (duration && compareRational(duration, expectedBeforeDuration) > 0 && latest.revision.id !== previousRevision) return latest;
      await this.sleep(100);
      latest = await this.requireLiveState();
    }
    return latest;
  }

  private async waitForRevision(previousRevision: string): Promise<EditorLiveState> {
    const deadline = this.now() + 5_000;
    let latest = await this.requireLiveState();
    while (this.now() < deadline) {
      if (latest.revision.id !== previousRevision) return latest;
      await this.sleep(100);
      latest = await this.requireLiveState();
    }
    return latest;
  }

  private async waitForDuration(expected: RationalTime, previousRevision: string): Promise<EditorLiveState> {
    const deadline = this.now() + 5_000;
    let latest = await this.requireLiveState();
    while (this.now() < deadline) {
      const duration = latest.sequenceTimeRange?.duration ?? latest.sequence?.duration;
      if (duration && durationVerificationDetail(duration, expected, latest.sequence?.frameDuration).verified && latest.revision.id !== previousRevision) return latest;
      await new Promise((resolve) => setTimeout(resolve, 100));
      latest = await this.requireLiveState();
    }
    return latest;
  }

  private async waitForUndo(operation: NativeOperationRecord): Promise<EditorLiveState | undefined> {
    if (!operation.afterLive || !this.liveState) return undefined;
    const deadline = this.now() + 5_000;
    let latest = await this.requireLiveState();
    while (this.now() < deadline) {
      const duration = latest.sequenceTimeRange?.duration ?? latest.sequence?.duration;
      const durationRestored = operation.beforeDuration
        ? Boolean(duration && compareRational(duration, operation.beforeDuration) === 0)
        : true;
      if (latest.revision.id !== operation.afterLive.revision.id && durationRestored) return latest;
      await this.sleep(100);
      latest = await this.requireLiveState();
    }
    return latest;
  }

  private async positionAndDeleteRange(
    range: NativeFinalCutRange,
    beforeLive: EditorLiveState,
    validateRetry: NativeRetryValidator,
  ): Promise<void> {
    const startTimecode = this.toTimecode(range.start, beforeLive);
    const endTimecode = this.toTimecode(range.end, beforeLive);
    const executeRange = async (): Promise<void> => {
      await this.executeNativeScript(setPlayheadScript(startTimecode));
      await this.waitForPlayhead(range.start, beforeLive.sequence?.id);
      await this.executeNativeScript(markRangeStartScript());
      await this.executeNativeScript(setPlayheadScript(endTimecode));
      await this.waitForPlayhead(range.end, beforeLive.sequence?.id);
      await this.executeNativeScript(markRangeEndAndDeleteScript());
    };
    await this.executeNativeSequence(executeRange, validateRetry);
  }

  private async executeNativeCommand(script: string, validateRetry?: NativeRetryValidator): Promise<void> {
    try {
      await this.executeNativeScript(script);
    } catch (error) {
      if (!isRecoverableNativeFocusRace(error)) throw error;
      await validateRetry?.(await this.prepareNativeRetry());
      await this.executeNativeScript(script);
    }
  }

  private async executeNativeSequence(execute: () => Promise<void>, validateRetry: NativeRetryValidator): Promise<void> {
    try {
      await execute();
    } catch (error) {
      if (!isRecoverableNativeFocusRace(error)) throw error;
      await validateRetry(await this.prepareNativeRetry());
      await execute();
    }
  }

  private async prepareNativeRetry(): Promise<NativeFinalCutContext> {
    await this.ensureTimelineReady();
    const recovered = await this.inspectRawNative();
    if (!recovered.available) {
      throw new Error(`${recovered.error?.code ?? "FINAL_CUT_NATIVE_UNAVAILABLE"}: ${recovered.error?.message ?? "native retry context unavailable"}`);
    }
    return recovered;
  }

  private assertRetryContext(expected: NativeFinalCutContext, recovered: NativeFinalCutContext, requirePlayhead = false): void {
    const targetChanged = expected.target.kind !== recovered.target.kind
      || expected.target.name !== recovered.target.name
      || expected.target.role !== recovered.target.role;
    const occurrenceChanged = expected.target.kind === "selected-clip" && recovered.target.kind === "selected-clip"
      && (expected.target.identity && recovered.target.identity
        ? expected.target.identity !== recovered.target.identity
        : expected.target.occurrenceIndex !== undefined && recovered.target.occurrenceIndex !== undefined
          ? expected.target.occurrenceIndex !== recovered.target.occurrenceIndex
          : true);
    const scopeChanged = expected.target.projectId !== recovered.target.projectId
      || expected.target.sequenceId !== recovered.target.sequenceId
      || expected.target.revision?.id !== recovered.target.revision?.id
      || expected.target.revision?.sequence !== recovered.target.revision?.sequence;
    const playheadChanged = requirePlayhead
      && (!expected.playheadTime || !recovered.playheadTime || expected.playheadTime !== recovered.playheadTime);
    if (targetChanged || occurrenceChanged || scopeChanged || playheadChanged) {
      throw new Error("FINAL_CUT_NATIVE_RETRY_TARGET_CHANGED: Final Cut selection or playhead changed during focus recovery");
    }
  }

  private async waitForPlayhead(expected: RationalTime, sequenceId?: string): Promise<EditorLiveState> {
    const deadline = this.now() + 5_000;
    let latest = await this.requireLiveState();
    while (this.now() < deadline) {
      if ((!sequenceId || latest.sequence?.id === sequenceId) && latest.playheadTime && compareRational(latest.playheadTime, expected) === 0) return latest;
      await this.sleep(100);
      latest = await this.requireLiveState();
    }
    throw new Error("FINAL_CUT_NATIVE_PLAYHEAD_VERIFICATION_FAILED: Final Cut did not move to the requested frame");
  }

  private toTimecode(time: RationalTime, live: EditorLiveState): string {
    const sequence = live.sequence;
    if (!sequence) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut sequence frame rate is unavailable");
    const relative = subtractRational(time, sequence.startTime);
    const frames = divideRationalFloor(relative, sequence.frameDuration);
    const nominalFps = Math.max(1, Math.round(Number(sequence.frameDuration.timescale) / Number(sequence.frameDuration.value)));
    return formatTimecode(frames, nominalFps);
  }

  private assertEnabled(): void {
    if (!this.enabled) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native writes are disabled");
  }

  private async withNativeUi<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const request = { signal: signal ?? this.requestContext.getStore()?.signal };
    return this.requestContext.run(request, async () => {
    const outermost = this.nativeUiDepth === 0;
    if (outermost && this.enabled) {
      if (this.nativeOperationLease) this.nativeOperationLease.acquire();
      else this.suspendLiveConnection?.();
    }
    this.nativeUiDepth += 1;
    try {
      return await operation();
    } finally {
      this.nativeUiDepth -= 1;
      if (outermost && this.enabled) {
        if (this.nativeOperationLease) this.nativeOperationLease.release();
        else this.resumeLiveConnection?.();
      }
    }
    });
  }

  private async validateOccurrenceBinding(occurrence: NativeFinalCutOccurrence): Promise<void> {
    if (!this.liveState || !occurrence.revision) return;
    const live = await this.liveState().catch(() => undefined);
    if (!live) return;
    if (occurrence.sequenceId && live.sequence?.id !== occurrence.sequenceId) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: active sequence changed");
    }
    if (live.revision.id !== occurrence.revision) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: playhead or timeline revision changed");
    }
    if (occurrence.start && occurrence.duration && live.playheadTime) {
      const start = parseRationalNumber(occurrence.start);
      const duration = parseRationalNumber(occurrence.duration);
      const playhead = Number(live.playheadTime.value) / Number(live.playheadTime.timescale);
      if (start !== undefined && duration !== undefined && (playhead < start || playhead >= start + duration)) {
        throw new Error("FINAL_CUT_NATIVE_PLAYHEAD_OUTSIDE_OCCURRENCE: playhead is outside the target occurrence");
      }
    }
  }

  private async validateSelectedPictureInPictureAnchor(anchor: NativeFinalCutOccurrence): Promise<void> {
    if (!anchor.identity) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_ID_UNAVAILABLE: native PIP requires a stable anchor occurrence identity");
    }
    const context = await this.requireTimelineContext();
    if (context.target.kind !== "selected-clip" || context.target.identity !== anchor.identity) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: selected timeline occurrence does not match the requested anchor");
    }
    const reread = await this.locateOccurrenceNative(anchor.mediaHandle, true);
    if (reread.status !== "unique" || reread.occurrences[0]?.identity !== anchor.identity) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: anchor occurrence identity became ambiguous or changed");
    }
    const observed = reread.occurrences[0]!;
    if (anchor.start && observed.start && parseRationalString(anchor.start, "anchor start")
      && compareRational(parseRationalString(anchor.start, "anchor start"), parseRationalString(observed.start, "observed anchor start")) !== 0) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: anchor occurrence start changed");
    }
    if (anchor.duration && observed.duration && parseRationalString(anchor.duration, "anchor duration")
      && compareRational(parseRationalString(anchor.duration, "anchor duration"), parseRationalString(observed.duration, "observed anchor duration")) !== 0) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: anchor occurrence duration changed");
    }
  }

  private async readPictureInPictureOccurrence(
    preview: { mediaHandle: string; start: RationalTime; duration: RationalTime },
    anchor: NativeFinalCutOccurrence,
  ): Promise<NativeFinalCutOccurrence> {
    const located = await this.locateOccurrenceNative(preview.mediaHandle, true);
    const matches = located.occurrences.filter((occurrence) => pictureInPictureOccurrenceMatchesRange(occurrence, preview));
    if (matches.length === 0) {
      throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_OCCURRENCE_UNAVAILABLE: inserted clip range was not read back");
    }
    if (matches.length > 1) {
      throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_OCCURRENCE_AMBIGUOUS: multiple inserted clips match the requested range");
    }
    const occurrence = matches[0]!;
    if (!occurrence.identity) {
      throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_OCCURRENCE_UNAVAILABLE: inserted clip has no stable identity");
    }
    const context = await this.requireTimelineContext();
    if (context.target.kind !== "selected-clip" || context.target.identity !== occurrence.identity) {
      throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_OCCURRENCE_STALE: selected clip does not match the inserted occurrence");
    }
    if (!anchor.identity) {
      throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_ID_UNAVAILABLE: native PIP anchor identity is unavailable");
    }
    return occurrence;
  }

  private async ensureOccurrenceRange(occurrence: NativeFinalCutOccurrence): Promise<void> {
    if (occurrence.start && occurrence.duration) return;
    if (occurrence.timelineOffset === undefined) {
      throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: occurrence has no selectable timeline position");
    }

    const originalLive = await this.requireLiveState();
    if (!originalLive.playheadTime) {
      throw new Error("FINAL_CUT_NATIVE_PLAYHEAD_UNAVAILABLE: exact occurrence range discovery requires a live playhead");
    }

    let startLive: EditorLiveState | undefined;
    let endLive: EditorLiveState | undefined;
    try {
      await this.executeNativeScript(occurrenceRangeEndpointScript(occurrence.timelineOffset, "start"));
      startLive = await this.waitForLivePlayheadChangeOrCurrent(originalLive, "start");
      await this.executeNativeScript(occurrenceRangeEndpointScript(occurrence.timelineOffset, "end"));
      endLive = await this.waitForLivePlayheadChangeOrCurrent(startLive, "end");
    } finally {
      try {
        await this.executeNativeScript(setPlayheadScript(this.toTimecode(originalLive.playheadTime, originalLive)));
        await this.waitForPlayhead(originalLive.playheadTime, originalLive.sequence?.id);
      } catch {
        // Preserve the original discovery error; the next native operation will
        // fail closed if Final Cut did not return to the original playhead.
      }
    }

    const start = startLive?.playheadTime;
    const end = endLive?.playheadTime;
    if (!start || !end || compareRational(end, start) <= 0) {
      throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: Final Cut did not expose positive clip-range endpoints");
    }
    const duration = subtractRational(end, start);
    if (originalLive.sequence?.frameDuration && !isFrameAligned(duration, zeroRational(), originalLive.sequence.frameDuration)) {
      throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: Final Cut returned a non-frame-aligned clip range");
    }
    occurrence.start = rationalText(start);
    occurrence.duration = rationalText(duration);
  }

  private async waitForLivePlayheadChangeOrCurrent(previous: EditorLiveState, endpoint: "start" | "end"): Promise<EditorLiveState> {
    const deadline = this.now() + 5_000;
    let latest = await this.requireLiveState();
    let stableStartPlayhead: RationalTime | undefined;
    while (this.now() < deadline) {
      if (latest.playheadTime) {
        const changed = !previous.playheadTime || compareRational(latest.playheadTime, previous.playheadTime) !== 0;
        if (endpoint === "end" && changed) return latest;
        if (endpoint === "start") {
          if (changed) return latest;
          if (stableStartPlayhead && compareRational(stableStartPlayhead, latest.playheadTime) === 0) return latest;
          stableStartPlayhead = latest.playheadTime;
        }
      }
      await this.sleep(100);
      latest = await this.requireLiveState();
    }
    throw new Error(`FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: Final Cut did not expose the ${endpoint} endpoint playhead`);
  }

  private async requireTimelineTarget(operation: NativeFinalCutEdit): Promise<NativeFinalCutContext> {
    const context = await this.requireTimelineContext();
    if (requiresClip(operation) && context.target.kind !== "selected-clip") {
      throw new Error("FINAL_CUT_NATIVE_SELECTION_REQUIRED: select exactly one clip in Final Cut Pro");
    }
    if (!requiresClip(operation) && (context.target.kind === "none" || context.target.kind === "unknown")) {
      throw new Error("FINAL_CUT_NATIVE_SELECTION_REQUIRED: position the playhead in Final Cut Pro");
    }
    this.assertNativeWriteContext(context);
    return context;
  }

  private async requireNativeWriteContext(): Promise<NativeFinalCutContext> {
    const context = await this.requireTimelineContext();
    this.assertNativeWriteContext(context);
    return context;
  }

  private assertNativeWriteContext(context: NativeFinalCutContext): void {
    if (!context.readiness.selectedTarget) {
      throw new Error("FINAL_CUT_NATIVE_SELECTION_REQUIRED: position the playhead or select a timeline target in Final Cut Pro");
    }
    if (context.target.kind === "selected-clip" && !context.readiness.targetBound) {
      throw new Error("FINAL_CUT_NATIVE_TARGET_BINDING_UNAVAILABLE: selected occurrence is not bound to the active project, sequence, and revision");
    }
  }

  private assertNativeRollbackReady(operationId: string, operation: string, record: NativeOperationRecord): void {
    const evidence = record.rollbackEvidence ?? nativeRollbackEvidence(record);
    record.rollbackEvidence = evidence;
    if (!evidence.timelineScopeBound) {
      throw new NativeFinalCutPartialMutationError({
        operationId,
        recoveryHandle: operationId,
        operation,
        mutationApplied: true,
        safeToRetry: false,
        recovery: { tool: "editor.native.undo", operationId },
        evidence,
        cause: {
          code: "FINAL_CUT_NATIVE_TARGET_CHANGED",
          message: `Final Cut project or sequence changed during ${operation}; the applied mutation requires recovery before retry`,
        },
      });
    }
    if (!evidence.mutationObserved) {
      throw new NativeFinalCutPartialMutationError({
        operationId,
        recoveryHandle: operationId,
        operation,
        mutationApplied: true,
        safeToRetry: false,
        recovery: { tool: "editor.native.undo", operationId },
        evidence,
        cause: {
          code: "FINAL_CUT_NATIVE_MUTATION_EVIDENCE_UNAVAILABLE",
          message: `Final Cut did not expose mutation-bound revision, target, or Undo evidence after ${operation}`,
        },
      });
    }
    if (!evidence.targetBound) {
      throw new NativeFinalCutPartialMutationError({
        operationId,
        recoveryHandle: operationId,
        operation,
        mutationApplied: true,
        safeToRetry: false,
        recovery: { tool: "editor.native.undo", operationId },
        evidence,
        cause: {
          code: "FINAL_CUT_NATIVE_TARGET_BINDING_UNAVAILABLE",
          message: `Final Cut did not preserve the native target binding after ${operation}; the applied mutation requires recovery before retry`,
        },
      });
    }
    if (!record.after.undoAvailable || !record.after.undoCommand) {
      throw new NativeFinalCutPartialMutationError({
        operationId,
        recoveryHandle: operationId,
        operation,
        mutationApplied: true,
        safeToRetry: false,
        recovery: { tool: "editor.native.undo", operationId },
        evidence,
        cause: {
          code: "FINAL_CUT_NATIVE_UNDO_UNAVAILABLE",
          message: `Final Cut did not expose operation-specific Undo after ${operation}; the applied mutation requires recovery before retry`,
        },
      });
    }
    if ((record.before.undoAvailable || record.before.undoCommand) && (
      !record.before.undoCommand || record.after.undoCommand === record.before.undoCommand
    )) {
      throw new NativeFinalCutPartialMutationError({
        operationId,
        recoveryHandle: operationId,
        operation,
        mutationApplied: true,
        safeToRetry: false,
        recovery: { tool: "editor.native.undo", operationId },
        evidence,
        cause: {
          code: "FINAL_CUT_NATIVE_UNDO_UNBOUND",
          message: `Final Cut's post-mutation Undo command was not distinguishable from pre-existing history after ${operation}; the applied mutation requires recovery before retry`,
        },
      });
    }
  }

  private async requireTimelineContext(): Promise<NativeFinalCutContext> {
    const context = await this.attachLiveState(await this.ensureTimelineReady());
    if (!context.available) {
      throw new Error(`${context.error?.code ?? "FINAL_CUT_NATIVE_UNAVAILABLE"}: ${context.error?.message ?? "native timeline context unavailable"}`);
    }
    if (context.target.kind === "playhead") {
      const detailed = await this.inspectRawNative();
      if (detailed.available && detailed.frontWindow && detailed.timelineWindowAvailable) return detailed;
    }
    return context;
  }

  private async ensureTimelineReady(): Promise<NativeFinalCutContext> {
    const deadline = this.now() + this.nativePreflightTimeoutMs;
    let lastCode = "FINAL_CUT_NATIVE_NO_TIMELINE_WINDOW";
    let lastMessage = "Final Cut has no accessible timeline window; open a project timeline and retry";
    let lastContext: NativeFinalCutContext | undefined;

    while (this.now() < deadline) {
      try {
        const observedContext = parseContext(await this.executeNativeScript(
          timelinePreflightScript(),
          deadline,
          "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT",
        ));
        const context = reconcileTimelineFocus(observedContext);
        lastContext = context;
        if (!context.timelineWindowAvailable) {
          lastCode = "FINAL_CUT_NATIVE_NO_TIMELINE_WINDOW";
          lastMessage = "Final Cut has no accessible timeline window; open a project timeline and retry";
        } else if (context.overlayBlocked) {
          lastCode = "FINAL_CUT_NATIVE_OVERLAY_BLOCKED";
          lastMessage = "The Framekit window could not be minimized; close or minimize the overlay and retry";
        } else if (!context.frontmost) {
          lastCode = "FINAL_CUT_NATIVE_NOT_FRONTMOST";
          lastMessage = "Final Cut is running but is not the frontmost application";
        } else if (!context.timelineFocused) {
          lastCode = "FINAL_CUT_NATIVE_TIMELINE_FOCUS_REQUIRED";
          lastMessage = "Final Cut's timeline pane could not be focused; click the timeline and retry";
        } else {
          return context;
        }
      } catch (error) {
        const code = nativeErrorCode(error);
        if (code === "FINAL_CUT_NATIVE_PERMISSION_REQUIRED") throw new NativeFinalCutPreflightError(code, nativeErrorMessage(error), lastContext);
        if (code === "FINAL_CUT_NATIVE_CANCELLED") throw new NativeFinalCutPreflightError(code, nativeErrorMessage(error), lastContext);
        lastCode = code;
        lastMessage = nativeErrorMessage(error);
      }
      if (this.now() >= deadline) break;
      await this.sleep(Math.min(100, deadline - this.now()));
    }
    throw new NativeFinalCutPreflightError(lastCode, lastMessage, lastContext);
  }

  private async requireAvailableContext(deadline?: number): Promise<NativeFinalCutContext> {
    const context = await this.inspectRawNative(deadline);
    if (!context.available) throw new Error(`${context.error?.code ?? "FINAL_CUT_NATIVE_UNAVAILABLE"}: ${context.error?.message ?? "native context unavailable"}`);
    return context;
  }

  private async ensureBrowserReady(deadline?: number, timeoutCode = "FINAL_CUT_NATIVE_MEDIA_IMPORT_TIMEOUT"): Promise<NativeFinalCutContext> {
    try {
      await this.executeNativeScript(browserFocusScript(), deadline, timeoutCode);
    } catch (error) {
      throw new Error(`${nativeErrorCode(error)}: ${String(error)}`);
    }
    const context = await this.requireAvailableContext(deadline);
    if (!context.frontmost) throw new Error("FINAL_CUT_NATIVE_NOT_FRONTMOST: Final Cut could not be brought to the front for Browser automation");
    return context;
  }

  private async selectTimelineOccurrence(timelineOffset: number): Promise<void> {
    const coordinates = (await this.executeNativeScript(timelineSelectionCoordinatesScript())).split("|").map(Number);
    const [originX, originY, windowWidth, windowHeight] = coordinates;
    if (![originX, originY, windowWidth, windowHeight].every(Number.isFinite)) {
      throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: could not resolve Final Cut window coordinates");
    }
    const x = Math.round(originX + timelineOffset);
    const y = Math.round(originY + (windowHeight * 0.77));
    try {
      await this.executeNativeMouseScript(nativeMouseSelectionSource(x, y));
    } catch (error) {
      if (nativeErrorCode(error) === "FINAL_CUT_NATIVE_CANCELLED" || nativeErrorCode(error) === "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT") throw error;
      throw new Error(`FINAL_CUT_NATIVE_AUTOMATION_FAILED: native timeline selection failed: ${String(error)}`);
    }
  }

  private async executeNativeMouseScript(source: string): Promise<void> {
    if (this.nativeMouseExecutor) {
      this.dispatchContext.getStore()?.();
      await this.nativeMouseExecutor(source);
      return;
    }
    const requestSignal = this.requestContext.getStore()?.signal;
    const effectiveDeadline = this.now() + this.nativePreflightTimeoutMs;
    if (requestSignal?.aborted) throw new Error("FINAL_CUT_NATIVE_CANCELLED: native request was cancelled");
    const remaining = effectiveDeadline - this.now();
    if (remaining <= 0) throw new Error("FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT: native automation deadline expired");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelListener: (() => void) | undefined;
    let timedOut = false;
    let cancelled = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT: native automation deadline expired"));
      }, remaining);
    });
    const cancellation = requestSignal
      ? new Promise<never>((_, reject) => {
        cancelListener = () => {
          cancelled = true;
          controller.abort();
          reject(new Error("FINAL_CUT_NATIVE_CANCELLED: native request was cancelled"));
        };
        requestSignal.addEventListener("abort", cancelListener, { once: true });
      })
      : undefined;
    this.dispatchContext.getStore()?.();
    const execution = execFile("swift", ["-e", source], { signal: controller.signal });
    try {
      await Promise.race([execution, timeout, ...(cancellation ? [cancellation] : [])]);
    } catch (error) {
      if (timedOut) throw new Error("FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT: native automation deadline expired");
      if (cancelled || requestSignal?.aborted) throw new Error("FINAL_CUT_NATIVE_CANCELLED: native request was cancelled");
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (requestSignal && cancelListener) requestSignal.removeEventListener("abort", cancelListener);
      void execution.catch(() => {});
    }
  }

  private stableMediaHandle(identity: string): string {
    return `media-import-${createHash("sha256").update(identity).digest("hex").slice(0, 24)}`;
  }

  private async executeNativeScript(
    script: string,
    deadline?: number,
    timeoutCode = "FINAL_CUT_NATIVE_MEDIA_IMPORT_TIMEOUT",
  ): Promise<string> {
    const requestSignal = this.requestContext.getStore()?.signal;
    const effectiveDeadline = deadline ?? this.now() + this.nativePreflightTimeoutMs;
    if (requestSignal?.aborted) throw new Error("FINAL_CUT_NATIVE_CANCELLED: native request was cancelled");
    const remaining = effectiveDeadline - this.now();
    if (remaining <= 0) throw new Error(`${timeoutCode}: native automation deadline expired`);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelListener: (() => void) | undefined;
    let timedOut = false;
    let cancelled = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`${timeoutCode}: native automation deadline expired`));
      }, remaining);
    });
    const cancellation = requestSignal
      ? new Promise<never>((_, reject) => {
        cancelListener = () => {
          cancelled = true;
          controller.abort();
          reject(new Error("FINAL_CUT_NATIVE_CANCELLED: native request was cancelled"));
        };
        requestSignal.addEventListener("abort", cancelListener, { once: true });
      })
      : undefined;
    this.dispatchContext.getStore()?.();
    const execution = this.executor(script, { signal: controller.signal });
    try {
      return await Promise.race([execution, timeout, ...(cancellation ? [cancellation] : [])]);
    } catch (error) {
      if (timedOut) throw new Error(`${timeoutCode}: native automation deadline expired`);
      if (cancelled || requestSignal?.aborted) throw new Error("FINAL_CUT_NATIVE_CANCELLED: native request was cancelled");
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (requestSignal && cancelListener) requestSignal.removeEventListener("abort", cancelListener);
      void execution.catch(() => {});
    }
  }
}

function nativeRollbackEvidence(record: NativeOperationRecord): NativeFinalCutRollbackEvidence {
  const beforeRevision = record.beforeLive?.revision.id;
  const afterRevision = record.afterLive?.revision.id;
  const revisionAdvanced = Boolean(beforeRevision && afterRevision && beforeRevision !== afterRevision);
  const timelineScopeBound = !record.beforeLive || !record.afterLive
    || Boolean(
      record.beforeLive.project?.id
      && record.afterLive.project?.id
      && record.beforeLive.project.id === record.afterLive.project.id
      && record.beforeLive.sequence?.id
      && record.afterLive.sequence?.id
      && record.beforeLive.sequence.id === record.afterLive.sequence.id,
    );
  const beforeTargetIdentity = record.before.target.identity;
  const afterTargetIdentity = record.after.target.identity;
  const sameTargetBound = record.before.target.kind === record.after.target.kind
    && (beforeTargetIdentity && afterTargetIdentity
      ? beforeTargetIdentity === afterTargetIdentity
      : !beforeTargetIdentity && !afterTargetIdentity
        && (record.before.target.occurrenceIndex !== undefined && record.after.target.occurrenceIndex !== undefined
          ? record.before.target.occurrenceIndex === record.after.target.occurrenceIndex
          : record.before.target.kind !== "selected-clip"
            && (record.before.target.kind === "playhead" || record.before.target.name === record.after.target.name)));
  const insertedTargetBound = (record.kind === "title-placement"
    || record.kind === "picture-in-picture"
    || record.kind === "transition-placement")
    && (record.before.target.kind === "playhead" || record.before.target.kind === "selected-clip")
    && record.after.target.kind === "selected-clip"
    && Boolean(afterTargetIdentity);
  const targetBound = sameTargetBound || insertedTargetBound;
  const undoCommandChanged = record.before.undoCommand !== record.after.undoCommand;
  const beforeDuration = record.beforeDuration;
  const afterDuration = record.afterLive?.sequenceTimeRange?.duration ?? record.afterLive?.sequence?.duration;
  const durationChanged = Boolean(
    beforeDuration
      && afterDuration
      && compareRational(beforeDuration, afterDuration) !== 0,
  );
  const targetChanged = record.before.target.name !== record.after.target.name;
  return {
    ...(beforeRevision ? { beforeRevision } : {}),
    ...(afterRevision ? { afterRevision } : {}),
    revisionAdvanced,
    ...(record.beforeLive?.project?.id ? { projectId: record.beforeLive.project.id } : {}),
    ...(record.beforeLive?.sequence?.id ? { sequenceId: record.beforeLive.sequence.id } : {}),
    timelineScopeBound,
    ...(beforeTargetIdentity ? { beforeTargetIdentity } : {}),
    ...(afterTargetIdentity ? { afterTargetIdentity } : {}),
    targetBound,
    ...(record.before.undoCommand ? { beforeUndoCommand: record.before.undoCommand } : {}),
    ...(record.after.undoCommand ? { afterUndoCommand: record.after.undoCommand } : {}),
    undoCommandChanged,
    mutationObserved: revisionAdvanced || undoCommandChanged || targetChanged || durationChanged,
    ...(beforeDuration ? { beforeDuration: structuredClone(beforeDuration) } : {}),
    ...(afterDuration ? { afterDuration: structuredClone(afterDuration) } : {}),
  };
}

function verifyNativeUndo(
  operation: NativeOperationRecord,
  after: NativeFinalCutContext,
  afterLive?: EditorLiveState,
): NativeFinalCutUndoResult["verification"] {
  if (operation.kind === "media-insertion") {
    const expectedProject = operation.beforeLive?.project?.id;
    const expectedSequence = operation.beforeLive?.sequence?.id;
    if (!expectedProject || !expectedSequence || afterLive?.project?.id !== expectedProject || afterLive?.sequence?.id !== expectedSequence) {
      return { verified: false, detail: "project or sequence target changed during Undo" };
    }
    return { verified: false, detail: "canonical restoration and source integrity are unavailable; recovery is required" };
  }
  const liveRevisionAdvanced = Boolean(
    operation.afterLive
      && afterLive
      && afterLive.revision.id !== operation.afterLive.revision.id,
  );
  const selectedTargetRestored = operation.kind === "selection"
    && operation.before.target.kind === "selected-clip"
    && after.target.kind === "selected-clip"
    && operation.before.target.name === after.target.name;
  // Final Cut can undo clip metadata without advancing the workflow-extension
  // live revision, and its Undo action can clear the timeline selection. In
  // that case the consumed Undo command is the native UI proof; disposable
  // workflows still require canonical read-after-Undo digest equality.
  const nativeUndoConsumed = operation.kind === "selection"
    && operation.undoCommand !== undefined
    && after.undoCommand !== operation.undoCommand
    && (after.target.kind !== "selected-clip" || selectedTargetRestored);
  const selectionClearedAfterConsumedUndo = nativeUndoConsumed && after.target.kind !== "selected-clip";
  if (operation.afterLive && !liveRevisionAdvanced && !selectedTargetRestored && !nativeUndoConsumed) {
    return { verified: false, detail: "Final Cut did not expose a new revision after Undo" };
  }
  if (operation.beforeDuration) {
    const duration = afterLive?.sequenceTimeRange?.duration ?? afterLive?.sequence?.duration;
    const detail = durationVerificationDetail(duration, operation.beforeDuration);
    if (!detail.verified) return detail;
  }
  if (operation.before.target.identity && after.target.identity !== operation.before.target.identity && !selectionClearedAfterConsumedUndo) {
    return { verified: false, detail: "native target identity changed during Undo" };
  }
  if (operation.kind === "selection" && operation.before.target.name !== after.target.name && !selectionClearedAfterConsumedUndo) {
    return {
      verified: false,
      detail: `expected selected target ${operation.before.target.name ?? "<unnamed>"}, observed ${after.target.name ?? "<unnamed>"}`,
    };
  }
  return { verified: true, detail: "Final Cut restored the native edit's pre-operation state" };
}

function assertNativeTitleAsset(asset: EditorAsset): void {
  if (!asset.id.trim() || !asset.name.trim()) throw new Error("TITLE_ASSET_NOT_FOUND: native title asset identity is incomplete");
  if (asset.kind !== "title") throw new Error(`TITLE_ASSET_INCOMPATIBLE: ${asset.id} is not a Final Cut title asset`);
  if (!nativeTitleIdentity(asset)) {
    throw new Error("TITLE_ASSET_NATIVE_ID_REQUIRED: filesystem-observed title assets must be rediscovered by Final Cut before placement");
  }
}

function nativeTitleIdentity(asset: EditorAsset): string | undefined {
  const idIdentity = titleIdentityFromId(asset.id);
  return idIdentity?.trim() || undefined;
}

function publicTitleAsset(asset: EditorAsset): Pick<EditorAsset, "id" | "kind" | "name" | "vendor"> {
  return { id: asset.id, kind: asset.kind, name: asset.name, vendor: asset.vendor };
}

function verifyNativeTitle(
  preview: {
    asset: EditorAsset;
    text: string;
    start: RationalTime;
    end: RationalTime;
    duration: RationalTime;
  },
  beforeLive: EditorLiveState,
  after: NativeFinalCutContext,
  afterLive: EditorLiveState,
): NativeFinalCutTitleResult["verification"] {
  if (afterLive.revision.id === beforeLive.revision.id) {
    return { verified: false, detail: "Final Cut did not expose a new revision after native title placement" };
  }
  if (after.target.kind !== "selected-clip") {
    return { verified: false, detail: "Final Cut did not expose the inserted title as the selected timeline item" };
  }
  const observedName = after.target.name ?? "";
  if (!observedName.toLowerCase().includes(preview.asset.name.toLowerCase())
    && !observedName.toLowerCase().includes(preview.text.toLowerCase())) {
    return { verified: false, detail: `Final Cut selected ${observedName || "an unnamed item"}, not ${preview.asset.name}` };
  }
  if (!after.undoAvailable || !after.undoCommand) {
    return { verified: false, detail: "Final Cut did not expose an Undo command for the native title placement" };
  }
  return {
    verified: true,
    detail: `Final Cut selected ${preview.asset.name} for ${preview.start.value}/${preview.start.timescale}-${preview.end.value}/${preview.end.timescale} (${preview.duration.value}/${preview.duration.timescale}) at revision ${afterLive.revision.id}`,
  };
}

function validatePictureInPictureRequest(
  request: NativeFinalCutPictureInPictureRequest,
  sequenceStart: RationalTime,
  sequenceDuration: RationalTime,
  frameDuration: RationalTime,
  start: RationalTime,
  end: RationalTime,
): void {
  if (compareRational(request.duration, zeroRational()) <= 0) {
    throw new Error("INVALID_OPERATION: native picture-in-picture duration must be positive");
  }
  if (!isFrameAligned(start, sequenceStart, frameDuration) || !isFrameAligned(request.duration, zeroRational(), frameDuration)) {
    throw new Error("INVALID_OPERATION: native picture-in-picture range must align to the sequence frame duration");
  }
  const sequenceEnd = addRational(sequenceStart, sequenceDuration);
  if (compareRational(start, sequenceStart) < 0 || compareRational(end, sequenceEnd) > 0) {
    throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_RANGE_OUT_OF_BOUNDS: placement must be inside the active sequence");
  }
  if (!Number.isFinite(request.position.x) || !Number.isFinite(request.position.y)) {
    throw new Error("INVALID_OPERATION: native picture-in-picture position must be finite");
  }
  if (!Number.isFinite(request.scale) || request.scale <= 0) {
    throw new Error("INVALID_OPERATION: native picture-in-picture scale must be positive");
  }
  validatePictureInPictureStyle(request.crop, request.frame);
}

function validatePictureInPictureStyle(crop?: PictureInPictureCrop, frame?: PictureInPictureFrame): void {
  if (crop) {
    const values = [crop.top, crop.right, crop.bottom, crop.left];
    if (!values.every((value) => Number.isFinite(value) && value >= 0 && value < 1)
      || crop.left + crop.right >= 1
      || crop.top + crop.bottom >= 1) {
      throw new Error("INVALID_OPERATION: native picture-in-picture crop must leave a visible rectangle");
    }
  }
  if (frame && (frame.style !== "solid" || !/^#[0-9a-f]{6}$/i.test(frame.color) || !Number.isFinite(frame.width) || frame.width < 0)) {
    throw new Error("INVALID_OPERATION: native picture-in-picture frame must be a solid six-digit hex color with nonnegative width");
  }
}

function validatePictureInPictureAnchor(anchor: NativeFinalCutOccurrence, live: EditorLiveState): void {
  if (!anchor.identity) {
    throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_ID_UNAVAILABLE: native PIP requires a stable anchor occurrence identity");
  }
  if (anchor.sequenceId && live.sequence?.id !== anchor.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: active sequence changed");
  }
  if (anchor.revision && live.revision.id !== anchor.revision) {
    throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: playhead or timeline revision changed");
  }
  if (!anchor.start || !anchor.duration) {
    throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: anchor occurrence has no exact timeline range");
  }
}

function validatePictureInPicturePreviewBinding(
  preview: { sequenceId?: string; revision: string; anchorOccurrence: NativeFinalCutOccurrence },
  live: EditorLiveState,
): void {
  if (preview.sequenceId && live.sequence?.id !== preview.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active sequence changed");
  }
  if (live.revision.id !== preview.revision) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead or timeline revision changed");
  }
  validatePictureInPictureAnchor(preview.anchorOccurrence, live);
}

function parsePictureInPictureReadback(output: string): NativeFinalCutPictureInPictureReadback {
  const [xText, yText, scalePercentText, frameStyle = "", frameColor = "", frameWidthText = "", topText = "", rightText = "", bottomText = "", leftText = ""] = output.split(String.fromCharCode(31));
  const x = inspectorNumber(xText);
  const y = inspectorNumber(yText);
  const scalePercent = inspectorNumber(scalePercentText);
  if (![x, y, scalePercent].every(Number.isFinite) || scalePercent <= 0) {
    throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_READBACK_UNAVAILABLE: Final Cut did not expose finite transform values");
  }
  const readback: NativeFinalCutPictureInPictureReadback = {
    position: { x, y },
    scale: scalePercent / 100,
  };
  if (frameStyle || frameColor || frameWidthText) {
    const frameWidth = inspectorNumber(frameWidthText);
    if (!frameStyle || !frameColor || !Number.isFinite(frameWidth)) {
      throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_READBACK_UNAVAILABLE: Final Cut returned an incomplete frame");
    }
    const frame = { style: frameStyle as PictureInPictureFrame["style"], color: frameColor, width: frameWidth };
    validatePictureInPictureStyle(undefined, frame);
    readback.frame = frame;
  }
  if (topText || rightText || bottomText || leftText) {
    const crop = {
      top: inspectorFraction(topText),
      right: inspectorFraction(rightText),
      bottom: inspectorFraction(bottomText),
      left: inspectorFraction(leftText),
    };
    if (![crop.top, crop.right, crop.bottom, crop.left].every(Number.isFinite)) {
      throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_READBACK_UNAVAILABLE: Final Cut returned an incomplete crop");
    }
    validatePictureInPictureStyle(crop, undefined);
    readback.crop = crop;
  }
  return readback;
}

function inspectorNumber(value: string | undefined): number {
  const normalized = (value ?? "").trim().replace(/,/g, "").replace(/%$/, "");
  const number = Number(normalized);
  return Number.isFinite(number) ? number : Number.NaN;
}

function inspectorFraction(value: string | undefined): number {
  const normalized = (value ?? "").trim();
  const number = inspectorNumber(normalized);
  return normalized.endsWith("%") ? number / 100 : number;
}

function verifyNativePictureInPicture(
  preview: { media: NativeFinalCutMediaMatch; position: PictureInPicturePosition; scale: number; crop?: PictureInPictureCrop; frame?: PictureInPictureFrame; start: RationalTime; end: RationalTime; duration: RationalTime },
  after: NativeFinalCutContext,
  beforeLive: EditorLiveState,
  afterLive: EditorLiveState,
  observed: NativeFinalCutPictureInPictureReadback,
  occurrence: NativeFinalCutOccurrence,
): NativeFinalCutPictureInPictureResult["verification"] {
  if (afterLive.revision.id === beforeLive.revision.id) {
    return { verified: false, detail: "Final Cut did not expose a new revision after native picture-in-picture placement" };
  }
  if (after.target.kind !== "selected-clip") {
    return { verified: false, detail: "Final Cut did not expose the inserted picture-in-picture clip as the selected timeline item" };
  }
  if (!occurrence.identity || after.target.identity !== occurrence.identity) {
    return { verified: false, detail: "Final Cut did not expose the inserted picture-in-picture occurrence identity" };
  }
  if (!pictureInPictureOccurrenceMatchesRange(occurrence, preview)) {
    return { verified: false, detail: "Final Cut did not read back the requested picture-in-picture timeline range" };
  }
  const observedName = after.target.name ?? "";
  if (observedName && !observedName.toLowerCase().includes(preview.media.name.toLowerCase())) {
    return { verified: false, detail: `Final Cut selected ${observedName}, not ${preview.media.name}` };
  }
  if (Math.abs(observed.position.x - preview.position.x) > 0.001 || Math.abs(observed.position.y - preview.position.y) > 0.001) {
    return { verified: false, detail: `Final Cut read back position ${observed.position.x},${observed.position.y}, expected ${preview.position.x},${preview.position.y}` };
  }
  if (Math.abs(observed.scale - preview.scale) > 0.0001) {
    return { verified: false, detail: `Final Cut read back scale ${observed.scale}, expected ${preview.scale}` };
  }
  if (preview.crop && JSON.stringify(observed.crop) !== JSON.stringify(preview.crop)) {
    return { verified: false, detail: "Final Cut did not read back the requested picture-in-picture crop" };
  }
  const observedFrame = observed.frame
    ? { ...observed.frame, color: observed.frame.color.toLowerCase() }
    : undefined;
  const previewFrame = preview.frame
    ? { ...preview.frame, color: preview.frame.color.toLowerCase() }
    : undefined;
  if (preview.frame && JSON.stringify(observedFrame) !== JSON.stringify(previewFrame)) {
    return { verified: false, detail: "Final Cut did not read back the requested picture-in-picture frame" };
  }
  if (!after.undoAvailable || !after.undoCommand) {
    return { verified: false, detail: "Final Cut did not expose an Undo command for native picture-in-picture placement" };
  }
  return {
    verified: true,
    detail: `Final Cut verified ${preview.media.name} occurrence ${occurrence.identity} at ${preview.start.value}/${preview.start.timescale}-${preview.end.value}/${preview.end.timescale} on the selected anchor's connected lane with transform readback at revision ${afterLive.revision.id}`,
  };
}

function pictureInPictureOccurrenceMatchesRange(
  occurrence: NativeFinalCutOccurrence,
  preview: { start: RationalTime; duration: RationalTime },
): boolean {
  if (!occurrence.start || !occurrence.duration) return false;
  return compareRational(parseRationalString(occurrence.start, "picture-in-picture occurrence start"), preview.start) === 0
    && compareRational(parseRationalString(occurrence.duration, "picture-in-picture occurrence duration"), preview.duration) === 0;
}

function assertNativeTransitionAsset(asset: NativeFinalCutTransitionMatch): void {
  if (!asset.id.trim() || !asset.name.trim() || !asset.identity.trim()) {
    throw new Error("TRANSITION_ASSET_NOT_FOUND: native transition asset identity is incomplete");
  }
  if (asset.kind !== "transition") {
    throw new Error(`TRANSITION_ASSET_INCOMPATIBLE: ${asset.id} is not a Final Cut transition asset`);
  }
}

function validateTransitionEditPoint(
  before: NativeFinalCutOccurrence,
  after: NativeFinalCutOccurrence,
  duration: RationalTime,
  live: EditorLiveState,
): RationalTime {
  if (before.timelineOffset === undefined || after.timelineOffset === undefined) {
    throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: adjacent occurrences do not have selectable timeline positions");
  }
  if (before.sequenceId && after.sequenceId && before.sequenceId !== after.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_INVALID: adjacent occurrences belong to different sequences");
  }
  if (!before.start || !before.duration || !after.start || !after.duration) {
    throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: adjacent occurrences do not expose exact coordinates");
  }
  const beforeEnd = addRational(parseRationalString(before.start, "before occurrence start"), parseRationalString(before.duration, "before occurrence duration"));
  const afterStart = parseRationalString(after.start, "after occurrence start");
  if (compareRational(beforeEnd, afterStart) !== 0) {
    throw new Error("FINAL_CUT_NATIVE_EDIT_POINT_INVALID: occurrences are not adjacent on the same edit point");
  }
  const exactDuration = parseRationalInput(duration, "transition duration");
  if (compareRational(exactDuration, zeroRational()) <= 0
    || compareRational(exactDuration, parseRationalString(before.duration, "before occurrence duration")) > 0
    || compareRational(exactDuration, parseRationalString(after.duration, "after occurrence duration")) > 0) {
    throw new Error("INVALID_OPERATION: transition duration must be positive and fit both adjacent occurrences");
  }
  if (live.sequence?.frameDuration && !isFrameAligned(exactDuration, zeroRational(), live.sequence.frameDuration)) {
    throw new Error("INVALID_OPERATION: transition duration must align to the sequence frame duration");
  }
  return beforeEnd;
}

function assertNativeMaskConfiguration(mask: NativeFinalCutMaskConfiguration): void {
  if (!mask || mask.mode !== "rectangle") {
    throw new Error("CAPABILITY_UNAVAILABLE: native Final Cut masking supports bounded Draw Mask only");
  }
  const { x, y, width, height } = mask.bounds;
  if (![x, y, width, height].every(Number.isFinite)
    || x < 0 || y < 0 || width <= 0 || height <= 0
    || x + width > 1 || y + height > 1) {
    throw new Error("INVALID_OPERATION: native Draw Mask bounds must be normalized");
  }
}

function validateMaskPreviewBinding(
  preview: { sequenceId?: string; revision: string; occurrence: NativeFinalCutOccurrence },
  live: EditorLiveState,
): void {
  if (preview.sequenceId && live.sequence?.id !== preview.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active sequence changed");
  }
  if (live.revision.id !== preview.revision) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead or timeline revision changed");
  }
  if (preview.occurrence.sequenceId && live.sequence?.id !== preview.occurrence.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: target occurrence sequence changed");
  }
}

function assertNativeMaskTarget(context: NativeFinalCutContext, occurrence: NativeFinalCutOccurrence): void {
  if (context.target.kind !== "selected-clip") {
    throw new Error("FINAL_CUT_NATIVE_SELECTION_REQUIRED: select exactly one timeline occurrence");
  }
  if (context.target.name && context.target.name !== occurrence.name) {
    throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: selected timeline occurrence changed");
  }
  if (!occurrence.nativeIdentity || !context.target.identity || context.target.identity !== occurrence.nativeIdentity) {
    throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_HANDLE_STALE: selected timeline occurrence changed");
  }
}

function parseNativeMaskReadback(output: string): NativeFinalCutMaskConfiguration {
  const marker = "FRAMEKIT_NATIVE_MASK_READBACK|";
  const markerIndex = output.lastIndexOf(marker);
  if (markerIndex < 0) {
    throw new Error("FINAL_CUT_NATIVE_MASK_READBACK_UNAVAILABLE: Final Cut did not return Draw Mask properties");
  }
  const [mode, xText, yText, widthText, heightText] = output
    .slice(markerIndex + marker.length)
    .split(/\r?\n/, 1)[0]!
    .trim()
    .split("|");
  const values = [xText, yText, widthText, heightText].map((value) => Number(value));
  if (mode !== "rectangle" || values.some((value) => !Number.isFinite(value))) {
    throw new Error("FINAL_CUT_NATIVE_MASK_READBACK_UNAVAILABLE: Final Cut returned malformed Draw Mask properties");
  }
  const mask: NativeFinalCutMaskConfiguration = {
    mode: "rectangle",
    bounds: { x: values[0]!, y: values[1]!, width: values[2]!, height: values[3]! },
  };
  assertNativeMaskConfiguration(mask);
  return mask;
}

function verifyNativeMask(
  preview: { mask: NativeFinalCutMaskConfiguration; occurrence: NativeFinalCutOccurrence },
  after: NativeFinalCutContext,
  beforeLive: EditorLiveState,
  afterLive: EditorLiveState,
  observedMask: NativeFinalCutMaskConfiguration,
): NativeFinalCutMaskResult["verification"] {
  if (!afterLive.revision.id || afterLive.revision.id === beforeLive.revision.id) {
    return { verified: false, detail: "Final Cut did not expose a new revision after native Draw Mask placement" };
  }
  if (after.target.kind !== "selected-clip") {
    return { verified: false, detail: "Final Cut did not retain the masked occurrence as the selected timeline item" };
  }
  if (!preview.occurrence.nativeIdentity || after.target.identity !== preview.occurrence.nativeIdentity) {
    return { verified: false, detail: "Final Cut did not retain the exact masked timeline occurrence" };
  }
  if (!after.undoAvailable || !after.undoCommand) {
    return { verified: false, detail: "Final Cut did not expose an Undo command for native Draw Mask placement" };
  }
  if (!sameNativeMask(preview.mask, observedMask)) {
    return {
      verified: false,
      detail: `Final Cut read back Draw Mask ${JSON.stringify(observedMask)}, expected ${JSON.stringify(preview.mask)}`,
    };
  }
  return {
    verified: true,
    detail: `Final Cut verified Draw Mask bounds at revision ${afterLive.revision.id}`,
  };
}

function sameNativeMask(left: NativeFinalCutMaskConfiguration, right: NativeFinalCutMaskConfiguration): boolean {
  return left.mode === right.mode
    && left.bounds.x === right.bounds.x
    && left.bounds.y === right.bounds.y
    && left.bounds.width === right.bounds.width
    && left.bounds.height === right.bounds.height;
}

function validateTransitionPreviewBinding(
  preview: { beforeOccurrence: NativeFinalCutOccurrence; afterOccurrence: NativeFinalCutOccurrence; sequenceId?: string; revision: string },
  live: EditorLiveState,
): void {
  if (preview.sequenceId && live.sequence?.id !== preview.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: active sequence changed");
  }
  if (live.revision.id !== preview.revision) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: playhead or timeline revision changed");
  }
  if (preview.beforeOccurrence.sequenceId && live.sequence?.id !== preview.beforeOccurrence.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: before occurrence sequence changed");
  }
  if (preview.afterOccurrence.sequenceId && live.sequence?.id !== preview.afterOccurrence.sequenceId) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: after occurrence sequence changed");
  }
}

function verifyNativeTransition(
  preview: { asset: NativeFinalCutTransitionMatch; editPoint: RationalTime; duration: RationalTime },
  after: NativeFinalCutContext,
  beforeLive: EditorLiveState,
  afterLive: EditorLiveState,
  observedDuration: RationalTime,
): NativeFinalCutTransitionResult["verification"] {
  if (!afterLive.revision.id || afterLive.revision.id === beforeLive.revision.id) {
    return { verified: false, detail: "Final Cut did not expose a new revision after native transition placement" };
  }
  if (after.target.kind !== "selected-clip") {
    return { verified: false, detail: "Final Cut did not expose the inserted transition as the selected timeline item" };
  }
  const observedName = after.target.name ?? "";
  if (after.target.role !== "transition" && !observedName.toLowerCase().includes(preview.asset.name.toLowerCase())) {
    return { verified: false, detail: `Final Cut selected ${observedName || "an unnamed item"}, not ${preview.asset.name}` };
  }
  if (!after.undoAvailable || !after.undoCommand) {
    return { verified: false, detail: "Final Cut did not expose an Undo command for the native transition placement" };
  }
  if (compareRational(observedDuration, preview.duration) !== 0) {
    return {
      verified: false,
      detail: `Final Cut read back ${observedDuration.value}/${observedDuration.timescale}, expected ${preview.duration.value}/${preview.duration.timescale}`,
    };
  }
  return {
    verified: true,
    detail: `Final Cut verified ${preview.asset.name} at ${preview.editPoint.value}/${preview.editPoint.timescale} for requested and observed duration ${observedDuration.value}/${observedDuration.timescale} at revision ${afterLive.revision.id}`,
  };
}

function parseTitleMatches(output: string): NativeFinalCutTitleMatch[] {
  const matches = new Map<string, NativeFinalCutTitleMatch>();
  for (const record of output.split(String.fromCharCode(30)).map((value) => value.trim()).filter(Boolean)) {
    const [name = "", identity = ""] = record.split(String.fromCharCode(31));
    if (!name || !identity) {
      throw new Error("FINAL_CUT_NATIVE_TITLE_ID_UNAVAILABLE: title browser did not expose stable identities");
    }
    const match = {
      id: `final-cut:title:${identity}`,
      kind: "title" as const,
      name,
      vendor: "Final Cut Pro",
      identity,
    };
    matches.set(match.id, match);
  }
  return [...matches.values()].sort((left, right) => `${left.name}:${left.identity}`.localeCompare(`${right.name}:${right.identity}`));
}

function titleIdentityFromId(value: string): string | undefined {
  const prefix = "final-cut:title:";
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

function parseTransitionMatches(output: string): NativeFinalCutTransitionMatch[] {
  return output
    .split(String.fromCharCode(30))
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [name = "", identity = ""] = record.split(String.fromCharCode(31));
      if (!name || !identity) {
        throw new Error("FINAL_CUT_NATIVE_TRANSITION_ID_UNAVAILABLE: transition browser did not expose stable identities");
      }
      return {
        id: `final-cut:transition:${identity}`,
        kind: "transition" as const,
        name,
        vendor: "Final Cut Pro",
        identity,
      };
    });
}

function transitionIdentityFromId(value: string): string | undefined {
  const prefix = "final-cut:transition:";
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

function parseObservedTransitionDuration(output: string, frameDuration?: RationalTime): RationalTime {
  const marker = "FRAMEKIT_NATIVE_TRANSITION_DURATION=";
  const markerIndex = output.lastIndexOf(marker);
  if (markerIndex < 0) {
    throw new Error("FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: Final Cut did not return a readable transition duration");
  }
  const value = output.slice(markerIndex + marker.length).trim();
  try {
    return parseRationalString(value, "observed transition duration");
  } catch {
    const match = value.match(/^(\d+):(\d{2}):(\d{2}):(\d{2})$/);
    if (match && frameDuration) {
      const framesPerSecond = Math.max(1, Math.round(Number(frameDuration.timescale) / Number(frameDuration.value)));
      const totalFrames = (((BigInt(match[1]!) * 60n + BigInt(match[2]!)) * 60n + BigInt(match[3]!)) * BigInt(framesPerSecond)) + BigInt(match[4]!);
      return normalizeRational(totalFrames * BigInt(frameDuration.value), BigInt(frameDuration.timescale));
    }
    const frameCount = value.match(/^(\d+)$/);
    if (frameCount && frameDuration) {
      return normalizeRational(BigInt(frameCount[1]!) * BigInt(frameDuration.value), BigInt(frameDuration.timescale));
    }
    throw new Error(`FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: Final Cut returned an unsupported transition duration ${value || "<empty>"}`);
  }
}

function transitionDurationInput(duration: RationalTime, frameDuration: RationalTime): string {
  const durationNumerator = BigInt(duration.value) * BigInt(frameDuration.timescale);
  const durationDenominator = BigInt(duration.timescale) * BigInt(frameDuration.value);
  if (durationDenominator <= 0n || durationNumerator <= 0n || durationNumerator % durationDenominator !== 0n) {
    throw new Error("FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: transition duration is not representable as whole sequence frames");
  }
  return (durationNumerator / durationDenominator).toString();
}

function parseRationalString(value: string, label: string): RationalTime {
  const match = value.match(/^(-?\d+)\/(\d+)$/);
  if (!match || match[2] === "0") throw new Error(`FINAL_CUT_NATIVE_PROTOCOL: ${label} is not a valid rational time`);
  return normalizeRational(BigInt(match[1]!), BigInt(match[2]!));
}

function parseRationalInput(value: RationalTime, label: string): RationalTime {
  if (!/^-?\d+$/.test(value.value) || !/^\d+$/.test(value.timescale) || value.timescale === "0") {
    throw new Error(`INVALID_OPERATION: ${label} is not a valid rational time`);
  }
  return normalizeRational(BigInt(value.value), BigInt(value.timescale));
}

function rationalText(value: RationalTime): string {
  return `${value.value}/${value.timescale}`;
}

async function runAppleScript(script: string, options: NativeFinalCutExecutorOptions = {}): Promise<string> {
  try {
    const result = await execFile("osascript", ["-e", script], { maxBuffer: 1_000_000, signal: options.signal });
    return result.stdout.trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (detail.includes("not authorized") || detail.includes("-1743") || detail.includes("-25211")) {
      throw new Error(`FINAL_CUT_NATIVE_PERMISSION_REQUIRED: ${detail}`);
    }
    throw new Error(`FINAL_CUT_NATIVE_AUTOMATION_FAILED: ${detail}`);
  }
}

function activateFinalCutWindowAppleScript(): string {
  return `
    set frontmost to true
    delay 0.1`;
}

function requireFrontmostAppleScript(): string {
  return `
    if not frontmost then error number -1719`;
}

function passiveTimelinePreflightScript(): string {
  return `
-- FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT
using terms from application "System Events"
  on splitText(valueText, delimiter)
    set oldDelimiters to AppleScript's text item delimiters
    set AppleScript's text item delimiters to delimiter
    set parts to text items of valueText
    set AppleScript's text item delimiters to oldDelimiters
    return parts
  end splitText

  on selectedTimelineSelection(containerItem, depth, mainOrigin, mainSize)
    if depth > 6 then return {0, ""}
    set selectedCount to 0
    set selectedRecord to ""
    repeat with candidateRef in UI elements of containerItem
      try
        set candidate to contents of candidateRef
        set candidatePosition to position of candidate
        set candidateSize to size of candidate
        set candidateX to item 1 of candidatePosition
        set candidateY to item 2 of candidatePosition
        set candidateWidth to item 1 of candidateSize
        set candidateHeight to item 2 of candidateSize
        set timelineTop to (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.62)
        set timelineLeft to (item 1 of mainOrigin) + ((item 1 of mainSize) * 0.20)
        if (candidateX + candidateWidth) is greater than timelineLeft and (candidateY + candidateHeight) is greater than timelineTop then
          set candidateSelected to false
          try
            set candidateSelected to (selected of candidate) is true
          end try
          if candidateSelected then
            set selectedCount to selectedCount + 1
            if selectedRecord is "" then
              set candidateRole to role of candidate as text
              set candidateName to ""
              try
                set candidateName to description of candidate as text
              end try
              if candidateName is "" then
                try
                  set candidateName to value of candidate as text
                end try
              end if
              if candidateName is "missing value" then set candidateName to ""
              set candidateIdentity to ""
              try
                set candidateIdentity to value of attribute "AXIdentifier" of candidate as text
              end try
              set selectedRecord to candidateName & (ASCII character 31) & candidateRole & (ASCII character 31) & candidateIdentity
            end if
          else
            set nestedSelection to my selectedTimelineSelection(candidate, depth + 1, mainOrigin, mainSize)
            set selectedCount to selectedCount + (item 1 of nestedSelection)
            if selectedRecord is "" then set selectedRecord to item 2 of nestedSelection
          end if
        end if
      on error
        -- Ignore inaccessible descendants and continue the bounded scan.
      end try
    end repeat
    return {selectedCount, selectedRecord}
  end selectedTimelineSelection

  on selectedTimelineOccurrenceIndex(timelineArea)
    set occurrenceIndex to 0
    repeat with candidateRef in UI elements of timelineArea
      try
        set candidate to contents of candidateRef
        if (role of candidate as text) is "AXLayoutItem" then
          set occurrenceIndex to occurrenceIndex + 1
          if (selected of candidate) is true then return occurrenceIndex as text
        end if
      on error
        -- Ignore inaccessible descendants and continue the bounded scan.
      end try
    end repeat
    return ""
  end selectedTimelineOccurrenceIndex
end using terms from

on preflightResult(processFrontmost, frontWindowName, selectedCount, selectedName, selectedRole, undoEnabled, bladeEnabled, focusedName, focusedRole, focusedDescription, focusedWindowName, timelineWindowAvailable, timelineFocused, focusTarget, focusAttempts, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, undoCommand, selectedIdentity)
  return processFrontmost & (ASCII character 31) & frontWindowName & (ASCII character 31) & selectedCount & (ASCII character 31) & selectedName & (ASCII character 31) & selectedRole & (ASCII character 31) & undoEnabled & (ASCII character 31) & bladeEnabled & (ASCII character 31) & focusedName & (ASCII character 31) & focusedRole & (ASCII character 31) & focusedDescription & (ASCII character 31) & timelineWindowAvailable & (ASCII character 31) & timelineFocused & (ASCII character 31) & focusTarget & (ASCII character 31) & focusAttempts & (ASCII character 31) & framekitWindowAvailable & (ASCII character 31) & framekitWindowMinimized & (ASCII character 31) & focusedWindowName & (ASCII character 31) & overlayBlocked & (ASCII character 31) & undoCommand & (ASCII character 31) & selectedIdentity
end preflightResult

on focusTargetFor(roleName, descriptionText, elementName)
  if roleName is "AXTextField" or roleName is "AXSearchField" then return "text-field"
  if roleName is "AXSheet" or roleName is "AXDialog" then return "modal"
  set focusText to descriptionText & " " & elementName
  if focusText contains "Browser" or focusText contains "browser" or focusText contains "search" or focusText contains "Search" then return "browser"
  if roleName is "AXGroup" or roleName is "AXScrollArea" or roleName is "AXLayoutArea" or roleName is "AXCanvas" then return "timeline"
  if descriptionText contains "timeline" or descriptionText contains "Timeline" or elementName contains "timeline" or elementName contains "Timeline" then return "timeline"
  return "unknown"
end focusTargetFor

tell application "System Events"
  tell process "Final Cut Pro"
    set processFrontmost to frontmost as text
    set frontWindowName to ""
    set timelineWindowAvailable to false
    set mainOrigin to {0, 0}
    set mainSize to {0, 0}
    try
      if exists window "Final Cut Pro" then
        set frontWindow to window "Final Cut Pro"
        set frontWindowName to name of frontWindow as text
        set timelineWindowAvailable to true
        set mainOrigin to position of frontWindow
        set mainSize to size of frontWindow
      end if
    end try
    set selectedCount to -1
    set selectedName to ""
    set selectedRole to ""
    set selectedIdentity to ""
    set selectedOccurrenceIndex to ""
    set selectionLookupAvailable to false
    try
      set timelineArea to UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of frontWindow
      set selectionLookupAvailable to true
      set selectionResult to my selectedTimelineSelection(timelineArea, 0, mainOrigin, mainSize)
      set selectedCount to item 1 of selectionResult
      set selectedRecord to item 2 of selectionResult
      set selectedOccurrenceIndex to my selectedTimelineOccurrenceIndex(timelineArea)
      if selectedCount is 1 and selectedRecord is not "" then
        set selectedFields to my splitText(selectedRecord, ASCII character 31)
        set selectedName to item 1 of selectedFields
        set selectedRole to item 2 of selectedFields
        set selectedIdentity to item 3 of selectedFields
      end if
    end try
    if not selectionLookupAvailable then set selectedCount to -1
    set undoEnabled to false
    set undoCommand to ""
    try
      repeat with candidate in menu items of menu "Edit" of menu bar 1
        try
          set candidateName to name of candidate as text
          if candidateName starts with "Undo" and (enabled of candidate) is true then
            set undoEnabled to true
            set undoCommand to candidateName
            exit repeat
          end if
        end try
      end repeat
    end try
    set bladeEnabled to false
    try
      set bladeEnabled to enabled of menu item "Blade" of menu "Trim" of menu bar 1
    end try
    set framekitWindowAvailable to false
    set framekitWindowMinimized to false
    set overlayBlocked to false
    try
      repeat with candidateWindow in windows
        try
          set candidateWindowName to name of candidateWindow as text
          if candidateWindowName contains "Framekit" then
            set framekitWindowAvailable to true
            set framekitWindow to contents of candidateWindow
            try
              set framekitWindowMinimized to (value of attribute "AXMinimized" of framekitWindow) as boolean
            end try
            if not framekitWindowMinimized then set overlayBlocked to true
            exit repeat
          end if
        end try
      end repeat
    end try
    set focusedWindowName to ""
    set focusedName to ""
    set focusedRole to ""
    set focusedDescription to ""
    try
      set focusedWindow to value of attribute "AXFocusedWindow"
      set focusedWindowName to name of focusedWindow as text
    end try
    try
      set focusedElement to value of attribute "AXFocusedUIElement"
      set focusedName to name of focusedElement as text
      set focusedRole to role of focusedElement as text
      set focusedDescription to description of focusedElement as text
    end try
    set focusTarget to my focusTargetFor(focusedRole, focusedDescription, focusedName)
    set timelineFocused to processFrontmost is "true" and focusTarget is "timeline"
    return (my preflightResult(processFrontmost, frontWindowName, selectedCount, selectedName, selectedRole, undoEnabled, bladeEnabled, focusedName, focusedRole, focusedDescription, focusedWindowName, timelineWindowAvailable, timelineFocused, focusTarget, 0, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, undoCommand, selectedIdentity)) & (ASCII character 31) & selectedOccurrenceIndex
  end tell
end tell`;
}

function timelinePreflightScript(): string {
  return `
on findInspectorField(fieldLabel)
  tell application "System Events"
    tell process "Final Cut Pro"
      repeat with candidate in text fields of front window
        try
          set candidateDescription to description of candidate as text
          set candidateName to name of candidate as text
          if candidateDescription contains fieldLabel or candidateName contains fieldLabel then return candidate
        end try
      end repeat
    end tell
  end tell
  return missing value
end findInspectorField

tell application "System Events"
  tell process "Final Cut Pro"
    set frontmost to true
  end tell
end tell
delay 0.1
on preflightResult(processFrontmost, frontWindowName, selectedCount, selectedName, selectedRole, focusedName, focusedRole, focusedDescription, focusedWindowName, timelineWindowAvailable, timelineFocused, focusTarget, focusAttempts, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, selectedIdentity)
  set undoEnabled to false
  set undoCommand to ""
  try
    tell application "System Events"
      tell process "Final Cut Pro"
        repeat with candidate in menu items of menu "Edit" of menu bar 1
          try
            set candidateName to name of candidate as text
            if candidateName starts with "Undo" and (enabled of candidate) is true then
              set undoEnabled to true
              set undoCommand to candidateName
              exit repeat
            end if
          end try
        end repeat
      end tell
    end tell
  end try
  return processFrontmost & (ASCII character 31) & frontWindowName & (ASCII character 31) & selectedCount & (ASCII character 31) & selectedName & (ASCII character 31) & selectedRole & (ASCII character 31) & undoEnabled & (ASCII character 31) & "false" & (ASCII character 31) & focusedName & (ASCII character 31) & focusedRole & (ASCII character 31) & focusedDescription & (ASCII character 31) & timelineWindowAvailable & (ASCII character 31) & timelineFocused & (ASCII character 31) & focusTarget & (ASCII character 31) & focusAttempts & (ASCII character 31) & framekitWindowAvailable & (ASCII character 31) & framekitWindowMinimized & (ASCII character 31) & focusedWindowName & (ASCII character 31) & overlayBlocked & (ASCII character 31) & undoCommand & (ASCII character 31) & selectedIdentity
end preflightResult

on focusSnapshot()
  tell application "System Events"
    tell process "Final Cut Pro"
      set processState to frontmost as text
      set windowName to ""
      set elementName to ""
      set elementRole to ""
      set elementDescription to ""
      try
        set focusedWindow to value of attribute "AXFocusedWindow"
        set windowName to name of focusedWindow as text
      end try
      try
        set focusedElement to value of attribute "AXFocusedUIElement"
        set elementName to name of focusedElement as text
        set elementRole to role of focusedElement as text
        set elementDescription to description of focusedElement as text
      end try
      return {processState, windowName, elementName, elementRole, elementDescription}
    end tell
  end tell
end focusSnapshot

on attemptTimelineFocus(candidatePoint)
  tell application "System Events"
    tell process "Final Cut Pro"
      set clickedName to ""
      set clickedRole to ""
      set clickedDescription to ""
      try
        set clickedElement to click at candidatePoint
        set clickedName to name of clickedElement as text
        set clickedRole to role of clickedElement as text
        set clickedDescription to description of clickedElement as text
        try
          perform action "AXPress" of clickedElement
        end try
      end try
    end tell
  end tell
  delay 0.1
  return (my focusSnapshot()) & {clickedName, clickedRole, clickedDescription}
end attemptTimelineFocus

on timelineFocus(roleName, descriptionText, elementName)
  if roleName is "AXTextField" or roleName is "AXSearchField" then return false
  if roleName is "AXSheet" or roleName is "AXDialog" then return false
  if descriptionText contains "Browser" or descriptionText contains "browser" or descriptionText contains "search" or descriptionText contains "Search" or elementName contains "Browser" or elementName contains "browser" or elementName contains "search" or elementName contains "Search" then return false
  if roleName is "AXGroup" or roleName is "AXScrollArea" or roleName is "AXLayoutArea" or roleName is "AXCanvas" then return true
  if roleName is "AXImage" and (descriptionText contains "Filmstrip" or descriptionText contains "filmstrip" or descriptionText contains "Video") then return true
  if descriptionText contains "timeline" or descriptionText contains "Timeline" or elementName contains "timeline" or elementName contains "Timeline" then return true
  return false
end timelineFocus

tell application "System Events"
  tell process "Final Cut Pro"
    try
      set frontmost to true
      delay 0.1
    end try
    set processFrontmost to frontmost as text
    set timelineWindowAvailable to false
    set frontWindowName to ""
    set focusAttempts to 0
    set framekitWindowAvailable to false
    set framekitWindowMinimized to false
    set overlayBlocked to false
    set focusedWindowName to ""
    try
      set frontWindow to window "Final Cut Pro"
      set timelineWindowAvailable to true
      set frontWindowName to name of frontWindow as text
    on error
      return my preflightResult(processFrontmost, frontWindowName, 0, "", "", "", "", "", "", timelineWindowAvailable, false, "none", focusAttempts, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, "")
    end try

    try
      repeat with candidateWindow in windows
        try
          set candidateWindowName to name of candidateWindow as text
          if candidateWindowName contains "Framekit" then
            set framekitWindowAvailable to true
            set framekitWindow to contents of candidateWindow
            try
              set framekitWindowMinimized to (value of attribute "AXMinimized" of framekitWindow) as boolean
            end try
            if not framekitWindowMinimized then
              try
                perform action "AXMinimize" of framekitWindow
              on error
                try
                  set value of attribute "AXMinimized" of framekitWindow to true
                end try
              end try
              delay 0.1
              try
                set framekitWindowMinimized to (value of attribute "AXMinimized" of framekitWindow) as boolean
              end try
            end if
            if not framekitWindowMinimized then set overlayBlocked to true
            exit repeat
          end if
        end try
      end repeat
    end try

    if overlayBlocked then
      set snapshot to my focusSnapshot()
      set processFrontmost to item 1 of snapshot
      set focusedWindowName to item 2 of snapshot
      set focusedName to item 3 of snapshot
      set focusedRole to item 4 of snapshot
      set focusedDescription to item 5 of snapshot
      return my preflightResult(processFrontmost, frontWindowName, 0, "", "", focusedName, focusedRole, focusedDescription, focusedWindowName, timelineWindowAvailable, false, "unknown", focusAttempts, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, "")
    end if
    try
      set frontmost to true
      delay 0.1
    end try
    set snapshot to my focusSnapshot()
    set processFrontmost to item 1 of snapshot
    set focusedWindowName to item 2 of snapshot
    if processFrontmost is not "true" then
      return my preflightResult(processFrontmost, frontWindowName, 0, "", "", item 3 of snapshot, item 4 of snapshot, item 5 of snapshot, focusedWindowName, timelineWindowAvailable, false, "unknown", focusAttempts, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, "")
    end if
    try
      perform action "AXRaise" of frontWindow
    end try
    set frontmost to true
    delay 0.1
    set snapshot to my focusSnapshot()
    set processFrontmost to item 1 of snapshot
    set focusedWindowName to item 2 of snapshot
    if processFrontmost is not "true" then
      return my preflightResult(processFrontmost, frontWindowName, 0, "", "", item 3 of snapshot, item 4 of snapshot, item 5 of snapshot, focusedWindowName, timelineWindowAvailable, false, "unknown", focusAttempts, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, "")
    end if

    set windowPosition to position of frontWindow
    set windowSize to size of frontWindow
    set originX to item 1 of windowPosition
    set originY to item 2 of windowPosition
    set windowWidth to item 1 of windowSize
    set windowHeight to item 2 of windowSize
    set semanticPoints to {}
    -- Full AX-tree traversal can block Final Cut for tens of seconds while
    -- the Browser or Framekit extension window is hosted. Keep semanticPoints
    -- available for diagnostics, but use bounded timeline fallback points.

    set fallbackPoints to {{originX + (windowWidth * 0.50), originY + (windowHeight * 0.82)}, {originX + (windowWidth * 0.75), originY + (windowHeight * 0.82)}, {originX + (windowWidth * 0.25), originY + (windowHeight * 0.82)}, {originX + (windowWidth * 0.50), originY + (windowHeight * 0.90)}}
    set timelineFocused to false
    set focusTarget to "unknown"
    repeat with candidatePoint in semanticPoints
      set focusAttempts to focusAttempts + 1
      set snapshot to my attemptTimelineFocus(contents of candidatePoint)
      set processFrontmost to item 1 of snapshot
      set focusedWindowName to item 2 of snapshot
      set focusedName to item 3 of snapshot
      set focusedRole to item 4 of snapshot
      set focusedDescription to item 5 of snapshot
      set clickedName to item 6 of snapshot
      set clickedRole to item 7 of snapshot
      set clickedDescription to item 8 of snapshot
      if focusedWindowName contains "Framekit" then
        set overlayBlocked to true
        exit repeat
      else if (my timelineFocus(focusedRole, focusedDescription, focusedName) or my timelineFocus(clickedRole, clickedDescription, clickedName)) and processFrontmost is "true" then
        set timelineFocused to true
        set focusTarget to "timeline"
        exit repeat
      else if focusedRole is "AXTextField" or focusedRole is "AXSearchField" then
        set focusTarget to "text-field"
      else if focusedDescription contains "Browser" or focusedDescription contains "browser" or focusedDescription contains "search" or focusedDescription contains "Search" or focusedName contains "Browser" or focusedName contains "browser" or focusedName contains "search" or focusedName contains "Search" then
        set focusTarget to "browser"
      end if
    end repeat
    if not timelineFocused then
      repeat with fallbackPoint in fallbackPoints
        set focusAttempts to focusAttempts + 1
        set snapshot to my attemptTimelineFocus(contents of fallbackPoint)
        set processFrontmost to item 1 of snapshot
        set focusedWindowName to item 2 of snapshot
        set focusedName to item 3 of snapshot
        set focusedRole to item 4 of snapshot
        set focusedDescription to item 5 of snapshot
        set clickedName to item 6 of snapshot
        set clickedRole to item 7 of snapshot
        set clickedDescription to item 8 of snapshot
        if focusedWindowName contains "Framekit" then
          set overlayBlocked to true
          exit repeat
        else if (my timelineFocus(focusedRole, focusedDescription, focusedName) or my timelineFocus(clickedRole, clickedDescription, clickedName)) and processFrontmost is "true" then
          set timelineFocused to true
          set focusTarget to "timeline"
          exit repeat
        else if focusedRole is "AXTextField" or focusedRole is "AXSearchField" then
          set focusTarget to "text-field"
        else if focusedRole is "AXSheet" or focusedRole is "AXDialog" then
          set focusTarget to "modal"
        else if focusedDescription contains "Browser" or focusedDescription contains "browser" or focusedDescription contains "search" or focusedDescription contains "Search" or focusedName contains "Browser" or focusedName contains "browser" or focusedName contains "search" or focusedName contains "Search" then
          set focusTarget to "browser"
        else
          set focusTarget to "unknown"
        end if
      end repeat
    end if

    set snapshot to my focusSnapshot()
    set processFrontmost to item 1 of snapshot
    set focusedWindowName to item 2 of snapshot
    set focusedName to item 3 of snapshot
    set focusedRole to item 4 of snapshot
    set focusedDescription to item 5 of snapshot
    if focusedWindowName contains "Framekit" then set overlayBlocked to true
    set selectedName to ""
    set selectedRole to ""
    set selectedIdentity to ""
    set selectedCount to 0
    -- Do not walk the full AX tree here. Final Cut can block that traversal
    -- while the Browser or Framekit extension window is hosted; selected
    -- Browser media is discovered through its dedicated bounded path.
    return my preflightResult(processFrontmost, frontWindowName, selectedCount, selectedName, selectedRole, focusedName, focusedRole, focusedDescription, focusedWindowName, timelineWindowAvailable, timelineFocused, focusTarget, focusAttempts, framekitWindowAvailable, framekitWindowMinimized, overlayBlocked, selectedIdentity)
  end tell
end tell`;
}

function inspectScript(): string {
  return `
  using terms from application "System Events"
    on splitText(valueText, delimiter)
      set oldDelimiters to AppleScript's text item delimiters
      set AppleScript's text item delimiters to delimiter
      set parts to text items of valueText
      set AppleScript's text item delimiters to oldDelimiters
      return parts
    end splitText

    on selectedTimelineSelection(containerItem, depth, mainOrigin, mainSize)
      if depth > 12 then return {0, ""}
      set selectedCount to 0
      set selectedRecord to ""
      repeat with candidateRef in UI elements of containerItem
        try
          set candidate to contents of candidateRef
          set candidatePosition to position of candidate
          set candidateSize to size of candidate
          set candidateX to item 1 of candidatePosition
          set candidateY to item 2 of candidatePosition
          set candidateWidth to item 1 of candidateSize
          set candidateHeight to item 2 of candidateSize
          set timelineTop to (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.62)
          set timelineLeft to (item 1 of mainOrigin) + ((item 1 of mainSize) * 0.20)
          set inTimelineRegion to (candidateX + candidateWidth) is greater than timelineLeft and (candidateY + candidateHeight) is greater than timelineTop
          if inTimelineRegion then
            set candidateSelected to false
            try
              set candidateSelected to (selected of candidate) is true
            end try
            if candidateSelected then
              set selectedCount to selectedCount + 1
              if selectedRecord is "" then
                set candidateRole to role of candidate as text
                set candidateName to ""
                try
                  set candidateName to description of candidate as text
                end try
                if candidateName is "" then
                  try
                    set candidateName to value of candidate as text
                  end try
                end if
                if candidateName is "missing value" then set candidateName to ""
                set candidateIdentity to ""
                try
                  set candidateIdentity to value of attribute "AXIdentifier" of candidate as text
                end try
                set selectedRecord to candidateName & (ASCII character 31) & candidateRole & (ASCII character 31) & candidateIdentity
              end if
            else
              set nestedSelection to my selectedTimelineSelection(candidate, depth + 1, mainOrigin, mainSize)
              set selectedCount to selectedCount + (item 1 of nestedSelection)
              if selectedRecord is "" then set selectedRecord to item 2 of nestedSelection
            end if
          end if
        on error
          -- Ignore inaccessible descendants and continue the bounded scan.
        end try
      end repeat
      return {selectedCount, selectedRecord}
    end selectedTimelineSelection

    on selectedTimelineOccurrenceIndex(timelineArea)
      set occurrenceIndex to 0
      repeat with candidateRef in UI elements of timelineArea
        try
          set candidate to contents of candidateRef
          if (role of candidate as text) is "AXLayoutItem" then
            set occurrenceIndex to occurrenceIndex + 1
            if (selected of candidate) is true then return occurrenceIndex as text
          end if
        on error
          -- Ignore inaccessible descendants and continue the bounded scan.
        end try
      end repeat
      return ""
    end selectedTimelineOccurrenceIndex

    on findInspectorName(containerItem, depth)
      if depth > 10 then return ""
      try
        if (role of containerItem as text) is "AXScrollArea" then
          if (description of containerItem as text) is "metadata inspector" then
            repeat with childRef in UI elements of containerItem
              set child to contents of childRef
              try
                if (role of child as text) is "AXTextField" and (description of child as text) is "name" then
                  return value of child as text
                end if
              on error
                -- Ignore inaccessible inspector fields.
              end try
            end repeat
            return ""
          end if
        end if
      on error
        -- Ignore inaccessible inspector containers.
      end try
      try
        repeat with candidateRef in UI elements of containerItem
          set candidate to contents of candidateRef
          set candidateRole to ""
          set candidateDescription to ""
          try
            set candidateRole to role of candidate as text
            set candidateDescription to description of candidate as text
          on error
            -- Ignore inaccessible nodes and continue the bounded search.
          end try
          if candidateRole is "AXScrollArea" and candidateDescription is "metadata inspector" then
            set foundName to my findInspectorName(candidate, depth + 1)
            if foundName is not "" then return foundName
          else if candidateRole is "AXGroup" or candidateRole is "AXSplitGroup" or candidateRole is "AXWindow" then
            set foundName to my findInspectorName(candidate, depth + 1)
            if foundName is not "" then return foundName
          end if
        end repeat
      on error
        -- Ignore inaccessible containers and continue the bounded search.
      end try
      return ""
    end findInspectorName
  end using terms from

  tell application "System Events"
  tell process "Final Cut Pro"
    ${activateFinalCutWindowAppleScript()}
    set frontWindow to window "Final Cut Pro"
    set frontWindowName to name of frontWindow
    set mainOrigin to position of frontWindow
    set mainSize to size of frontWindow
    set selectedName to ""
    set selectedRole to ""
    set selectedIdentity to ""
    set selectedOccurrenceIndex to ""
    set selectedCount to 0
    set selectedRecord to ""
    set selectionLookupAvailable to false
    -- Final Cut exposes the Project Timeline as a stable bounded AX node.
    -- Start there instead of traversing Browser and Effects Library trees.
    try
    set timelineArea to UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of frontWindow
      set selectionLookupAvailable to true
      set selectionResult to my selectedTimelineSelection(timelineArea, 0, mainOrigin, mainSize)
      set selectedCount to item 1 of selectionResult
      set selectedRecord to item 2 of selectionResult
      set selectedOccurrenceIndex to my selectedTimelineOccurrenceIndex(timelineArea)
    end try
    if selectedCount is 1 and selectedRecord is not "" then
      set selectedFields to my splitText(selectedRecord, ASCII character 31)
      set selectedName to item 1 of selectedFields
      set selectedRole to item 2 of selectedFields
      set selectedIdentity to item 3 of selectedFields
    end if
    set inspectorName to my findInspectorName(frontWindow, 0)
    if inspectorName is not "" and selectedCount is 1 then set selectedName to inspectorName
    if not selectionLookupAvailable then set selectedCount to -1
    set undoEnabled to false
    set undoCommand to ""
    try
      repeat with candidate in menu items of menu "Edit" of menu bar 1
        try
          set candidateName to name of candidate as text
          if candidateName starts with "Undo" and (enabled of candidate) is true then
            set undoEnabled to true
            set undoCommand to candidateName
            exit repeat
          end if
        end try
      end repeat
    end try
    set bladeEnabled to false
    try
      set bladeEnabled to enabled of menu item "Blade" of menu "Trim" of menu bar 1
    end try
    set inspectorName to ""
    set inspectorRole to ""
    set focusedName to ""
    set focusedRole to ""
    set focusedDescription to ""
    try
      set focusedElement to value of attribute "AXFocusedUIElement"
      set focusedName to value of focusedElement as text
      set focusedRole to role of focusedElement as text
      set focusedDescription to description of focusedElement as text
    end try
    set frontState to frontmost as text
    return (frontState & (ASCII character 31) & frontWindowName & (ASCII character 31) & selectedCount & (ASCII character 31) & selectedName & (ASCII character 31) & selectedRole & (ASCII character 31) & undoEnabled & (ASCII character 31) & bladeEnabled & (ASCII character 31) & focusedName & (ASCII character 31) & focusedRole & (ASCII character 31) & focusedDescription & (ASCII character 31) & "true" & (ASCII character 31) & "true" & (ASCII character 31) & "timeline" & (ASCII character 31) & "0" & (ASCII character 31) & "false" & (ASCII character 31) & "true" & (ASCII character 31) & frontWindowName & (ASCII character 31) & "false" & (ASCII character 31) & undoCommand & (ASCII character 31) & selectedIdentity) & (ASCII character 31) & selectedOccurrenceIndex
  end tell
end tell`;
}

function searchMediaScript(query: string): string {
  return `
  ${browserSearchControlFinderScript()}
  ${browserMediaTraversalScript()}
  tell application "System Events"
  tell process "Final Cut Pro"
    ${activateFinalCutWindowAppleScript()}
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set origin to position of mainWindow
    ${browserSearchFieldScript()}
    set searchQuery to ${appleScriptString(query)}
    -- Assigning AXValue alone updates the visible text without always
    -- dispatching Final Cut's Browser filter. Commit the value through the
    -- focused field so the result collection observes the requested query.
    set value of searchField to searchQuery
    if (focused of searchField) is not true then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser filter lost focus"
    key code 36
    delay 0.5
    if (value of searchField as text) is not searchQuery then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser query was not applied"
    set resultsRoot to my findBrowserMediaRoot(browserRoot, 0)
    if resultsRoot is missing value then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: unsupported Browser results layout"
    set browserRoot to resultsRoot
    set browserRootContext to true
    set output to my collectBrowserMedia(browserRoot, 0, searchQuery, origin, browserRootContext, "root")
    if (value of searchField as text) is not searchQuery then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser query changed during traversal"
    if output is "" then return "__FRAMEKIT_BROWSER_SCAN_EMPTY__"
    return output
  end tell
end tell`;
}

function selectedBrowserMediaScript(): string {
  return `
  ${browserSearchControlFinderScript()}
  ${browserMediaTraversalScript()}
  tell application "System Events"
  tell process "Final Cut Pro"
    ${activateFinalCutWindowAppleScript()}
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set origin to position of mainWindow
    set output to ""
    set selectedCandidateCount to 0
    set selectedIdentityCount to 0
    set missingSourceIdentity to false
    set seenSourceIdentities to {}
    try
      set browserSearchResult to my findBrowserSearchControl(mainWindow, 0, false, missing value)
      if browserSearchResult is missing value then error "unsupported Browser selection layout"
      set browserRoot to my findBrowserMediaRoot(item 2 of browserSearchResult, 0)
      if browserRoot is missing value then error "unsupported Browser results layout"
      set output to my collectSelectedBrowserMedia(browserRoot, 0, origin, true, "root")
      if output is not "" then
        repeat with recordItem in my splitText(output, ASCII character 30)
          if recordItem is not "" then
            set selectedCandidateCount to selectedCandidateCount + 1
            set recordParts to my splitText(recordItem, ASCII character 31)
            set candidateSourceIdentity to item 4 of recordParts
            if candidateSourceIdentity is "" then
              set missingSourceIdentity to true
            else if seenSourceIdentities does not contain candidateSourceIdentity then
              set end of seenSourceIdentities to candidateSourceIdentity
              set selectedIdentityCount to selectedIdentityCount + 1
            end if
          end if
        end repeat
      end if
    on error
      error "FINAL_CUT_NATIVE_MEDIA_SELECTION_UNAVAILABLE: selected Browser media was not accessible"
    end try
    if selectedIdentityCount is 0 then
      if selectedCandidateCount is 0 then error "FINAL_CUT_NATIVE_MEDIA_SELECTION_UNAVAILABLE: no selected Browser media was exposed by Accessibility"
      if missingSourceIdentity then error "FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: selected Browser media has no AXIdentifier"
    end if
    if selectedIdentityCount > 1 then error "FINAL_CUT_NATIVE_AMBIGUOUS_TARGET: multiple selected Browser media items were exposed"
    return output
  end tell
end tell`;
}

function browserFocusScript(): string {
  return `
  ${browserSearchControlFinderScript()}
  tell application "System Events"
  tell process "Final Cut Pro"
    ${activateFinalCutWindowAppleScript()}
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    ${browserSearchFieldScript()}
    return "browser-focused"
  end tell
end tell`;
}

function browserSearchFieldScript(): string {
  return `
    set searchFieldFound to false
    set searchField to missing value
    set searchButton to missing value
    set searchButtonIsToggle to false
    set browserRootContext to false
    try
      set searchControlResult to my findBrowserSearchToggle(mainWindow, 0, false, missing value)
      if searchControlResult is missing value then
        if my revealBrowser(mainWindow, 0) then delay 0.5
        set searchControlResult to my findBrowserSearchToggle(mainWindow, 0, false, missing value)
      end if
    end try
    try
      if searchControlResult is missing value then set searchControlResult to my findBrowserSearchControl(mainWindow, 0, false, missing value)
      if searchControlResult is not missing value then
        set searchControl to item 1 of searchControlResult
        set browserRoot to item 2 of searchControlResult
        set searchRole to role of searchControl as text
        if searchRole is "AXSearchField" or searchRole is "AXTextField" then
          set searchField to searchControl
          set searchFieldFound to true
        else if searchRole is "AXButton" then
          set searchButton to searchControl
          set searchButtonIsToggle to my browserSearchToggle(searchControl)
          set browserRootContext to searchButtonIsToggle
        end if
      end if
    end try
    if not searchFieldFound and searchButton is not missing value then
      try
        if searchButtonIsToggle then
          try
            set focusedCandidate to value of attribute "AXFocusedUIElement"
            set focusedRole to role of focusedCandidate as text
            set focusedDescription to description of focusedCandidate as text
            if (focusedRole is "AXSearchField" or focusedRole is "AXTextField") and (focusedDescription contains "search" or focusedDescription contains "Search") then
              set searchField to focusedCandidate
              set searchFieldFound to true
            end if
          end try
        end if
        if not searchFieldFound then
          perform action "AXPress" of searchButton
          delay 0.2
          try
            set focusedCandidate to value of attribute "AXFocusedUIElement"
            set focusedRole to role of focusedCandidate as text
            if focusedRole is "AXSearchField" or focusedRole is "AXTextField" then
              set searchField to focusedCandidate
              set searchFieldFound to true
            end if
          end try
        end if
        if not searchFieldFound then
          set searchControlResult to my findBrowserSearchControl(mainWindow, 0, false, missing value)
          if searchControlResult is not missing value then
            set searchControl to item 1 of searchControlResult
            set browserRoot to item 2 of searchControlResult
            set searchRole to role of searchControl as text
            if searchRole is "AXSearchField" or searchRole is "AXTextField" then
              set searchField to searchControl
              set searchFieldFound to true
            end if
          end if
        end if
      end try
    end if
    if not searchFieldFound then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser search control was not exposed by Accessibility"
    set searchRole to role of searchField as text
    if searchRole is not "AXTextField" and searchRole is not "AXSearchField" then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser search field was not hit"
    try
      perform action "AXPress" of searchField
    end try
    try
      set value of attribute "AXFocused" of searchField to true
    end try
    delay 0.2`;
}

function browserSearchControlFinderScript(): string {
  return `
  using terms from application "System Events"
    on browserSearchContainer(candidate)
      try
        set candidateRole to role of candidate as text
        if candidateRole is not "AXGroup" and candidateRole is not "AXScrollArea" and candidateRole is not "AXSplitGroup" and candidateRole is not "AXLayoutArea" and candidateRole is not "AXToolbar" and candidateRole is not "AXList" and candidateRole is not "AXOutline" and candidateRole is not "AXCollection" and candidateRole is not "AXRadioGroup" then return false
        set candidateText to ""
        try
          set candidateText to description of candidate as text
        end try
        if candidateText is "" then
          try
            set candidateText to name of candidate as text
          end try
        end if
        if candidateText is "" then
          try
            set candidateText to value of candidate as text
          end try
        end if
        return candidateText contains "Browser" or candidateText contains "browser" or candidateText contains "Events" or candidateText contains "events" or candidateText contains "Event" or candidateText contains "event"
      on error
        return false
      end try
    end browserSearchContainer

    on browserSearchHasMediaMarker(containerItem, depth)
      if depth > 8 then return false
      set candidateRole to ""
      set candidateText to ""
      try
        set candidateRole to role of containerItem as text
        set candidateText to description of containerItem as text
      end try
      if candidateText is "" then
        try
          set candidateText to name of containerItem as text
        end try
      end if
      if candidateText is "" then
        try
          set candidateText to value of containerItem as text
        end try
      end if
      if candidateRole is "AXGroup" or candidateRole is "AXScrollArea" or candidateRole is "AXSplitGroup" or candidateRole is "AXLayoutArea" or candidateRole is "AXToolbar" or candidateRole is "AXList" or candidateRole is "AXOutline" or candidateRole is "AXCollection" or candidateRole is "AXRadioGroup" then
        if candidateText contains "Browser" or candidateText contains "browser" or candidateText contains "Events" or candidateText contains "events" or candidateText contains "Event" or candidateText contains "event" or candidateText contains "Organizer" or candidateText contains "organizer" or candidateText contains "film" or candidateText contains "Film" then return true
        try
          repeat with candidateRef in UI elements of containerItem
            if my browserSearchHasMediaMarker(contents of candidateRef, depth + 1) then return true
          end repeat
        end try
      end if
      return false
    end browserSearchHasMediaMarker

    on browserSearchToggle(candidate)
      try
        set candidateRole to role of candidate as text
        if candidateRole is not "AXButton" then return false
        set candidateText to ""
        try
          set candidateText to description of candidate as text
        end try
        if candidateText is "" then
          try
            set candidateText to name of candidate as text
          end try
        end if
        if candidateText is "" then
          try
            set candidateText to value of candidate as text
          end try
        end if
        return candidateText contains "toggle search bar" or candidateText contains "Toggle Search Bar"
      on error
        return false
      end try
    end browserSearchToggle

    on browserSearchRootForToggle(browserContainer)
      set mediaRoot to my findBrowserMediaRoot(browserContainer, 0)
      if mediaRoot is not missing value then return mediaRoot
      return browserContainer
    end browserSearchRootForToggle

    on findBrowserMediaRoot(containerItem, depth)
      if depth > 8 then
        if (count of UI elements of containerItem) > 0 then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: incomplete Browser layout"
        return missing value
      end if
      set candidateRole to ""
      set candidateText to ""
      try
        set candidateRole to role of containerItem as text
        set candidateText to description of containerItem as text
      end try
      if candidateText is "" then
        try
          set candidateText to name of containerItem as text
        end try
      end if
      if candidateText is "" then
        try
          set candidateText to value of containerItem as text
        end try
      end if
      if candidateRole is "AXScrollArea" or candidateRole is "AXOutline" then
        if candidateText is "Organizer" or candidateText is "Organizer filmlist scroll view" or candidateText is "Browser media list" then return containerItem
      end if
      set matchedRoot to missing value
      repeat with candidateRef in UI elements of containerItem
        set candidate to contents of candidateRef
        set nestedRoot to my findBrowserMediaRoot(candidate, depth + 1)
        if nestedRoot is not missing value then
          if matchedRoot is not missing value then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: multiple Browser results roots"
          set matchedRoot to nestedRoot
        end if
      end repeat
      return matchedRoot
    end findBrowserMediaRoot

    on findBrowserSearchToggle(containerItem, depth, inheritedBrowserContext, inheritedBrowserRoot)
      if depth > 12 then return missing value
      set browserContext to inheritedBrowserContext
      set browserRoot to inheritedBrowserRoot
      if my browserSearchContainer(containerItem) then
        set browserContext to true
        set browserRoot to containerItem
      end if
      set candidateItems to UI elements of containerItem
      set candidateCount to count of candidateItems
      repeat with candidateIndex from 1 to candidateCount
        try
          set candidate to contents of item candidateIndex of candidateItems
          set candidateRole to role of candidate as text
          set candidateBrowserContext to browserContext
          set candidateBrowserRoot to browserRoot
          if my browserSearchContainer(candidate) then
            set candidateBrowserContext to true
            set candidateBrowserRoot to candidate
          end if
          set candidateIsToggle to my browserSearchToggle(candidate)
          if candidateBrowserContext and candidateIsToggle then return {candidate, my browserSearchRootForToggle(candidateBrowserRoot)}
          if candidateIsToggle and my browserSearchHasMediaMarker(containerItem, 0) then return {candidate, my browserSearchRootForToggle(containerItem)}
          if candidateRole is "AXGroup" or candidateRole is "AXSplitGroup" or candidateRole is "AXLayoutArea" or candidateRole is "AXToolbar" or candidateRole is "AXScrollArea" or candidateRole is "AXList" or candidateRole is "AXOutline" or candidateRole is "AXCollection" or candidateRole is "AXRadioGroup" then
            set nestedCandidate to my findBrowserSearchToggle(candidate, depth + 1, candidateBrowserContext, candidateBrowserRoot)
            if nestedCandidate is not missing value then return nestedCandidate
          end if
        on error
        end try
      end repeat
      return missing value
    end findBrowserSearchToggle

    on findBrowserSearchControl(containerItem, depth, inheritedBrowserContext, inheritedBrowserRoot)
      if depth > 12 then return missing value
      set browserContext to inheritedBrowserContext
      set browserRoot to inheritedBrowserRoot
      if my browserSearchContainer(containerItem) then
        set browserContext to true
        set browserRoot to containerItem
      end if
      set candidateItems to UI elements of containerItem
      repeat with candidateIndex in my orderedChildIndices(containerItem)
        try
          set candidate to item (contents of candidateIndex) of candidateItems
          set candidateBrowserContext to browserContext
          set candidateBrowserRoot to browserRoot
          if my browserSearchContainer(candidate) then
            set candidateBrowserContext to true
            set candidateBrowserRoot to candidate
          end if
          set candidateIsToggle to my browserSearchToggle(candidate)
          if candidateBrowserContext and candidateIsToggle then return {candidate, my browserSearchRootForToggle(candidateBrowserRoot)}
          if candidateIsToggle and my browserSearchHasMediaMarker(containerItem, 0) then return {candidate, my browserSearchRootForToggle(containerItem)}
          set candidateRole to role of candidate as text
          if candidateBrowserContext and candidateRole is "AXSearchField" then
            return {candidate, candidateBrowserRoot}
          end if
          if candidateBrowserContext and candidateRole is "AXTextField" then
            set candidateName to ""
            set candidateDescription to ""
            try
              set candidateName to name of candidate as text
            end try
            try
              set candidateDescription to description of candidate as text
            end try
            if candidateName contains "search" or candidateName contains "Search" or candidateDescription contains "search" or candidateDescription contains "Search" then
              return {candidate, candidateBrowserRoot}
            end if
          end if
          if candidateBrowserContext and candidateRole is "AXButton" then
            set candidateDescription to description of candidate as text
            if candidateDescription contains "search" or candidateDescription contains "Search" then
              return {candidate, candidateBrowserRoot}
            end if
          end if
        end try
        try
          set nestedCandidate to my findBrowserSearchControl(candidate, depth + 1, candidateBrowserContext, candidateBrowserRoot)
          if nestedCandidate is not missing value then
            return nestedCandidate
          end if
        end try
      end repeat
      return missing value
    end findBrowserSearchControl

    on revealBrowser(containerItem, depth)
      if depth > 8 then return false
      set candidateItems to UI elements of containerItem
      repeat with candidateIndex in my orderedChildIndices(containerItem)
        try
          set candidate to item (contents of candidateIndex) of candidateItems
          set candidateRole to role of candidate as text
          set candidateName to ""
          set candidateDescription to ""
          try
            set candidateName to name of candidate as text
          end try
          try
            set candidateDescription to description of candidate as text
          end try
          if candidateRole is "AXCheckBox" and (candidateName contains "Browser" or candidateDescription contains "Browser" or candidateDescription contains "browser") then
            set browserVisible to false
            try
              set browserVisible to (value of candidate as boolean)
            end try
            if not browserVisible then perform action "AXPress" of candidate
            return true
          end if
        end try
        try
          if my revealBrowser(candidate, depth + 1) then return true
        end try
      end repeat
      return false
    end revealBrowser

    on orderedChildIndices(containerItem)
      set childCount to count of UI elements of containerItem
      set orderedIndices to {}
      repeat with candidateIndex from 1 to childCount
        set end of orderedIndices to contents of candidateIndex
      end repeat
      return orderedIndices
    end orderedChildIndices

  end using terms from`;
}

function browserMediaTraversalScript(): string {
  return `
  using terms from application "System Events"
    on splitText(valueText, delimiter)
      set oldDelimiters to AppleScript's text item delimiters
      set AppleScript's text item delimiters to delimiter
      set parts to text items of valueText
      set AppleScript's text item delimiters to oldDelimiters
      return parts
    end splitText

    on mediaContainer(containerItem, inheritedContext)
      if inheritedContext then return true
      set containerText to ""
      try
        set containerText to description of containerItem as text
      end try
      if containerText is "" then
        try
          set containerText to name of containerItem as text
        end try
      end if
      if containerText is "" then
        try
          set containerText to value of containerItem as text
        end try
      end if
      if containerText contains "Browser" or containerText contains "browser" or containerText contains "Events" or containerText contains "events" or containerText contains "Event" or containerText contains "event" then return true
      return inheritedContext
    end mediaContainer

    on accessibilityMediaIdentity(candidate, candidateName, candidateRole, mediaContext, browserPath)
      if not mediaContext or candidateName is "" then return ""
      if candidateRole is not "AXGroup" and candidateRole is not "AXBrowserMedia" and candidateRole is not "AXRow" and candidateRole is not "AXCell" and candidateRole is not "AXTextField" then
        return ""
      end if
      return "fcp-ax://browser/" & browserPath & "|" & candidateRole & "|" & candidateName
    end accessibilityMediaIdentity

    on browserItemRole(candidateRole)
      if candidateRole is in {"AXBrowserMedia", "AXRow", "AXCell", "AXButton", "AXGroup", "AXStaticText", "AXImage", "AXTextField"} then return true
      if candidateRole is in {"AXScrollArea", "AXScrollBar", "AXSplitter", "AXSplitGroup", "AXOutline", "AXList", "AXTable", "AXColumn", "AXCollection", "AXLayoutArea", "AXToolbar"} then return false
      error "unsupported Browser descendant"
    end browserItemRole

    on browserMediaRole(candidateRole, mediaContext, candidateSelected, candidateSourceIdentity)
      if candidateRole is "AXBrowserMedia" or candidateRole is "AXRow" or candidateRole is "AXCell" then return true
      if candidateRole is "AXTextField" then return mediaContext
      if candidateRole is "AXButton" then return mediaContext and candidateSourceIdentity is not ""
      if candidateRole is "AXGroup" or candidateRole is "AXStaticText" or candidateRole is "AXImage" then return mediaContext or (candidateSelected and candidateSourceIdentity is not "")
      return false
    end browserMediaRole

    on browserRegion(candidatePosition, origin, mediaContext)
      if mediaContext then return true
      set candidateX to item 1 of candidatePosition
      set candidateY to item 2 of candidatePosition
      set originX to item 1 of origin
      set originY to item 2 of origin
      return candidateX >= originX and candidateX < (originX + 900) and candidateY >= (originY + 60) and candidateY < (originY + 650)
    end browserRegion

    on collectBrowserMedia(containerItem, depth, searchQuery, origin, inheritedContext, browserPath)
      set maxDepth to 12
      if inheritedContext then set maxDepth to 6
      if depth > maxDepth then
        try
          tell application "System Events" to set remainingItems to UI elements of containerItem
          if (count of remainingItems) > 0 then return "__FRAMEKIT_BROWSER_SCAN_INCOMPLETE__" & (ASCII character 30)
          return ""
        on error
          return "__FRAMEKIT_BROWSER_SCAN_INCOMPLETE__" & (ASCII character 30)
        end try
      end if
      set output to ""
      set mediaContext to my mediaContainer(containerItem, inheritedContext)
      tell application "System Events"
        try
          set candidateItems to UI elements of containerItem
          repeat with candidateIndex from 1 to (count of candidateItems)
            try
              set candidate to contents of item candidateIndex of candidateItems
              set candidatePath to browserPath & "/" & (candidateIndex as text)
              set candidateRole to role of candidate as text
              set candidateMediaContext to my mediaContainer(candidate, mediaContext)
              set candidateName to ""
              set candidateMayBeMedia to my browserItemRole(candidateRole)
              set candidateSourceIdentity to ""
              set candidateSelected to false
              set isBrowserMedia to false
              if candidateMayBeMedia then
                try
                  set candidateName to value of candidate as text
                end try
                if candidateName is "missing value" then set candidateName to ""
                if candidateName is "" then
                  try
                    set candidateName to name of candidate as text
                  end try
                end if
                if candidateName is "missing value" then set candidateName to ""
                if candidateName is "" then
                  try
                    set candidateName to description of candidate as text
                  end try
                end if
                if candidateName is "missing value" then set candidateName to ""
                if candidateName is "" then error "unreadable Browser item"
                if candidateName contains searchQuery then
                  try
                    set candidateSourceIdentity to value of attribute "AXIdentifier" of candidate as text
                  end try
                  if not candidateMediaContext then
                    try
                      set candidateSelected to (selected of candidate) is true
                    end try
                  end if
                  set isBrowserMedia to my browserMediaRole(candidateRole, candidateMediaContext, candidateSelected, candidateSourceIdentity)
                  if not isBrowserMedia then error "unverified Browser item"
                  set inBrowserRegion to candidateMediaContext
                  if not inBrowserRegion then
                    set candidatePosition to position of candidate
                    set inBrowserRegion to my browserRegion(candidatePosition, origin, candidateMediaContext)
                  end if
                  if candidateSourceIdentity is "" and isBrowserMedia then set candidateSourceIdentity to my accessibilityMediaIdentity(candidate, candidateName, candidateRole, candidateMediaContext, candidatePath)
                  if isBrowserMedia and inBrowserRegion then
                    if candidateName contains (ASCII character 30) or candidateName contains (ASCII character 31) or candidateSourceIdentity contains (ASCII character 30) or candidateSourceIdentity contains (ASCII character 31) then error "invalid Browser record"
                    set output to output & candidateName & (ASCII character 31) & candidateRole & (ASCII character 31) & candidateSourceIdentity & (ASCII character 31) & candidateSourceIdentity & (ASCII character 31) & candidatePath & (ASCII character 30)
                  end if
                end if
              end if
              set output to output & my collectBrowserMedia(candidate, depth + 1, searchQuery, origin, candidateMediaContext, candidatePath)
            on error
              -- Preserve incomplete-scan evidence rather than reporting an empty result.
              set output to output & "__FRAMEKIT_BROWSER_SCAN_INCOMPLETE__" & (ASCII character 30)
            end try
          end repeat
        on error
          error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser media results were not accessible"
        end try
      end tell
      return output
    end collectBrowserMedia

    on collectSelectedBrowserMedia(containerItem, depth, origin, inheritedContext, browserPath)
      if depth > 12 then
        tell application "System Events" to set remainingItems to UI elements of containerItem
        if (count of remainingItems) > 0 then error "incomplete Browser selection"
        return ""
      end if
      set output to ""
      set mediaContext to my mediaContainer(containerItem, inheritedContext)
      tell application "System Events"
        try
          set candidateItems to UI elements of containerItem
          repeat with candidateIndex from 1 to (count of candidateItems)
            try
              set candidate to contents of item candidateIndex of candidateItems
              set candidatePath to browserPath & "/" & (candidateIndex as text)
              set candidateRole to role of candidate as text
              set candidateSelected to false
              if my browserItemRole(candidateRole) then
                set candidateSelected to selected of candidate
                if candidateSelected is not true and candidateSelected is not false then error "unreadable Browser selection"
              end if
              set candidateName to ""
              try
                set candidateName to value of candidate as text
              end try
              if candidateName is "missing value" then set candidateName to ""
              if candidateName is "" then
                try
                  set candidateName to name of candidate as text
                end try
              end if
              if candidateName is "missing value" then set candidateName to ""
              if candidateName is "" then
                try
                  set candidateName to description of candidate as text
                end try
              end if
              if candidateName is "missing value" then set candidateName to ""
              set candidatePosition to position of candidate
              set candidateSourceIdentity to ""
              try
                set candidateSourceIdentity to value of attribute "AXIdentifier" of candidate as text
              end try
              set candidateMediaContext to my mediaContainer(candidate, mediaContext)
              set isBrowserMedia to my browserMediaRole(candidateRole, candidateMediaContext, candidateSelected, candidateSourceIdentity)
              set inBrowserRegion to my browserRegion(candidatePosition, origin, candidateMediaContext)
              if candidateSourceIdentity is "" and isBrowserMedia then set candidateSourceIdentity to my accessibilityMediaIdentity(candidate, candidateName, candidateRole, candidateMediaContext, candidatePath)
              if candidateSelected and not isBrowserMedia then error "unverified Browser selection"
              if candidateSelected and isBrowserMedia and inBrowserRegion then
                if candidateName is "" then error "unreadable selected Browser item"
                if candidateName contains (ASCII character 30) or candidateName contains (ASCII character 31) or candidateSourceIdentity contains (ASCII character 30) or candidateSourceIdentity contains (ASCII character 31) then error "invalid Browser record"
                set output to output & candidateName & (ASCII character 31) & candidateRole & (ASCII character 31) & candidateSourceIdentity & (ASCII character 31) & candidateSourceIdentity & (ASCII character 31) & candidatePath & (ASCII character 30)
              end if
              set output to output & my collectSelectedBrowserMedia(candidate, depth + 1, origin, candidateMediaContext, candidatePath)
            on error
              error "incomplete Browser selection"
            end try
          end repeat
        on error
          error "FINAL_CUT_NATIVE_MEDIA_SELECTION_UNAVAILABLE: selected Browser media was not accessible"
        end try
      end tell
      return output
    end collectSelectedBrowserMedia

    on pressBrowserMedia(containerItem, depth, origin, inheritedContext, targetSourceIdentity, targetIdentity, browserPath)
      if depth > 12 then return false
      set mediaContext to my mediaContainer(containerItem, inheritedContext)
      tell application "System Events"
        try
          set candidateItems to UI elements of containerItem
          repeat with candidateIndex from 1 to (count of candidateItems)
            try
              set candidate to contents of item candidateIndex of candidateItems
              set candidatePath to browserPath & "/" & (candidateIndex as text)
              set candidateRole to role of candidate as text
              set candidateName to ""
              try
                set candidateName to value of candidate as text
              end try
              if candidateName is "missing value" then set candidateName to ""
              if candidateName is "" then
                try
                  set candidateName to name of candidate as text
                end try
              end if
              if candidateName is "missing value" then set candidateName to ""
              if candidateName is "" then
                try
                  set candidateName to description of candidate as text
                end try
              end if
              if candidateName is "missing value" then set candidateName to ""
              set candidatePosition to position of candidate
              set candidateSourceIdentity to ""
              try
                set candidateSourceIdentity to value of attribute "AXIdentifier" of candidate as text
              end try
              set candidateMediaContext to my mediaContainer(candidate, mediaContext)
              set candidateSelected to false
              try
                set candidateSelected to (selected of candidate) is true
              end try
              if candidateSourceIdentity is "" and my browserMediaRole(candidateRole, candidateMediaContext, candidateSelected, candidateSourceIdentity) then set candidateSourceIdentity to my accessibilityMediaIdentity(candidate, candidateName, candidateRole, candidateMediaContext, candidatePath)
              if my browserMediaRole(candidateRole, candidateMediaContext, candidateSelected, candidateSourceIdentity) and my browserRegion(candidatePosition, origin, candidateMediaContext) then
                set candidateIdentity to (candidatePosition as text) & "|" & ((size of candidate) as text)
                if (targetSourceIdentity is not "" and candidateSourceIdentity is targetSourceIdentity) or (targetSourceIdentity is "" and candidateIdentity is targetIdentity) then
                  if candidateRole is "AXGroup" and targetSourceIdentity starts with "fcp-ax://browser/" then
                    set thumbnailClicked to false
                    try
                      set candidateChildren to UI elements of candidate
                      repeat with thumbnailIndex from 1 to (count of candidateChildren)
                        set thumbnailCandidate to contents of item thumbnailIndex of candidateChildren
                        if (role of thumbnailCandidate as text) is "AXImage" then
                          set thumbnailPosition to position of thumbnailCandidate
                          set thumbnailSize to size of thumbnailCandidate
                          click at {(item 1 of thumbnailPosition) + ((item 1 of thumbnailSize) / 2), (item 2 of thumbnailPosition) + ((item 2 of thumbnailSize) / 2)}
                          set thumbnailClicked to true
                          exit repeat
                        end if
                      end repeat
                    end try
                    if not thumbnailClicked then perform action "AXPress" of candidate
                  else
                    perform action "AXPress" of candidate
                  end if
                  return true
                end if
              end if
              if my pressBrowserMedia(candidate, depth + 1, origin, candidateMediaContext, targetSourceIdentity, targetIdentity, candidatePath) then return true
            on error
              -- Ignore inaccessible descendants and continue looking for the target.
            end try
          end repeat
        end try
      end tell
      return false
    end pressBrowserMedia
  end using terms from`;
}

function browserMediaDiagnosticScript(query: string): string {
  return `
  using terms from application "System Events"
    on collectBrowserMediaDiagnostics(containerItem, depth, searchQuery, ancestors)
      if depth > 12 then return ""
      set output to ""
      set nextAncestors to ancestors
      try
        set containerDescription to description of containerItem as text
        if containerDescription is not "" then set nextAncestors to ancestors & containerDescription & " > "
      end try
      tell application "System Events"
        try
          repeat with candidate in UI elements of containerItem
            try
              set candidateValue to ""
              try
                set candidateValue to value of candidate as text
              end try
              set candidateName to candidateValue
              if candidateName is "" then
                try
                  set candidateName to name of candidate as text
                end try
              end if
              if candidateName contains searchQuery and (length of output) < 8000 then
                set candidateRole to role of candidate as text
                set candidateDescription to ""
                try
                  set candidateDescription to description of candidate as text
                end try
                set candidateSelected to "false"
                try
                  set candidateSelected to (selected of candidate) as text
                end try
                set candidateSourceIdentity to ""
                try
                  set candidateSourceIdentity to value of attribute "AXIdentifier" of candidate as text
                end try
                set candidateBounds to ""
                try
                  set candidateBounds to ((position of candidate) as text) & "|" & ((size of candidate) as text)
                end try
                set output to output & candidateRole & (ASCII character 31) & candidateValue & (ASCII character 31) & candidateDescription & (ASCII character 31) & candidateSelected & (ASCII character 31) & candidateSourceIdentity & (ASCII character 31) & candidateBounds & (ASCII character 31) & nextAncestors & candidateDescription & (ASCII character 30)
              end if
              set output to output & my collectBrowserMediaDiagnostics(candidate, depth + 1, searchQuery, nextAncestors)
            on error
              -- Ignore inaccessible descendants and continue collecting diagnostics.
            end try
          end repeat
        end try
      end tell
      return output
    end collectBrowserMediaDiagnostics
  end using terms from
  tell application "System Events"
  tell process "Final Cut Pro"
    ${activateFinalCutWindowAppleScript()}
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set output to my collectBrowserMediaDiagnostics(mainWindow, 0, ${appleScriptString(query)}, "")
    return output
  end tell
  end tell`;
}

function importMediaScript(sourceDirectory: string, fileName: string): string {
  return `
  tell application "System Events"
  tell process "Final Cut Pro"
    -- FRAMEKIT_IMPORT_MEDIA
    set frontmost to true
    if not (exists window "Media Import") then keystroke "i" using {command down}
    set mediaImportWindow to missing value
    repeat 40 times
      if exists window "Media Import" then
        set mediaImportWindow to window "Media Import"
        exit repeat
      end if
      delay 0.1
    end repeat
    if mediaImportWindow is missing value then error "FINAL_CUT_NATIVE_MEDIA_IMPORT_UI_UNAVAILABLE: Media Import window did not open"
    keystroke "g" using {command down, shift down}
    set goSheet to missing value
    repeat 30 times
      if exists sheet 1 of mediaImportWindow then
        set goSheet to sheet 1 of mediaImportWindow
        exit repeat
      end if
      delay 0.1
    end repeat
    if goSheet is missing value then error "FINAL_CUT_NATIVE_MEDIA_IMPORT_UI_UNAVAILABLE: Go to folder sheet did not open"
    set value of text field 1 of goSheet to ${appleScriptString(sourceDirectory)}
    click button "Go" of goSheet
    repeat 30 times
      if not (exists sheet 1 of mediaImportWindow) then exit repeat
      delay 0.1
    end repeat
    if exists sheet 1 of mediaImportWindow then error "FINAL_CUT_NATIVE_MEDIA_IMPORT_UI_UNAVAILABLE: Go to folder sheet did not close"
    set importWindowPosition to position of mediaImportWindow
    set importWindowSize to size of mediaImportWindow
    click at {(item 1 of importWindowPosition) + 400, (item 2 of importWindowPosition) + (item 2 of importWindowSize) - 140}
    keystroke ${appleScriptString(fileName)}
    delay 0.2
    set importButton to missing value
    repeat 40 times
      try
        if exists button "Import All" of mediaImportWindow then set importButton to button "Import All" of mediaImportWindow
        if importButton is missing value and exists button "Import Selected" of mediaImportWindow then set importButton to button "Import Selected" of mediaImportWindow
        if importButton is not missing value and enabled of importButton then exit repeat
      end try
      delay 0.1
    end repeat
    if importButton is missing value or (enabled of importButton) is false then error "FINAL_CUT_NATIVE_MEDIA_IMPORT_UI_UNAVAILABLE: no enabled import button"
    click importButton
    repeat 20 times
      if exists window "Processing Files" then exit repeat
      if not (exists window "Media Import") then exit repeat
      delay 0.1
    end repeat
    repeat 100 times
      if not (exists window "Processing Files") then exit repeat
      delay 0.1
    end repeat
    if exists window "Processing Files" then error "FINAL_CUT_NATIVE_MEDIA_IMPORT_UI_UNAVAILABLE: Final Cut is still processing the import"
    if exists window "Media Import" then
      repeat with candidate in buttons of mediaImportWindow
        try
          if (description of candidate as text) is "close button" then
            click candidate
            exit repeat
          end if
        end try
      end repeat
      repeat 20 times
        if not (exists window "Media Import") then exit repeat
        delay 0.1
      end repeat
      if exists window "Media Import" then error "FINAL_CUT_NATIVE_MEDIA_IMPORT_UI_UNAVAILABLE: Media Import window did not close"
    end if
    return "import-requested"
  end tell
  end tell`;
}

function selectMediaScript(match: NativeFinalCutMediaMatch): string {
  return `
  ${browserSearchControlFinderScript()}
  ${browserMediaTraversalScript()}
  tell application "System Events"
  tell process "Final Cut Pro"
    ${activateFinalCutWindowAppleScript()}
    if not frontmost then error number -1719
    set mainWindow to window "Final Cut Pro"
    ${browserSearchFieldScript()}
    set value of searchField to ${appleScriptString(match.name)}
    delay 0.5
    set origin to position of mainWindow
    set targetSourceIdentity to ${appleScriptString(match.sourceIdentity ?? "")}
    set targetIdentity to ${appleScriptString(match.identity ?? "")}
    if targetSourceIdentity is "" and targetIdentity is "" then error "FINAL_CUT_NATIVE_MEDIA_SELECTION_UNAVAILABLE: Browser result has no stable identity"
    if my pressBrowserMedia(browserRoot, 0, origin, false, targetSourceIdentity, targetIdentity, "root") then return "selected"
    error "FINAL_CUT_NATIVE_MEDIA_SELECTION_UNAVAILABLE: Browser result could not be selected"
  end tell
end tell`;
}

function locateOccurrenceScript(match: NativeFinalCutMediaMatch, scanAll: boolean, zoomToFit = true): string {
  return `
  using terms from application "System Events"
    on collectTimelineClipMatches(containerItem, depth, targetName, sourceIdentity, mainOrigin, mainSize)
      if depth > 12 then error "timeline traversal depth exceeded"
      set output to ""
      set candidateItems to UI elements of containerItem
      repeat with candidateRef in candidateItems
        try
          set candidate to contents of candidateRef
          set candidateRole to role of candidate as text
          set candidateDescription to ""
          try
            set candidateDescription to description of candidate as text
          end try
          if candidateRole is "AXLayoutItem" and candidateDescription is "" then error "timeline item description unavailable"
          if candidateRole is "AXLayoutItem" and candidateDescription contains ("Video-Clip:" & targetName) then
            set candidatePosition to position of candidate
            set candidateStart to ""
            set candidateDuration to ""
            try
              set candidateDuration to value of candidate as text
            end try
            repeat with childRef in UI elements of candidate
              try
                set child to contents of childRef
                set childRole to role of child as text
                set childDescription to description of child as text
                if childRole is "AXHandle" and childDescription is "Leading Edge" then set candidateStart to value of child as text
              end try
            end repeat
            if candidateStart is "" or candidateDuration is "" then error "timeline clip has no complete range"
            set candidateOffset to ((item 1 of candidatePosition) + 10) - (item 1 of mainOrigin)
            set candidateIdentity to ""
            try
              set candidateIdentity to value of attribute "AXIdentifier" of candidate as text
            end try
            if candidateIdentity is "" then error "FINAL_CUT_NATIVE_OCCURRENCE_ID_UNAVAILABLE: timeline clip has no AXIdentifier"
            set output to output & targetName & (ASCII character 31) & candidateRole & (ASCII character 31) & "" & (ASCII character 31) & (candidateOffset as text) & (ASCII character 31) & candidateStart & (ASCII character 31) & candidateDuration & (ASCII character 31) & candidateIdentity & (ASCII character 30)
          else
            set shouldDescend to false
            try
              set candidatePosition to position of candidate
              set candidateSize to size of candidate
              set candidateX to item 1 of candidatePosition
              set candidateY to item 2 of candidatePosition
              set candidateWidth to item 1 of candidateSize
              set candidateHeight to item 2 of candidateSize
              set timelineLeft to (item 1 of mainOrigin) + ((item 1 of mainSize) * 0.25)
              set timelineTop to (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.55)
              set shouldDescend to (candidateX + candidateWidth) is greater than timelineLeft and (candidateY + candidateHeight) is greater than timelineTop
            on error
              error "timeline node geometry unavailable"
            end try
            if shouldDescend then set output to output & my collectTimelineClipMatches(candidate, depth + 1, targetName, sourceIdentity, mainOrigin, mainSize)
          end if
        on error
          error "FINAL_CUT_NATIVE_OCCURRENCE_SCAN_INCOMPLETE: a timeline node could not be inspected"
        end try
      end repeat
      return output
    end collectTimelineClipMatches
  end using terms from

  tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set sourceIdentity to ${appleScriptString(match.sourceIdentity ?? "")}
    if sourceIdentity is "" then error "FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: timeline lookup requires a shared source-media identifier"
    set mainWindow to window "Final Cut Pro"
    set origin to position of mainWindow
    set windowSize to size of mainWindow
    set targetName to ${appleScriptString(match.name)}
    ${zoomToFit ? `-- Make every occurrence visible before scanning.
    try
      click menu bar item "View" of menu bar 1
      click menu item "Zoom to Fit" of menu 1 of menu bar item "View" of menu bar 1
      delay 0.5
    end try` : "-- Canonical discovery does not change the timeline view."}
    return my collectTimelineClipMatches(mainWindow, 0, targetName, sourceIdentity, origin, windowSize)
  end tell
end tell`;
}

function timelineSelectionCoordinatesScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set origin to position of mainWindow
    set windowSize to size of mainWindow
    return ((item 1 of origin) as text) & "|" & ((item 2 of origin) as text) & "|" & ((item 1 of windowSize) as text) & "|" & ((item 2 of windowSize) as text)
  end tell
end tell`;
}

function canonicalTimelineSelectionScript(name: string, occurrenceIndex: number): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set timelineArea to UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of mainWindow
    set targetName to ${appleScriptString(name)}
    set currentIndex to 0
    repeat with candidateRef in UI elements of timelineArea
      try
        set candidate to contents of candidateRef
        if (role of candidate as text) is "AXLayoutItem" then
          set currentIndex to currentIndex + 1
          set candidateDescription to description of candidate as text
          if currentIndex is ${occurrenceIndex} and candidateDescription contains ("Video-Clip:" & targetName) then
            set candidatePosition to position of candidate
            set candidateSize to size of candidate
            return ((item 1 of candidatePosition) + ((item 1 of candidateSize) / 2)) as text & "|" & ((item 2 of candidatePosition) + ((item 2 of candidateSize) / 2)) as text
          end if
        end if
      on error
        -- Ignore inaccessible timeline nodes and continue the bounded scan.
      end try
    end repeat
    error "FINAL_CUT_NATIVE_OCCURRENCE_NOT_FOUND: canonical timeline occurrence was not exposed"
  end tell
end tell`;
}

function timelineInsertionCoordinatesScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set origin to position of mainWindow
    set windowSize to size of mainWindow
    return ((item 1 of origin) as text) & "|" & ((item 2 of origin) as text) & "|" & ((item 1 of windowSize) as text) & "|" & ((item 2 of windowSize) as text)
  end tell
end tell`;
}

function nativeMouseFocusSource(x: number, y: number): string {
  return `
import CoreGraphics
import Foundation

let point = CGPoint(x: ${x}, y: ${y})
func postMouse(_ type: CGEventType) {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
}
postMouse(.leftMouseDown)
usleep(80_000)
postMouse(.leftMouseUp)
usleep(100_000)
`;
}

function nativeMouseSelectionSource(x: number, y: number): string {
  return `
import CoreGraphics
import Foundation

let point = CGPoint(x: ${x}, y: ${y})
func postMouse(_ type: CGEventType) {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
}
func pressKey(_ key: CGKeyCode) {
  CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true)?.post(tap: .cghidEventTap)
  usleep(30_000)
  CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false)?.post(tap: .cghidEventTap)
}
postMouse(.leftMouseDown)
usleep(80_000)
postMouse(.leftMouseUp)
usleep(100_000)
pressKey(115)
for _ in 0..<30 { pressKey(124) }
`;
}

function nativeRenameSource(name: string): string {
  const units = Array.from({ length: name.length }, (_, index) => name.charCodeAt(index)).join(", ");
  return `
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

let finalCutPid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.FinalCut").first!.processIdentifier
let application = AXUIElementCreateApplication(finalCutPid)

func attribute(_ element: AXUIElement, _ key: String) -> Any? {
  var value: CFTypeRef?
  let result = AXUIElementCopyAttributeValue(element, key as CFString, &value)
  return result == .success ? value : nil
}

func text(_ element: AXUIElement, _ key: String) -> String {
  String(describing: attribute(element, key) ?? "")
}

func isSelected(_ element: AXUIElement) -> Bool {
  let value = text(element, "AXSelected")
  return value == "1" || value == "true"
}

func findSelectedTimelineItem(_ element: AXUIElement) -> AXUIElement? {
  if text(element, "AXRole") == "AXLayoutItem" && isSelected(element) { return element }
  if let children = attribute(element, "AXChildren") as? [AXUIElement] {
    for child in children {
      if let result = findSelectedTimelineItem(child) { return result }
    }
  }
  return nil
}

func findRenameMenuItem(_ element: AXUIElement) -> AXUIElement? {
  if text(element, "AXRole") == "AXMenuItem" && text(element, "AXTitle") == "Rename Clip" { return element }
  if let children = attribute(element, "AXChildren") as? [AXUIElement] {
    for child in children {
      if let result = findRenameMenuItem(child) { return result }
    }
  }
  return nil
}

guard let selectedItem = findSelectedTimelineItem(application) else {
  fatalError("FINAL_CUT_NATIVE_SELECTION_REQUIRED: selected timeline item was not exposed")
}
_ = AXUIElementPerformAction(selectedItem, kAXShowMenuAction as CFString)
var renameMenuItem: AXUIElement?
for _ in 0..<20 {
  if let item = findRenameMenuItem(application) {
    renameMenuItem = item
    break
  }
  usleep(50_000)
}
guard let renameMenuItem else {
  fatalError("FINAL_CUT_NATIVE_RENAME_MENU_UNAVAILABLE: Final Cut did not expose Rename Clip")
}
guard AXUIElementPerformAction(renameMenuItem, kAXPressAction as CFString) == .success else {
  fatalError("FINAL_CUT_NATIVE_RENAME_MENU_FAILED: Final Cut did not activate Rename Clip")
}
usleep(250_000)

let units: [UniChar] = [${units}]
if !units.isEmpty {
  let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)!
  units.withUnsafeBufferPointer { buffer in
    keyDown.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
  }
  keyDown.post(tap: .cghidEventTap)
  usleep(100_000)
  let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)!
  units.withUnsafeBufferPointer { buffer in
    keyUp.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
  }
  keyUp.post(tap: .cghidEventTap)
}
usleep(150_000)
let returnDown = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: true)!
returnDown.post(tap: .cghidEventTap)
usleep(50_000)
let returnUp = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: false)!
returnUp.post(tap: .cghidEventTap)
usleep(300_000)
`;
}

function bladeScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    try
      click menu item "Blade" of menu "Trim" of menu bar 1
    on error
      keystroke "b"
    end try
  end tell
end tell`;
}

function mediaInsertionScript(operation: NativeFinalCutMediaInsertionOperation): string {
  const shortcut = operation === "append" ? "e" : "w";
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set timelinePosition to position of mainWindow
    set timelineSize to size of mainWindow
    -- Selecting the Browser item leaves focus in the Browser search field.
    -- Final Cut interprets E/W there as Browser input, so explicitly return
    -- focus to the timeline before issuing the native insertion shortcut.
    click at {(item 1 of timelinePosition) + ((item 1 of timelineSize) * 0.50), (item 2 of timelinePosition) + ((item 2 of timelineSize) * 0.82)}
    delay 0.1
    keystroke "${shortcut}"
    -- When the first media item establishes an empty project's settings,
    -- Final Cut presents a modal properties sheet. Accept only that sheet;
    -- never send an unconditional Return to the timeline.
    repeat 30 times
      try
        if exists sheet 1 of mainWindow and exists button "OK" of sheet 1 of mainWindow then
          click button "OK" of sheet 1 of mainWindow
          exit repeat
        end if
      end try
      delay 0.1
    end repeat
    delay 0.5
  end tell
end tell`;
}

function transitionSearchScript(query: string, identityQuery = false): string {
  const searchQuery = identityQuery ? "" : query;
  return `
  ${transitionBrowserTraversalScript()}
  tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to first window whose name is "Final Cut Pro"
    ${transitionBrowserOpenScript()}
    ${transitionBrowserFocusScript()}
    set value of transitionSearchField to ${appleScriptString(searchQuery)}
    if ${searchQuery === "" ? "false" : "true"} then
      try
        if (value of transitionSearchField as text) is not ${appleScriptString(searchQuery)} then
          click at {(item 1 of mainOrigin) + ((item 1 of mainSize) * 0.72), (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.96)}
          delay 0.15
          set transitionSearchField to value of attribute "AXFocusedUIElement"
          set value of transitionSearchField to ${appleScriptString(searchQuery)}
        end if
      end try
    end if
    delay 0.6
    set seenIdentities to {}
    return my collectTransitionMatches(UI elements of mainWindow, 0, ${appleScriptString(identityQuery ? query : searchQuery)}, ${identityQuery ? "true" : "false"}, seenIdentities, mainOrigin, mainSize)
  end tell
  end tell`;
}

function transitionAssetSelectionScript(assetName: string, assetIdentity: string): string {
  return `
  ${transitionBrowserTraversalScript()}
  tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to first window whose name is "Final Cut Pro"
    ${transitionBrowserFocusScript()}
    set value of transitionSearchField to ${appleScriptString(assetName)}
    try
      if (value of transitionSearchField as text) is not ${appleScriptString(assetName)} then
        click at {(item 1 of mainOrigin) + ((item 1 of mainSize) * 0.72), (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.96)}
        delay 0.15
        set transitionSearchField to value of attribute "AXFocusedUIElement"
        set value of transitionSearchField to ${appleScriptString(assetName)}
      end if
    end try
    delay 0.6
    set exactCount to my countTransitionItems(UI elements of mainWindow, 0, ${appleScriptString(assetIdentity)}, mainOrigin, mainSize)
    if exactCount is greater than 1 then error "FINAL_CUT_NATIVE_TRANSITION_ASSET_AMBIGUOUS: multiple exact transition matches were visible"
    if exactCount is 0 then error "FINAL_CUT_NATIVE_TRANSITION_ASSET_NOT_FOUND: installed transition was not visible"
    if not my pressTransitionItem(UI elements of mainWindow, 0, ${appleScriptString(assetIdentity)}, mainOrigin, mainSize) then error "FINAL_CUT_NATIVE_TRANSITION_ASSET_NOT_FOUND: installed transition was not selectable"
  end tell
  end tell`;
}

function transitionBrowserTraversalScript(): string {
  return `
  using terms from application "System Events"
    on transitionBrowserVisible(nodes, depth, mainOrigin, mainSize)
      if depth > 12 then return false
      repeat with candidateIndex from 1 to count of nodes
        try
          set candidate to contents of item candidateIndex of nodes
          set candidateRole to role of candidate as text
          if candidateRole is "AXGroup" and my transitionPaneVisible(candidate, mainOrigin, mainSize) then
            set candidatePosition to position of candidate
            set candidateSize to size of candidate
            set lowerPaneTop to (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.55)
            if (item 2 of candidatePosition) is greater than lowerPaneTop and (item 1 of candidateSize) is less than 600 and (item 2 of candidateSize) is greater than 200 then return true
          end if
          if my transitionBrowserVisible(UI elements of candidate, depth + 1, mainOrigin, mainSize) then return true
        on error
          -- Ignore inaccessible descendants and continue the bounded scan.
        end try
      end repeat
      return false
    end transitionBrowserVisible

    on transitionChildIndices(containerItem)
      set childCount to count of UI elements of containerItem
      set orderedIndices to {}
      repeat with candidateIndex from 1 to childCount
        set end of orderedIndices to contents of candidateIndex
      end repeat
      return orderedIndices
    end transitionChildIndices

    on transitionCandidateName(candidate)
      set candidateName to ""
      try
        set candidateName to name of candidate as text
      end try
      if candidateName is "missing value" then set candidateName to ""
      if candidateName is "" then
        try
          set candidateName to value of candidate as text
        end try
      end if
      if candidateName is "missing value" then set candidateName to ""
      return candidateName
    end transitionCandidateName

    on transitionPaneVisible(candidate, mainOrigin, mainSize)
      set minimumX to (item 1 of mainOrigin) + ((item 1 of mainSize) * 0.60)
      set minimumY to (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.50)
      set maximumX to (item 1 of mainOrigin) + (item 1 of mainSize)
      set maximumY to (item 2 of mainOrigin) + (item 2 of mainSize)
      try
        set candidatePosition to position of candidate
        set candidateSize to size of candidate
        set candidateX to item 1 of candidatePosition
        set candidateY to item 2 of candidatePosition
        set candidateRight to candidateX + (item 1 of candidateSize)
        set candidateBottom to candidateY + (item 2 of candidateSize)
        return candidateRight is greater than minimumX and candidateBottom is greater than minimumY and candidateX is less than maximumX and candidateY is less than maximumY
      on error
        return false
      end try
    end transitionPaneVisible

    on collectTransitionMatches(nodes, depth, queryText, identityQuery, seenIdentities, mainOrigin, mainSize)
      if depth > 12 then return ""
      set output to ""
      repeat with candidateIndex from 1 to count of nodes
        try
          set candidate to contents of item candidateIndex of nodes
          if my transitionPaneVisible(candidate, mainOrigin, mainSize) then
            set candidateName to my transitionCandidateName(candidate)
            set candidateIdentity to ""
            try
              set candidateIdentity to value of attribute "AXIdentifier" of candidate as text
            end try
            set matches to false
            if candidateIdentity is not "" then
              if identityQuery then
                set matches to candidateIdentity is queryText
              else
                set matches to candidateName contains queryText
              end if
            end if
            if matches and seenIdentities does not contain candidateIdentity then
              set end of seenIdentities to candidateIdentity
              set output to output & candidateName & (ASCII character 31) & candidateIdentity & (ASCII character 30)
            end if
            set output to output & my collectTransitionMatches(UI elements of candidate, depth + 1, queryText, identityQuery, seenIdentities, mainOrigin, mainSize)
          end if
        on error
          -- Ignore inaccessible descendants and continue the bounded scan.
        end try
      end repeat
      return output
    end collectTransitionMatches

    on countTransitionItems(nodes, depth, targetIdentity, mainOrigin, mainSize)
      if depth > 12 then return 0
      set matchCount to 0
      repeat with candidateIndex from 1 to count of nodes
        try
          set candidate to contents of item candidateIndex of nodes
          if my transitionPaneVisible(candidate, mainOrigin, mainSize) then
            set candidateIdentity to ""
            try
              set candidateIdentity to value of attribute "AXIdentifier" of candidate as text
            end try
            if candidateIdentity is targetIdentity then set matchCount to matchCount + 1
            set matchCount to matchCount + my countTransitionItems(UI elements of candidate, depth + 1, targetIdentity, mainOrigin, mainSize)
          end if
        on error
          -- Ignore inaccessible descendants and continue the bounded scan.
        end try
      end repeat
      return matchCount
    end countTransitionItems

    on pressTransitionItem(nodes, depth, targetIdentity, mainOrigin, mainSize)
      if depth > 12 then return false
      repeat with candidateIndex from 1 to count of nodes
        try
          set candidate to contents of item candidateIndex of nodes
          if my transitionPaneVisible(candidate, mainOrigin, mainSize) then
            set candidateIdentity to ""
            try
              set candidateIdentity to value of attribute "AXIdentifier" of candidate as text
            end try
            if candidateIdentity is targetIdentity then
              try
                perform action "AXPress" of candidate
              on error
                click candidate
              end try
              return true
            end if
            if my pressTransitionItem(UI elements of candidate, depth + 1, targetIdentity, mainOrigin, mainSize) then return true
          end if
        on error
          -- Ignore inaccessible descendants and continue the bounded scan.
        end try
      end repeat
      return false
    end pressTransitionItem
  end using terms from`;
}

function transitionBrowserOpenScript(): string {
  return `
    -- Final Cut exposes the Transitions browser through the workspace menu;
    -- fixed coordinates vary with sidebar and window layout.
    set mainOrigin to position of mainWindow
    set mainSize to size of mainWindow
    if not my transitionBrowserVisible(UI elements of mainWindow, 0, mainOrigin, mainSize) then
      click menu bar item "Window" of menu bar 1
      delay 0.1
      click menu item "Transitions" of menu 1 of menu item "Show in Workspace" of menu 1 of menu bar item "Window" of menu bar 1
      delay 0.3
    end if`;
}

function transitionBrowserFocusScript(): string {
  return `
    set mainOrigin to position of mainWindow
    set mainSize to size of mainWindow
    set transitionSearchField to missing value
    -- Final Cut exposes the installed-transition search field as the third
    -- control in the lower-right Effects Library group. Prefer that bounded
    -- control so a previously focused Browser search field cannot capture the
    -- transition query.
    try
      set transitionSearchField to UI element 3 of UI element 10 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of UI element 1 of mainWindow
      perform action "AXPress" of transitionSearchField
      set value of attribute "AXFocused" of transitionSearchField to true
    on error
      set transitionSearchField to missing value
    end try
    try
      if transitionSearchField is missing value then
        set focusedCandidate to value of attribute "AXFocusedUIElement"
        set focusedRole to role of focusedCandidate as text
        set focusedPosition to position of focusedCandidate
        set focusedSearchX to item 1 of focusedPosition
        set focusedSearchY to item 2 of focusedPosition
        if (focusedRole is "AXSearchField" or focusedRole is "AXTextField") and focusedSearchX is greater than ((item 1 of mainOrigin) + ((item 1 of mainSize) * 0.60)) and focusedSearchY is greater than ((item 2 of mainOrigin) + ((item 2 of mainSize) * 0.70)) then set transitionSearchField to focusedCandidate
      end if
    end try
    if transitionSearchField is missing value then
      set transitionSearchPoints to {{0.72, 0.96}, {0.68, 0.96}, {0.76, 0.96}, {0.72, 0.91}}
      repeat with transitionPoint in transitionSearchPoints
        try
          click at {(item 1 of mainOrigin) + ((item 1 of mainSize) * (item 1 of transitionPoint)), (item 2 of mainOrigin) + ((item 2 of mainSize) * (item 2 of transitionPoint))}
          delay 0.15
          set focusedCandidate to value of attribute "AXFocusedUIElement"
          set focusedRole to role of focusedCandidate as text
          set focusedPosition to position of focusedCandidate
          set focusedSearchX to item 1 of focusedPosition
          set focusedSearchY to item 2 of focusedPosition
          set focusedDescription to ""
          try
            set focusedDescription to description of focusedCandidate as text
          end try
          if (focusedRole is "AXSearchField" or focusedRole is "AXTextField") and focusedSearchX is greater than ((item 1 of mainOrigin) + ((item 1 of mainSize) * 0.60)) and focusedSearchY is greater than ((item 2 of mainOrigin) + ((item 2 of mainSize) * 0.70)) and (focusedDescription contains "search" or focusedDescription contains "Search" or focusedRole is "AXSearchField") then
            set transitionSearchField to focusedCandidate
            exit repeat
          end if
        end try
      end repeat
    end if
    if transitionSearchField is missing value then error "FINAL_CUT_NATIVE_TRANSITION_SEARCH_UNAVAILABLE: transition search field was not exposed"`;
}

function selectTransitionEditPointScript(timecode: string): string {
  return `
  tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to first window whose name is "Final Cut Pro"
    set origin to position of mainWindow
    -- Browser asset selection leaves focus in the Browser. Return focus to
    -- the timeline, then use Final Cut's timecode entry for the exact
    -- rational edit point captured from the adjacent clip ranges.
    set windowSize to size of mainWindow
    click at {(item 1 of origin) + ((item 1 of windowSize) * 0.50), (item 2 of origin) + ((item 2 of windowSize) * 0.82)}
    delay 0.1
    keystroke "p" using {control down}
    keystroke ${appleScriptString(timecode)}
    key code 36
    delay 0.2
  end tell
  end tell`;
}

function applyTransitionScript(duration: RationalTime, frameDuration: RationalTime): string {
  const durationText = transitionDurationInput(duration, frameDuration);
  return `
  tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    -- Command-T applies the selected compatible transition. Control-D opens
    -- Final Cut's duration editor for the selected transition.
    keystroke "t" using {command down}
    delay 0.5
    -- Source clips without overlap handles trigger Final Cut's explicit
    -- ripple-trim confirmation. Accept it for this requested transition;
    -- Cancel remains the user's escape hatch outside automation.
    set transitionConfirmation to missing value
    repeat with candidateWindow in windows
      try
        if exists button "Create Transition" of candidateWindow then
          set transitionConfirmation to candidateWindow
          exit repeat
        end if
      end try
    end repeat
    if transitionConfirmation is not missing value then
      click button "Create Transition" of transitionConfirmation
      delay 0.5
    end if
    keystroke "d" using {control down}
    delay 0.2
    set durationText to ${appleScriptString(durationText)}
    set durationApplied to false
    set observedDuration to ""
    repeat with candidate in text fields of front window
      try
        if focused of candidate then
          set value of candidate to durationText
          key code 36
          delay 0.1
          set observedDuration to value of candidate as text
          set durationApplied to true
          exit repeat
        end if
      end try
    end repeat
    if not durationApplied then error "FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: Final Cut did not expose a focused transition duration field"
    if observedDuration is "" then error "FINAL_CUT_NATIVE_TRANSITION_DURATION_UNAVAILABLE: Final Cut did not expose the applied transition duration"
    return "FRAMEKIT_NATIVE_TRANSITION_DURATION=" & observedDuration
  end tell
  end tell`;
}

function applyMaskScript(mask: NativeFinalCutMaskConfiguration): string {
  const { x, y, width, height } = mask.bounds;
  const values = [x, y, width, height].map((value) => value.toString());
  return `
  tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    -- Apply native Draw Mask to the already selected timeline occurrence.
    click menu item "Show Effects" of menu "Window" of menu bar 1
    delay 0.3
    set effectSearchField to missing value
    repeat with candidate in entire contents of front window
      try
        set candidateRole to role of candidate as text
        set candidateDescription to description of candidate as text
        if (candidateRole is "AXTextField" or candidateRole is "AXSearchField") and (candidateDescription contains "search" or candidateDescription contains "Search") then
          set effectSearchField to candidate
          exit repeat
        end if
      end try
    end repeat
    if effectSearchField is missing value then error "FINAL_CUT_NATIVE_MASK_UNAVAILABLE: Final Cut did not expose the Effects search field"
    set value of effectSearchField to "Draw Mask"
    key code 36
    delay 0.3
    set drawMaskEffect to missing value
    repeat with candidate in entire contents of front window
      try
        set candidateName to name of candidate as text
        if candidateName is "Draw Mask" then
          set drawMaskEffect to candidate
          exit repeat
        end if
      end try
    end repeat
    if drawMaskEffect is missing value then error "FINAL_CUT_NATIVE_MASK_UNAVAILABLE: Final Cut did not expose the Draw Mask effect"
    perform action "AXPress" of drawMaskEffect
    delay 0.4
    -- Draw Mask's normalized inspector fields must be both writable and readable.
    set positionXField to missing value
    set positionYField to missing value
    set widthField to missing value
    set heightField to missing value
    repeat with candidate in entire contents of front window
      try
        set candidateName to name of candidate as text
        if candidateName contains "Position X" then set positionXField to candidate
        if candidateName contains "Position Y" then set positionYField to candidate
        if candidateName contains "Width" then set widthField to candidate
        if candidateName contains "Height" then set heightField to candidate
      end try
    end repeat
    if positionXField is missing value or positionYField is missing value or widthField is missing value or heightField is missing value then error "FINAL_CUT_NATIVE_MASK_READBACK_UNAVAILABLE: Draw Mask inspector fields are not accessible"
    set value of positionXField to ${appleScriptString(values[0]!)}
    set value of positionYField to ${appleScriptString(values[1]!)}
    set value of widthField to ${appleScriptString(values[2]!)}
    set value of heightField to ${appleScriptString(values[3]!)}
    key code 36
    delay 0.2
    set observedX to value of positionXField as text
    set observedY to value of positionYField as text
    set observedWidth to value of widthField as text
    set observedHeight to value of heightField as text
    return "FRAMEKIT_NATIVE_MASK_READBACK|rectangle|" & observedX & "|" & observedY & "|" & observedWidth & "|" & observedHeight
  end tell
  end tell`;
}

function occurrenceRangeEndpointScript(timelineOffset: number, endpoint: "start" | "end"): string {
  const shortcut = endpoint === "start" ? "i" : "o";
  return `
  tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to first window whose name is "Final Cut Pro"
    set origin to position of mainWindow
    set windowSize to size of mainWindow
    -- Framekit occurrence range ${endpoint}: select the actual clip and ask
    -- Final Cut for its range endpoint rather than inferring from pixels.
    click at {(item 1 of origin) + ${Math.round(timelineOffset)}, (item 2 of origin) + ((item 2 of windowSize) * 0.77)}
    delay 0.1
    keystroke "${shortcut}" using {shift down}
    delay 0.2
  end tell
  end tell`;
}

function titleSearchScript(query: string, identityQuery = false): string {
  const searchQuery = identityQuery ? "" : query;
  return `
  using terms from application "System Events"
    on titlePaneVisible(candidate, mainOrigin, mainSize)
      try
        set candidatePosition to position of candidate
        set candidateSize to size of candidate
        set candidateX to item 1 of candidatePosition
        set candidateY to item 2 of candidatePosition
        set candidateRight to candidateX + (item 1 of candidateSize)
        set candidateBottom to candidateY + (item 2 of candidateSize)
        set minimumX to (item 1 of mainOrigin) + ((item 1 of mainSize) * 0.02)
        set minimumY to (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.25)
        set maximumX to (item 1 of mainOrigin) + (item 1 of mainSize)
        set maximumY to (item 2 of mainOrigin) + (item 2 of mainSize)
        return candidateRight is greater than minimumX and candidateBottom is greater than minimumY and candidateX is less than maximumX and candidateY is less than maximumY
      on error
        return false
      end try
    end titlePaneVisible

    on titleCandidateName(candidate)
      set candidateName to ""
      try
        set candidateName to name of candidate as text
      end try
      if candidateName is "missing value" then set candidateName to ""
      if candidateName is "" then
        try
          set candidateName to value of candidate as text
        end try
      end if
      if candidateName is "missing value" then set candidateName to ""
      return candidateName
    end titleCandidateName

    on collectTitleMatches(nodes, depth, queryText, identityQuery, seenIdentities, mainOrigin, mainSize)
      if depth > 12 then return ""
      set output to ""
      repeat with candidateIndex from 1 to count of nodes
        try
          set candidate to contents of item candidateIndex of nodes
          if my titlePaneVisible(candidate, mainOrigin, mainSize) then
            set candidateName to my titleCandidateName(candidate)
            set candidateIdentity to ""
            try
              set candidateIdentity to value of attribute "AXIdentifier" of candidate as text
            end try
            set matches to false
            if candidateName is not "" and candidateIdentity is not "" then
              if identityQuery then
                set matches to candidateIdentity is queryText
              else
                set matches to candidateName contains queryText
              end if
            end if
            if matches and seenIdentities does not contain candidateIdentity then
              set end of seenIdentities to candidateIdentity
              set output to output & candidateName & (ASCII character 31) & candidateIdentity & (ASCII character 30)
            end if
            set output to output & my collectTitleMatches(UI elements of candidate, depth + 1, queryText, identityQuery, seenIdentities, mainOrigin, mainSize)
          end if
        on error
          -- Ignore inaccessible descendants and continue the bounded scan.
        end try
      end repeat
      return output
    end collectTitleMatches
  end using terms from
  tell application "System Events"
    tell process "Final Cut Pro"
      ${requireFrontmostAppleScript()}
      set mainWindow to window "Final Cut Pro"
      set mainOrigin to position of mainWindow
      set mainSize to size of mainWindow
      click at {(item 1 of mainOrigin) + 104, (item 2 of mainOrigin) + 53}
      delay 0.3
      set titleSearchField to missing value
      repeat with candidate in entire contents of front window
        try
          set candidateRole to role of candidate as text
          set candidateDescription to description of candidate as text
          if (candidateRole is "AXTextField" or candidateRole is "AXSearchField") and (candidateDescription contains "search" or candidateDescription contains "Search") then
            set titleSearchField to candidate
            exit repeat
          end if
        end try
      end repeat
      if titleSearchField is not missing value then
        set value of titleSearchField to ${appleScriptString(searchQuery)}
        try
          set value of attribute "AXFocused" of titleSearchField to true
        end try
      else if ${searchQuery === "" ? "false" : "true"} then
        click at {(item 1 of mainOrigin) + 280, (item 2 of mainOrigin) + 83}
        keystroke "a" using {command down}
        key code 51
        keystroke ${appleScriptString(searchQuery)}
      end if
      delay 0.6
      set seenIdentities to {}
      return my collectTitleMatches(UI elements of mainWindow, 0, ${appleScriptString(identityQuery ? query : searchQuery)}, ${identityQuery ? "true" : "false"}, seenIdentities, mainOrigin, mainSize)
    end tell
  end tell`;
}

function titleBrowserPreflightScript(): string {
  return `
on titleBrowserPreflightResult(processFrontmost, browserWindowAvailable)
  return processFrontmost & (ASCII character 31) & browserWindowAvailable
end titleBrowserPreflightResult

tell application "System Events"
  tell process "Final Cut Pro"
    set processFrontmost to frontmost as text
    set browserWindowAvailable to false
    try
      set browserWindow to window "Final Cut Pro"
      set browserWindowAvailable to true
    end try
    return my titleBrowserPreflightResult(processFrontmost, browserWindowAvailable)
  end tell
end tell`;
}

function titleAssetSelectionScript(assetName: string, assetIdentity?: string): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set mainOrigin to position of mainWindow
    set targetIdentity to ${appleScriptString(assetIdentity ?? "")}
    -- Final Cut 10.7 exposes the Titles tab as a custom Browser control. Its
    -- Control-Command-1 shortcut is not stable across releases (on some
    -- builds it opens Export), so use the bounded window-relative fallback.
    click at {(item 1 of mainOrigin) + 104, (item 2 of mainOrigin) + 53}
    delay 0.3
    set titleSearchField to missing value
    repeat with candidate in entire contents of front window
      try
        set candidateRole to role of candidate as text
        set candidateDescription to description of candidate as text
        if (candidateRole is "AXTextField" or candidateRole is "AXSearchField") and (candidateDescription contains "search" or candidateDescription contains "Search") then
          set titleSearchField to candidate
          exit repeat
        end if
      end try
    end repeat
    if titleSearchField is missing value then
      -- The Browser search field is custom UI in some Final Cut builds and is
      -- not present in the Accessibility tree. Focus its bounded position.
      click at {(item 1 of mainOrigin) + 280, (item 2 of mainOrigin) + 83}
      keystroke "a" using {command down}
      key code 51
      keystroke ${appleScriptString(assetName)}
    else
      set value of titleSearchField to ${appleScriptString(assetName)}
      try
        set value of attribute "AXFocused" of titleSearchField to true
      end try
    end if
    delay 0.6
    if titleSearchField is missing value then
      -- An exact search leaves one result in the first title-grid slot. Final
      -- Cut opens the category sidebar when the Titles tab is activated, so
      -- the result begins after that sidebar.
      click at {(item 1 of mainOrigin) + 240, (item 2 of mainOrigin) + 145}
    else
      set exactTitleItem to missing value
      set containingTitleItem to missing value
      set exactMatchCount to 0
      set containingMatchCount to 0
      set seenTitleIdentities to {}
      repeat with candidate in entire contents of front window
        try
          set candidateRole to role of candidate as text
          set candidateName to name of candidate as text
          set candidateIdentity to ""
          try
            set candidateSourceIdentity to value of attribute "AXIdentifier" of candidate as text
            if candidateSourceIdentity is not "" then set candidateIdentity to candidateSourceIdentity
          end try
          if candidateIdentity is "" then
            set candidateIdentity to (candidateRole as text) & "|" & (candidateName as text) & "|" & ((position of candidate) as text) & "|" & ((size of candidate) as text)
          end if
          if ((targetIdentity is not "" and candidateIdentity is targetIdentity) or (targetIdentity is "" and (candidateName is ${appleScriptString(assetName)} or candidateName contains ${appleScriptString(assetName)}))) and seenTitleIdentities does not contain candidateIdentity then
            set end of seenTitleIdentities to candidateIdentity
            if targetIdentity is not "" or candidateName is ${appleScriptString(assetName)} then
              set exactMatchCount to exactMatchCount + 1
              set exactTitleItem to candidate
            else
              set containingMatchCount to containingMatchCount + 1
              set containingTitleItem to candidate
            end if
          end if
        end try
      end repeat
      set titleItem to missing value
      if exactMatchCount is 1 then
        set titleItem to exactTitleItem
      else if exactMatchCount is greater than 1 then
        error "FINAL_CUT_NATIVE_TITLE_ASSET_AMBIGUOUS: multiple exact title matches were visible in the Titles browser"
      else if containingMatchCount is 1 then
        set titleItem to containingTitleItem
      else if containingMatchCount is greater than 1 then
        error "FINAL_CUT_NATIVE_TITLE_ASSET_AMBIGUOUS: multiple title matches were visible in the Titles browser"
      end if
      if titleItem is missing value then error "FINAL_CUT_NATIVE_TITLE_ASSET_NOT_FOUND: installed title was not visible in the Titles browser"
      try
        perform action "AXPress" of titleItem
      on error
        click titleItem
      end try
    end if
  end tell
end tell`;
}

function markRangeEndAndConnectTitleScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    keystroke "o"
    delay 0.2
    keystroke "q"
    delay 0.5
  end tell
end tell`;
}

function markRangeEndAndConnectPictureInPictureScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    keystroke "o"
    delay 0.2
    -- Q connects the selected Browser video to the selected primary clip.
    keystroke "q"
    delay 0.5
  end tell
end tell`;
}

function pictureInPictureTransformScript(preview: {
  position: PictureInPicturePosition;
  scale: number;
  crop?: PictureInPictureCrop;
  frame?: PictureInPictureFrame;
}): string {
  const optionalFields = [
    preview.crop ? `
    set value of cropTopField to ${appleScriptString(String(preview.crop.top * 100))}
    set value of cropRightField to ${appleScriptString(String(preview.crop.right * 100))}
    set value of cropBottomField to ${appleScriptString(String(preview.crop.bottom * 100))}
    set value of cropLeftField to ${appleScriptString(String(preview.crop.left * 100))}` : "",
    preview.frame ? `
    set value of frameStyleField to ${appleScriptString(preview.frame.style)}
    set value of frameColorField to ${appleScriptString(preview.frame.color)}
    set value of frameWidthField to ${appleScriptString(String(preview.frame.width))}` : "",
  ].join("");
  const requiredFieldLookup = `
    set positionXField to my findInspectorField("Position X")
    set positionYField to my findInspectorField("Position Y")
    set scaleField to my findInspectorField("Scale")
    if positionXField is missing value or positionYField is missing value or scaleField is missing value then error "FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_TRANSFORM_UNAVAILABLE: Transform inspector fields were not visible"
    set value of positionXField to ${appleScriptString(String(preview.position.x))}
    set value of positionYField to ${appleScriptString(String(preview.position.y))}
    set value of scaleField to ${appleScriptString(String(preview.scale * 100))}`;
  const optionalLookup = `${preview.crop ? `
    set cropTopField to my findInspectorField("Crop Top")
    set cropRightField to my findInspectorField("Crop Right")
    set cropBottomField to my findInspectorField("Crop Bottom")
    set cropLeftField to my findInspectorField("Crop Left")
    if cropTopField is missing value or cropRightField is missing value or cropBottomField is missing value or cropLeftField is missing value then error "FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_CROP_UNAVAILABLE: Crop inspector fields were not visible"` : ""}${preview.frame ? `
    set frameStyleField to my findInspectorField("Frame Style")
    set frameColorField to my findInspectorField("Frame Color")
    set frameWidthField to my findInspectorField("Frame Width")
    if frameStyleField is missing value or frameColorField is missing value or frameWidthField is missing value then error "FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_FRAME_UNAVAILABLE: Frame inspector fields were not visible"` : ""}`;
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set mainWindow to window "Final Cut Pro"
    set inspectorTab to missing value
    repeat with candidate in entire contents of mainWindow
      try
        set candidateDescription to description of candidate as text
        set candidateName to name of candidate as text
        if candidateDescription contains "Video Inspector" or candidateName is "Inspector" then
          set inspectorTab to candidate
          exit repeat
        end if
      end try
    end repeat
    if inspectorTab is missing value then error "FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_TRANSFORM_UNAVAILABLE: Video Inspector was not visible"
    try
      perform action "AXPress" of inspectorTab
    on error
      click inspectorTab
    end try
    delay 0.3
    ${requiredFieldLookup}
    ${optionalLookup}
    ${optionalFields}
    delay 0.2
  end tell
end tell`;
}

function pictureInPictureInspectorReadbackScript(): string {
  return `
on readInspectorField(fieldLabel, fallback)
  tell application "System Events"
    tell process "Final Cut Pro"
      repeat with candidate in text fields of front window
        try
          set candidateDescription to description of candidate as text
          set candidateName to name of candidate as text
          if candidateDescription contains fieldLabel or candidateName contains fieldLabel then return value of candidate as text
        end try
      end repeat
    end tell
  end tell
  return fallback
end readInspectorField

-- FRAMEKIT_NATIVE_PIP_READBACK
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    set positionXText to my readInspectorField("Position X", "")
    set positionYText to my readInspectorField("Position Y", "")
    set scaleText to my readInspectorField("Scale", "")
    if positionXText is "" or positionYText is "" or scaleText is "" then error "FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_READBACK_UNAVAILABLE: Transform inspector values were not visible"
    set frameStyleText to my readInspectorField("Frame Style", "")
    set frameColorText to my readInspectorField("Frame Color", "")
    set frameWidthText to my readInspectorField("Frame Width", "")
    set cropTopText to my readInspectorField("Crop Top", "")
    set cropRightText to my readInspectorField("Crop Right", "")
    set cropBottomText to my readInspectorField("Crop Bottom", "")
    set cropLeftText to my readInspectorField("Crop Left", "")
    return positionXText & (ASCII character 31) & positionYText & (ASCII character 31) & scaleText & (ASCII character 31) & frameStyleText & (ASCII character 31) & frameColorText & (ASCII character 31) & frameWidthText & (ASCII character 31) & cropTopText & (ASCII character 31) & cropRightText & (ASCII character 31) & cropBottomText & (ASCII character 31) & cropLeftText
  end tell
end tell`;
}

function titleTextEditScript(text: string): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    set mainWindow to window "Final Cut Pro"
    set mainOrigin to position of mainWindow
    set mainSize to size of mainWindow
    -- Connecting a title leaves the Browser selection active on some Final
    -- Cut builds. Select the connected title before opening its text controls.
    -- The live insertion flow places the requested title at the sequence
    -- start, which is the bounded leftmost connected-title slot here.
    keystroke "a"
    delay 0.1
    set titleX to (item 1 of mainOrigin) + ((item 1 of mainSize) * 0.11)
    set titleY to (item 2 of mainOrigin) + ((item 2 of mainSize) * 0.74)
    click at {titleX, titleY}
    delay 0.1
    click at {titleX, titleY}
    delay 0.2
    keystroke "4" using {command down}
    delay 0.3
    -- The Text inspector is a custom control in Final Cut 10.7 and is not
    -- exposed as an Accessibility text field until this tab is selected.
    click at {(item 1 of mainOrigin) + (item 1 of mainSize) - 385, (item 2 of mainOrigin) + 53}
    delay 0.2
    set titleTextField to missing value
    repeat with candidate in text fields of front window
      try
        set candidateName to name of candidate as text
        set candidateDescription to description of candidate as text
        if candidateName contains "Title" or candidateDescription contains "Title" then
          set titleTextField to candidate
          exit repeat
        end if
      end try
    end repeat
    if titleTextField is missing value then
      -- Final Cut 10.7 keeps the editable title value in a custom control.
      -- Focus its bounded Inspector position and use normal text editing.
      click at {(item 1 of mainOrigin) + (item 1 of mainSize) - 215, (item 2 of mainOrigin) + 154}
      keystroke "a" using {command down}
      key code 51
      keystroke ${appleScriptString(text)}
    else
      set value of titleTextField to ${appleScriptString(text)}
    end if
  end tell
end tell`;
}

function setPlayheadScript(timecode: string): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    keystroke "p" using {control down}
    keystroke ${appleScriptString(timecode)}
    key code 36
    delay 0.2
  end tell
end tell`;
}

function markRangeStartScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    keystroke "i"
  end tell
end tell`;
}

function markRangeEndScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    keystroke "o"
    delay 0.2
  end tell
end tell`;
}

function markRangeEndAndDeleteScript(): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    keystroke "o"
    delay 0.2
    key code 51
    delay 0.5
  end tell
end tell`;
}

function editScript(operation: NativeFinalCutEdit): string {
  const action = operation.type === "rename-selected-clip"
    ? `-- Apply Custom Name through the selected timeline clip's Info Inspector Name field\n    set frontWindow to window "Final Cut Pro"\n    set inspectorToggle to missing value\n    try\n      set inspectorToggle to first checkbox of toolbar 1 of frontWindow whose description is "Show or hide the Inspector"\n      if (value of inspectorToggle as text) is "0" then\n        perform action "AXPress" of inspectorToggle\n        delay 0.3\n      end if\n    on error\n      -- The Inspector may already be visible without exposing its toolbar toggle.\n    end try\n    set nameField to my findInspectorNameField(frontWindow, 0)\n    if nameField is missing value then error "FINAL_CUT_NATIVE_SELECTION_REQUIRED: Final Cut Inspector Name field was not exposed"\n    set value of attribute "AXValue" of nameField to ${appleScriptString(operation.name)}\n    key code 36`
    : operation.type === "trim-selected-clip-to-playhead"
      ? `click menu item "Trim ${operation.edge === "start" ? "Start" : "End"}" of menu "Trim" of menu bar 1`
      : operation.type === "set-selected-clip-gain"
        ? `click menu item "Adjust Volume" of menu "Modify" of menu bar 1\n    delay 0.2\n    set value of first text field of front window to ${appleScriptString(`${operation.gainDb}`)}\n    key code 36`
        : `click menu item "Add Marker" of menu 1 of menu item "Markers" of menu "Mark" of menu bar 1`;
  const helper = operation.type === "rename-selected-clip"
    ? `using terms from application "System Events"\n  on findInspectorNameField(containerItem, depth)\n    if depth > 10 then return missing value\n    try\n      if (role of containerItem as text) is "AXScrollArea" then\n        if (description of containerItem as text) is "metadata inspector" then\n          repeat with childRef in UI elements of containerItem\n            set child to contents of childRef\n            try\n              if (role of child as text) is "AXTextField" and (description of child as text) is "name" then\n                return child\n              end if\n            on error\n              -- Ignore inaccessible inspector fields.\n            end try\n          end repeat\n          return missing value\n        end if\n      end if\n    on error\n      -- Ignore inaccessible inspector containers.\n    end try\n    try\n      repeat with candidateRef in UI elements of containerItem\n        set candidate to contents of candidateRef\n        set candidateRole to ""\n        set candidateDescription to ""\n        try\n          set candidateRole to role of candidate as text\n          set candidateDescription to description of candidate as text\n        on error\n          -- Ignore inaccessible nodes and continue the bounded search.\n        end try\n        if candidateRole is "AXScrollArea" and candidateDescription is "metadata inspector" then\n          set foundItem to my findInspectorNameField(candidate, depth + 1)\n          if foundItem is not missing value then return foundItem\n        else if candidateRole is "AXGroup" or candidateRole is "AXSplitGroup" or candidateRole is "AXWindow" then\n          set foundItem to my findInspectorNameField(candidate, depth + 1)\n          if foundItem is not missing value then return foundItem\n        end if\n      end repeat\n    on error\n      -- Ignore inaccessible containers and continue the bounded search.\n    end try\n    return missing value\n  end findInspectorNameField\nend using terms from\n`
    : "";
  return `${helper}
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    ${action}
  end tell
end tell`;
}

function undoScript(command: string): string {
  return `
tell application "System Events"
  tell process "Final Cut Pro"
    ${requireFrontmostAppleScript()}
    click menu item ${appleScriptString(command)} of menu "Edit" of menu bar 1
  end tell
end tell`;
}

function parseContext(output: string): NativeFinalCutContext {
  const [frontState, frontWindow, selectedCountText, rawSelectedName, selectedRole, undoState, bladeState, focusedName, focusedRole, focusedDescription, timelineWindowState, timelineFocusedState, focusTargetState, focusAttemptsState, framekitWindowState, framekitMinimizedState, focusedWindowName, overlayBlockedState, undoCommandState, targetIdentity, occurrenceIndexState] = output.split(String.fromCharCode(31));
  const selectedName = rawSelectedName && selectedRole === "AXLayoutItem"
    ? rawSelectedName.replace(/^Video-Clip:/, "")
    : rawSelectedName;
  const occurrenceIndex = occurrenceIndexState ? Number(occurrenceIndexState) : undefined;
  const selectedCount = Number(selectedCountText ?? "0");
  const timelineWindowAvailable = timelineWindowState === undefined ? Boolean(frontWindow) : timelineWindowState === "true";
  const timelineFocused = timelineFocusedState === undefined
    ? frontState === "true" && timelineWindowAvailable
    : timelineFocusedState === "true";
  const focusTarget = focusTargetState === "timeline" || focusTargetState === "browser" || focusTargetState === "text-field" || focusTargetState === "modal" || focusTargetState === "unknown" || focusTargetState === "none"
    ? focusTargetState
    : timelineFocused
      ? "timeline"
      : "none";
  const target = selectedCount < 0
    ? { kind: "unknown" as const }
    : selectedCount === 1 && (Boolean(targetIdentity) || Boolean(occurrenceIndex && Number.isInteger(occurrenceIndex) && occurrenceIndex > 0))
      ? { kind: "selected-clip" as const, ...(selectedName ? { name: selectedName } : {}), ...(selectedRole ? { role: selectedRole } : {}), ...(targetIdentity ? { identity: targetIdentity } : {}), ...(occurrenceIndex && Number.isInteger(occurrenceIndex) && occurrenceIndex > 0 ? { occurrenceIndex } : {}) }
      : selectedCount === 1
        ? { kind: "unknown" as const }
      : selectedCount > 1
        ? { kind: "unknown" as const }
        : (focusedRole === "AXTextField" && (focusedDescription === "text field" || focusedDescription === "Title")
          || focusedRole === "AXTextArea" && focusedDescription === "text entry area") && focusedName
          ? { kind: "selected-clip" as const, name: focusedName, role: focusedRole }
        : { kind: "playhead" as const };
  const context: Omit<NativeFinalCutContext, "readiness"> = {
    available: true,
    application: "Final Cut Pro",
    frontmost: frontState === "true",
    frontWindow,
    timelineWindowAvailable,
    timelineFocused,
    focusTarget,
    ...(focusedName ? { focusedName } : {}),
    ...(focusedRole ? { focusedRole } : {}),
    ...(focusedDescription ? { focusedDescription } : {}),
    ...(focusedWindowName ? { focusedWindowName } : {}),
    ...(focusAttemptsState && Number.isFinite(Number(focusAttemptsState)) ? { focusAttempts: Number(focusAttemptsState) } : {}),
    ...(framekitWindowState !== undefined ? { framekitWindowAvailable: framekitWindowState === "true" } : {}),
    ...(framekitMinimizedState !== undefined ? { framekitWindowMinimized: framekitMinimizedState === "true" } : {}),
    ...(overlayBlockedState !== undefined ? { overlayBlocked: overlayBlockedState === "true" } : {}),
    target,
    bladeAvailable: bladeState === "true",
    undoAvailable: undoState === "true",
    ...(undoCommandState ? { undoCommand: undoCommandState } : {}),
  };
  return { ...context, readiness: readinessForContext(context) };
}

function shouldRetryPassiveInspection(context: NativeFinalCutContext): boolean {
  return context.available
    && context.frontmost
    && context.timelineWindowAvailable
    && context.timelineFocused
    && context.focusTarget === "timeline"
    && context.target.kind === "unknown";
}

function reconcileTimelineFocus(context: NativeFinalCutContext): NativeFinalCutContext {
  if (!context.timelineFocused || context.focusTarget !== "timeline") return context;

  const focusTarget = classifyNativeFocusTarget(
    context.focusedRole,
    context.focusedDescription,
    context.focusedName,
  );
  const focusedWindowMismatch = Boolean(
    context.frontWindow
      && context.focusedWindowName
      && context.frontWindow !== context.focusedWindowName,
  );
  if (focusTarget === "unknown" && !focusedWindowMismatch) return context;

  const reconciled = {
    ...context,
    timelineFocused: false,
    focusTarget,
  };
  return { ...reconciled, readiness: readinessForContext(reconciled) };
}

function classifyNativeFocusTarget(
  focusedRole?: string,
  focusedDescription?: string,
  focusedName?: string,
): NativeFinalCutContext["focusTarget"] {
  if (focusedRole === "AXTextField" || focusedRole === "AXSearchField") return "text-field";
  if (focusedRole === "AXSheet" || focusedRole === "AXDialog") return "modal";
  const focusText = [focusedDescription, focusedName].filter(Boolean).join(" ").toLowerCase();
  if (focusText.includes("browser") || focusText.includes("search")) return "browser";
  return "unknown";
}

function normalizeNativeImportTarget(value: NativeFinalCutImportTarget | undefined): NativeFinalCutImportTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { libraryId, eventId, projectId, sequenceId, revision } = value;
  if (![libraryId, eventId, projectId, sequenceId, revision].every((item) => typeof item === "string" && item.trim().length > 0)) return undefined;
  return { libraryId, eventId, projectId, sequenceId, revision };
}

function sameNativeImportTarget(expected: NativeFinalCutImportTarget, actual: NativeFinalCutImportTarget | undefined): boolean {
  return Boolean(actual && expected.libraryId === actual.libraryId && expected.eventId === actual.eventId
    && expected.projectId === actual.projectId && expected.sequenceId === actual.sequenceId && expected.revision === actual.revision);
}

const browserRoles = new Set(["AXBrowserMedia", "AXRow", "AXCell", "AXGroup", "AXButton", "AXTextField", "AXStaticText", "AXImage"]);

/** Paths are local to one traversal, never persistent media identities. */
function parseBrowserSearchRows(output: string, query: string): NativeFinalCutMediaMatch[] {
  if (output === "") return [];
  const separator = String.fromCharCode(30);
  const records = output.trimEnd().split(separator);
  const malformed = () => new Error("FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: malformed Browser media scan output");
  if (records.pop() !== "" || !records.length) throw malformed();
  const paths = new Set<string>();
  const byIdentity = new Map<string, { match: NativeFinalCutMediaMatch; path?: string }>();
  const results: NativeFinalCutMediaMatch[] = [];
  for (const [uiIndex, record] of records.entries()) {
    const fields = record.split(String.fromCharCode(31));
    const [name, role, identity, sourceIdentity, path] = fields;
    if ((fields.length !== 4 && fields.length !== 5) || !name?.trim() || !role?.trim()) throw malformed();
    if (!browserRoles.has(role)) throw new Error("FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: unsupported Browser result role");
    if (!name.toLocaleLowerCase().includes(query.toLocaleLowerCase())) throw malformed();
    if (path !== undefined) {
      if (!/^root(?:\/[1-9]\d*){1,13}$/.test(path) || paths.has(path)) throw malformed();
      paths.add(path);
    }
    if (sourceIdentity?.trim() !== sourceIdentity || sourceIdentity === "missing value") throw malformed();
    const match = { name, role, identity, sourceIdentity, uiIndex, handle: opaqueHandle("media", uiIndex) };
    const id = browserMediaIdentity(match);
    const previous = id && byIdentity.get(id);
    if (previous) {
      // The scan is pre-order. Only an immediate label or image of the same
      // named item can be folded. A sibling, nested item, or pathless repeat
      // cannot be disambiguated by an AXIdentifier, name or geometry.
      if (path && previous.path && path.slice(0, path.lastIndexOf("/")) === previous.path
        && (role === "AXStaticText" || role === "AXImage")
        && ["AXBrowserMedia", "AXRow", "AXCell", "AXGroup"].includes(previous.match.role!)
        && name === previous.match.name) continue;
      throw new Error("FINAL_CUT_NATIVE_AMBIGUOUS_TARGET: Browser items share an AXIdentifier without a unique item boundary");
    }
    if (id) byIdentity.set(id, { match, path });
    results.push(match);
  }
  return results;
}

function browserMediaIdentity(match: NativeFinalCutMediaMatch): string | undefined {
  const identity = match.sourceIdentity?.trim();
  if (!identity || identity.startsWith("fcp-ax://browser/")) return undefined;
  return identity;
}

function parseOccurrences(output: string, mediaHandle: string): NativeFinalCutOccurrence[] {
  return output
    .split(String.fromCharCode(30))
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record, index) => {
      const fields = record.split(String.fromCharCode(31));
      const [name = "", role = "", sourceIdentity = "", timelineOffsetOrDuration = "", legacyTimelineOffset, nativeDuration, identity] = fields;
      const nativeRange = nativeDuration !== undefined;
      const legacyRecord = legacyTimelineOffset !== undefined && !nativeRange;
      const identityOrStart = sourceIdentity;
      const timelineOffsetText = nativeRange ? timelineOffsetOrDuration : legacyRecord ? legacyTimelineOffset : timelineOffsetOrDuration;
      const legacyRange = !nativeRange && (legacyRecord || (!legacyRecord && isRational(identityOrStart) && isRational(timelineOffsetOrDuration)));
      return {
        handle: opaqueHandle("occurrence"),
        mediaHandle,
        name,
        ...(identity ? { identity } : {}),
        ...(role ? { role } : {}),
        ...(sourceIdentity && !legacyRange ? { sourceIdentity } : {}),
        ...(nativeRange ? { start: legacyTimelineOffset, duration: nativeDuration } : {}),
        ...(legacyRange ? { start: identityOrStart, duration: timelineOffsetOrDuration } : {}),
        ...(timelineOffsetText && Number.isFinite(Number(timelineOffsetText)) ? { timelineOffset: Number(timelineOffsetText) } : {}),
      };
    });
}

function normalizeOccurrenceTimes(
  occurrences: NativeFinalCutOccurrence[],
  sequence: EditorLiveState["sequence"] | undefined,
): void {
  for (const occurrence of occurrences) {
    if (occurrence.start && !isRational(occurrence.start)) {
      occurrence.start = rationalText(timelineTimecodeToRational(occurrence.start, sequence, "occurrence start", true));
    }
    if (occurrence.duration && !isRational(occurrence.duration)) {
      occurrence.duration = rationalText(timelineTimecodeToRational(occurrence.duration, sequence, "occurrence duration", false));
    }
  }
}

function isRational(value: string): boolean {
  return /^-?\d+\/\d+$/.test(value);
}

function timelineTimecodeToRational(
  value: string,
  sequence: EditorLiveState["sequence"] | undefined,
  label: string,
  absolute: boolean,
): RationalTime {
  const match = value.match(/^(\d+):(\d{2}):(\d{2}):(\d{2})$/);
  if (!match || !sequence?.frameDuration || !sequence.startTime) {
    throw new Error(`FINAL_CUT_NATIVE_EDIT_POINT_POSITION_UNAVAILABLE: Final Cut returned an unsupported ${label} ${value || "<empty>"}`);
  }
  const framesPerSecond = Math.max(1, Math.round(Number(sequence.frameDuration.timescale) / Number(sequence.frameDuration.value)));
  const totalFrames = (((BigInt(match[1]!) * 60n + BigInt(match[2]!)) * 60n + BigInt(match[3]!)) * BigInt(framesPerSecond)) + BigInt(match[4]!);
  const relative = normalizeRational(totalFrames * BigInt(sequence.frameDuration.value), BigInt(sequence.frameDuration.timescale));
  return absolute ? addRational(sequence.startTime, relative) : relative;
}

function opaqueHandle(kind: string, suffix?: number): string {
  return `${kind}-${Date.now().toString(36)}-${suffix ?? Math.random().toString(36).slice(2, 8)}`;
}

function resolveLocalPath(sourcePath: string, homeDirectory = homedir()): string {
  const trimmed = sourcePath.trim();
  if (trimmed === "~") return homeDirectory;
  if (trimmed.startsWith("~/")) return resolve(homeDirectory, trimmed.slice(2));
  if (trimmed.startsWith("~")) throw new Error(`INVALID_OPERATION: local media path must be absolute or start with ~/`);
  return resolve(trimmed);
}

async function enumerateSupportedVideoFiles(directoryPath: string): Promise<Omit<NativeFinalCutMediaImportDirectoryFile, "sourceDigest">[]> {
  let details;
  try {
    details = await stat(directoryPath);
    await access(directoryPath, constants.R_OK);
  } catch (error) {
    throw new Error(`FINAL_CUT_NATIVE_MEDIA_DIRECTORY_UNAVAILABLE: ${directoryPath} is not a readable directory (${String(error)})`);
  }
  if (!details.isDirectory()) {
    throw new Error(`FINAL_CUT_NATIVE_MEDIA_DIRECTORY_UNAVAILABLE: ${directoryPath} is not a directory`);
  }

  let entries;
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    throw new Error(`FINAL_CUT_NATIVE_MEDIA_DIRECTORY_UNAVAILABLE: ${directoryPath} could not be enumerated (${String(error)})`);
  }

  const files = entries
    .filter((entry) => entry.isFile() && SUPPORTED_VIDEO_EXTENSIONS.includes(extname(entry.name).toLowerCase()))
    .map((entry) => ({
      sourcePath: resolve(directoryPath, entry.name),
      name: entry.name,
      kind: "video" as const,
    }))
    .sort((left, right) => left.sourcePath < right.sourcePath ? -1 : left.sourcePath > right.sourcePath ? 1 : 0);
  for (const file of files) {
    try {
      await access(file.sourcePath, constants.R_OK);
    } catch (error) {
      throw new Error(`FINAL_CUT_NATIVE_MEDIA_FILE_UNAVAILABLE: ${file.sourcePath} is not readable (${String(error)})`);
    }
  }
  return files;
}

/** Local evidence only. Receiver-side fencing is still required during application. */
async function importSourceEvidence(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("not a regular file");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
    const identity = [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].join("/");
    if (identity !== await importSourceIdentity(path)) throw new Error("source changed during hashing");
    return { identity, digest: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

async function importSourceIdentity(path: string): Promise<string> {
  const current = await lstat(path, { bigint: true });
  if (!current.isFile()) throw new Error("not a regular file");
  return [current.dev, current.ino, current.size, current.mtimeNs, current.ctimeNs].join("/");
}

async function snapshotSupportedVideoFiles(directoryPath: string, signal?: AbortSignal): Promise<{
  files: NativeFinalCutMediaImportDirectoryFile[];
  fileIdentities: Map<string, NativeFinalCutMediaImportDirectoryFileIdentity>;
}> {
  const entries = await enumerateSupportedVideoFiles(directoryPath);
  const files: NativeFinalCutMediaImportDirectoryFile[] = [];
  const fileIdentities = new Map<string, NativeFinalCutMediaImportDirectoryFileIdentity>();
  for (const file of entries) {
    try {
      const details = await stat(file.sourcePath);
      files.push({ ...file, sourceDigest: (await importSourceEvidence(file.sourcePath, signal)).digest });
      await access(file.sourcePath, constants.R_OK);
      if (!details.isFile()) throw new Error("path is not a file");
      fileIdentities.set(file.sourcePath, {
        device: details.dev,
        inode: details.ino,
        size: details.size,
        mtimeMs: details.mtimeMs,
        ctimeMs: details.ctimeMs,
      });
    } catch (error) {
      throw new Error(`FINAL_CUT_NATIVE_MEDIA_FILE_UNAVAILABLE: ${file.sourcePath} could not be snapshotted (${String(error)})`);
    }
  }
  return { files, fileIdentities };
}

async function assertMediaImportDirectoryPreviewFresh(
  preview: NativeFinalCutMediaImportDirectoryPreviewRecord,
  signal?: AbortSignal,
): Promise<void> {
  let current: Awaited<ReturnType<typeof snapshotSupportedVideoFiles>>;
  try {
    current = await snapshotSupportedVideoFiles(preview.directoryPath, signal);
  } catch (error) {
    throw new Error(`FINAL_CUT_NATIVE_PREVIEW_STALE: media directory contents changed after preview (${String(error)})`);
  }

  const sameFileSet = preview.files.length === current.files.length
    && preview.files.every((file, index) => {
      const currentFile = current.files[index];
      return currentFile?.sourcePath === file.sourcePath
        && currentFile.name === file.name
        && currentFile.kind === file.kind
        && currentFile.sourceDigest === file.sourceDigest;
    });
  if (!sameFileSet) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: media directory contents changed after preview");
  }

  const sameFileIdentities = preview.files.every((file) => {
    const expected = preview.fileIdentities.get(file.sourcePath);
    const actual = current.fileIdentities.get(file.sourcePath);
    return expected !== undefined
      && actual !== undefined
      && expected.device === actual.device
      && expected.inode === actual.inode
      && expected.size === actual.size
      && expected.mtimeMs === actual.mtimeMs
      && expected.ctimeMs === actual.ctimeMs;
  });
  if (!sameFileIdentities) {
    throw new Error("FINAL_CUT_NATIVE_PREVIEW_STALE: media directory contents changed after preview");
  }
}

function mediaKind(sourcePath: string): "video" | "audio" {
  return new Set([".aif", ".aiff", ".flac", ".m4a", ".mp3", ".wav", ".aac", ".caf"]).has(extname(sourcePath).toLowerCase())
    ? "audio"
    : "video";
}

function parseRationalNumber(value: string): number | undefined {
  const [numerator, timescale] = value.split("/").map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(timescale) || timescale <= 0) return undefined;
  return numerator / timescale;
}

function zeroRational(): RationalTime {
  return { value: "0", timescale: "1" };
}

function rationalSeconds(value: RationalTime): number {
  const [numerator, denominator] = rationalParts(value);
  return Number(numerator) / Number(denominator);
}

function rationalParts(value: RationalTime): [bigint, bigint] {
  const numerator = BigInt(value.value);
  const denominator = BigInt(value.timescale);
  if (denominator <= 0n) throw new Error("INVALID_OPERATION: rational timescale must be positive");
  return [numerator, denominator];
}

function normalizeRational(numerator: bigint, denominator: bigint): RationalTime {
  if (denominator <= 0n) throw new Error("INVALID_OPERATION: rational timescale must be positive");
  const divisor = gcd(numerator < 0n ? -numerator : numerator, denominator);
  return { value: (numerator / divisor).toString(), timescale: (denominator / divisor).toString() };
}

function addRational(left: RationalTime, right: RationalTime): RationalTime {
  const [leftValue, leftScale] = rationalParts(left);
  const [rightValue, rightScale] = rationalParts(right);
  return normalizeRational(leftValue * rightScale + rightValue * leftScale, leftScale * rightScale);
}

function subtractRational(left: RationalTime, right: RationalTime): RationalTime {
  const [leftValue, leftScale] = rationalParts(left);
  const [rightValue, rightScale] = rationalParts(right);
  return normalizeRational(leftValue * rightScale - rightValue * leftScale, leftScale * rightScale);
}

function compareRational(left: RationalTime, right: RationalTime): number {
  const [leftValue, leftScale] = rationalParts(left);
  const [rightValue, rightScale] = rationalParts(right);
  const difference = leftValue * rightScale - rightValue * leftScale;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function isFrameAligned(value: RationalTime, origin: RationalTime, frameDuration: RationalTime): boolean {
  const relative = subtractRational(value, origin);
  const [valueNumerator, valueDenominator] = rationalParts(relative);
  const [frameNumerator, frameDenominator] = rationalParts(frameDuration);
  return (valueNumerator * frameDenominator) % (valueDenominator * frameNumerator) === 0n;
}

function divideRationalFloor(value: RationalTime, divisor: RationalTime): bigint {
  const [valueNumerator, valueDenominator] = rationalParts(value);
  const [divisorNumerator, divisorDenominator] = rationalParts(divisor);
  if (divisorNumerator <= 0n) throw new Error("INVALID_OPERATION: frame duration must be positive");
  const numerator = valueNumerator * divisorDenominator;
  const denominator = valueDenominator * divisorNumerator;
  return numerator / denominator;
}

function formatTimecode(totalFrames: bigint, framesPerSecond: number): string {
  if (totalFrames < 0n) throw new Error("INVALID_OPERATION: timecode cannot be negative");
  const fps = BigInt(framesPerSecond);
  const framesPerMinute = fps * 60n;
  const framesPerHour = framesPerMinute * 60n;
  const hours = totalFrames / framesPerHour;
  const minutes = (totalFrames % framesPerHour) / framesPerMinute;
  const seconds = (totalFrames % framesPerMinute) / fps;
  const frames = totalFrames % fps;
  return [hours, minutes, seconds, frames]
    .map((part) => part.toString().padStart(2, "0"))
    .join(":");
}

function gcd(left: bigint, right: bigint): bigint {
  let a = left;
  let b = right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a || 1n;
}

function durationVerificationDetail(actual: RationalTime | undefined, expected: RationalTime, tolerance = zeroRational()): { verified: boolean; detail: string } {
  if (!actual) return { verified: false, detail: "Final Cut did not expose a resulting sequence duration" };
  const difference = subtractRational(actual, expected);
  const [differenceNumerator, differenceDenominator] = rationalParts(difference);
  const [toleranceNumerator, toleranceDenominator] = rationalParts(tolerance);
  if ((differenceNumerator < 0n ? -differenceNumerator : differenceNumerator) * toleranceDenominator <= toleranceNumerator * differenceDenominator) {
    return { verified: true, detail: `Final Cut exposed resulting duration ${actual.value}/${actual.timescale}` };
  }
  return { verified: false, detail: `expected duration ${expected.value}/${expected.timescale}, observed ${actual.value}/${actual.timescale}` };
}

function mediaInsertionVerificationDetail(
  actual: RationalTime | undefined,
  before: RationalTime,
  revision: string,
  previousRevision: string,
): { verified: boolean; detail: string } {
  if (!actual) return { verified: false, detail: "Final Cut did not expose a resulting sequence duration" };
  if (compareRational(actual, before) <= 0) {
    return { verified: false, detail: `expected inserted media to increase duration beyond ${before.value}/${before.timescale}, observed ${actual.value}/${actual.timescale}` };
  }
  if (revision === previousRevision) return { verified: false, detail: "Final Cut did not expose a new revision after media insertion" };
  return { verified: true, detail: `Final Cut exposed resulting duration ${actual.value}/${actual.timescale} at revision ${revision}` };
}

function readinessForContext(context: {
  available: boolean;
  frontmost: boolean;
  timelineWindowAvailable: boolean;
  timelineFocused: boolean;
  target: NativeFinalCutContext["target"];
  undoAvailable: boolean;
  framekitWindowAvailable?: boolean;
  framekitWindowMinimized?: boolean;
  overlayBlocked?: boolean;
  error?: NativeFinalCutContext["error"];
}): NativeFinalCutReadiness {
  const selectedTarget = context.target.kind !== "none" && context.target.kind !== "unknown";
  const targetBound = context.target.kind === "selected-clip"
    && Boolean(context.target.identity && context.target.projectId && context.target.sequenceId && context.target.revision);
  const targetReady = selectedTarget && (context.target.kind !== "selected-clip" || targetBound);
  const state = context.error?.state
    ?? (context.available && context.frontmost && context.timelineWindowAvailable && context.timelineFocused && !context.overlayBlocked && targetReady
      ? "ready"
      : "unavailable");
  const overlay = context.overlayBlocked
    ? "blocked"
    : context.framekitWindowAvailable === undefined || context.framekitWindowAvailable === false
      ? "unknown"
      : context.framekitWindowMinimized === false
        ? "blocked"
        : "clear";
  const firstMissing = state === "timeout" || state === "cancelled" || state === "stale"
    ? undefined
    : context.error?.code.includes("PERMISSION")
      ? "permission"
      : !context.timelineWindowAvailable
        ? "timeline-window"
        : context.overlayBlocked
          ? "overlay"
          : !context.frontmost
            ? "frontmost"
            : !context.timelineFocused
          ? "timeline-focus"
            : !targetReady
              ? "target"
                : undefined;
  const retryable = context.error?.retryable ?? state !== "ready";
  const nextAction = state === "ready"
    ? "none"
    : retryable
      ? "retry"
      : "unavailable";
  const guidance = context.error?.message
    ?? (firstMissing === "timeline-window"
      ? "Open a Final Cut Pro project timeline and retry"
      : firstMissing === "overlay"
        ? "Close or minimize the Framekit overlay and retry"
        : firstMissing === "frontmost"
          ? "Bring Final Cut Pro to the front and retry"
          : firstMissing === "timeline-focus"
            ? "Focus the Final Cut Pro timeline and retry"
            : firstMissing === "target"
              ? context.target.kind === "selected-clip"
                ? "Re-read the selected occurrence after its live project, sequence, and revision are available"
                : "Select a single timeline target and retry"
              : state === "ready"
                ? "Native Final Cut is ready for a guarded mutation; verify operation-specific Undo after execution"
                : state === "timeout"
                  ? "Final Cut did not respond before the native deadline; retry"
                  : state === "cancelled"
                    ? "The native request was cancelled; retry when ready"
                    : state === "stale"
                      ? "The native target is stale; inspect and preview again"
                      : "Native Final Cut readiness is unavailable; inspect and retry");
  return {
    state,
    nextAction,
    retryable,
    ...(firstMissing ? { firstMissing } : {}),
    frontmost: context.frontmost,
    timelineFocus: context.timelineFocused,
    selectedTarget,
    targetKind: context.target.kind,
    targetBound,
    overlay,
    permission: context.error?.code.includes("PERMISSION") ? "required" : context.available ? "granted" : "unknown",
    undo: context.available ? context.undoAvailable ? "available" : "unavailable" : "unknown",
    guidance,
  };
}

function readinessStateForError(code: string): NativeFinalCutReadinessState {
  if (code === "FINAL_CUT_NATIVE_CANCELLED") return "cancelled";
  if (code.includes("TIMEOUT") || code === "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT") return "timeout";
  if (code.includes("STALE")) return "stale";
  return "unavailable";
}

/** Construct the disabled focus response without invoking a native provider. */
export function disabledNativeFocusContext(): NativeFinalCutContext {
  return unavailableContext("CAPABILITY_UNAVAILABLE", "Final Cut native writes are disabled; set FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1");
}

function unavailableContext(code: string, message: string, observed?: NativeFinalCutContext): NativeFinalCutContext {
  const state = readinessStateForError(code);
  const error = { code, message, state, retryable: state !== "unavailable" || code !== "CAPABILITY_UNAVAILABLE" };
  const base: Omit<NativeFinalCutContext, "readiness" | "error"> = observed ?? {
      available: false,
      application: "Final Cut Pro" as const,
      frontmost: false,
      timelineWindowAvailable: false,
      timelineFocused: false,
      focusTarget: "none" as const,
      target: { kind: "none" as const },
      undoAvailable: false,
      bladeAvailable: false,
    };
  const context = {
    ...base,
    available: false,
    error,
  };
  return { ...context, readiness: readinessForContext(context) };
}

function preflightContext(error: unknown): NativeFinalCutContext | undefined {
  return error instanceof NativeFinalCutPreflightError ? error.context : undefined;
}

function verifyNativeEdit(operation: NativeFinalCutEdit, before: NativeFinalCutContext, after: NativeFinalCutContext): NativeFinalCutEditResult["verification"] {
  if (operation.type === "rename-selected-clip" && after.target.name !== operation.name) {
    return { verified: false, level: "selection-observed", detail: "Final Cut did not expose the renamed selected clip" };
  }
  if (operation.type === "rename-selected-clip") {
    return { verified: true, level: "selection-observed", detail: "Selected clip name changed" };
  }
  if (!after.frontmost || before.frontWindow !== after.frontWindow) {
    return { verified: false, level: "native-command-accepted", detail: "Final Cut changed focus during the native edit" };
  }
  return { verified: true, level: "native-command-accepted", detail: "Final Cut accepted the native menu command" };
}

function validateNativeMarkerRange(
  marker: { start: RationalTime; duration: RationalTime; name: string },
  sequenceStart: RationalTime,
  sequenceDuration: RationalTime,
  frameDuration: RationalTime,
): void {
  if (!marker.name.trim()) throw new Error("INVALID_OPERATION: marker name cannot be empty");
  if (compareRational(marker.duration, zeroRational()) < 0) {
    throw new Error("INVALID_OPERATION: marker duration must be non-negative");
  }
  if (!isFrameAligned(marker.start, sequenceStart, frameDuration)
    || !isFrameAligned(marker.duration, zeroRational(), frameDuration)) {
    throw new Error("INVALID_OPERATION: marker position and duration must be frame-aligned");
  }
  if (compareRational(marker.start, sequenceStart) < 0
    || compareRational(addRational(marker.start, marker.duration), addRational(sequenceStart, sequenceDuration)) > 0) {
    throw new Error("INVALID_OPERATION: marker range must fit inside the active sequence");
  }
}

function requiresClip(operation: NativeFinalCutEdit): boolean {
  return operation.type === "rename-selected-clip" || operation.type === "trim-selected-clip-to-playhead" || operation.type === "set-selected-clip-gain";
}

function commandName(operation: NativeFinalCutEdit): string {
  if (operation.type === "rename-selected-clip") return "Modify > Apply Custom Name";
  if (operation.type === "trim-selected-clip-to-playhead") return `Trim > Trim ${operation.edge === "start" ? "Start" : "End"}`;
  if (operation.type === "set-selected-clip-gain") return "Modify > Adjust Volume";
  return "Mark > Markers > Add Marker";
}

function appleScriptString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(/[\r\n]/g, " ")}"`;
}

function nativeErrorCode(error: unknown): string {
  const message = String(error);
  if (message.includes("FINAL_CUT_NATIVE_CANCELLED") || message.includes("AbortError") || message.includes("aborted")) return "FINAL_CUT_NATIVE_CANCELLED";
  if (message.includes("-1712") || /AppleEvent.*timed out/i.test(message)) return "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT";
  const explicitCodes = [...message.matchAll(/FINAL_CUT_NATIVE_[A-Z_]+/g)].map((match) => match[0]);
  if (explicitCodes.length > 0) return explicitCodes[explicitCodes.length - 1];
  if (message.includes("PERMISSION_REQUIRED") || message.includes("not authorized") || message.includes("-1743") || message.includes("-25211")) return "FINAL_CUT_NATIVE_PERMISSION_REQUIRED";
  if (message.includes("-600") || message.includes("isn't running") || message.includes("is not running")) return "FINAL_CUT_NATIVE_NO_TIMELINE_WINDOW";
  if (message.includes("-1728") || message.includes("Can’t get window") || message.includes("Can't get window")) return "FINAL_CUT_NATIVE_NO_TIMELINE_WINDOW";
  if (message.includes("-1719") || message.includes("window 1") || message.includes("Invalid index")) return "FINAL_CUT_NATIVE_NOT_FRONTMOST";
  if (message.includes("MODAL")) return "FINAL_CUT_NATIVE_MODAL_BLOCKED";
  return "FINAL_CUT_NATIVE_AUTOMATION_FAILED";
}

function nativeMediaImportErrorCode(error: unknown): string {
  const code = nativeErrorCode(error);
  return code === "FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE"
    ? "FINAL_CUT_NATIVE_MEDIA_IMPORT_IDENTITY_UNAVAILABLE"
    : code;
}

function nativeErrorMessage(error: unknown): string {
  const message = String(error);
  if (message.includes("FINAL_CUT_NATIVE_OVERLAY_BLOCKED")) return "The Framekit window could not be minimized; close or minimize the overlay and retry";
  if (message.includes("FINAL_CUT_NATIVE_CANCELLED") || message.includes("AbortError") || message.includes("aborted")) return "The native request was cancelled; retry when ready";
  if (message.includes("FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT") || message.includes("-1712") || /AppleEvent.*timed out/i.test(message)) return "Final Cut did not respond to an AppleEvent; reopen or bring Final Cut Pro to the front and retry";
  if (message.includes("FINAL_CUT_NATIVE_NO_TIMELINE_WINDOW")) return "Final Cut has no accessible timeline window; open a project timeline and retry";
  if (message.includes("FINAL_CUT_NATIVE_TIMELINE_FOCUS_REQUIRED")) return "Final Cut's timeline pane could not be focused; click the timeline and retry";
  if (message.includes("FINAL_CUT_NATIVE_NOT_FRONTMOST")) return "Final Cut is running but is not the frontmost application";
  if (message.includes("-600") || message.includes("isn't running") || message.includes("is not running")) return "Final Cut is not running or has no accessible timeline window; open a project timeline and retry";
  if (message.includes("-1728") || message.includes("Can’t get window") || message.includes("Can't get window")) return "Final Cut has no accessible timeline window; open a project timeline and retry";
  if (message.includes("-1719") || message.includes("window 1") || message.includes("Invalid index")) return "Final Cut has no accessible timeline window; bring a project timeline to the front";
  if (message.includes("PERMISSION_REQUIRED") || message.includes("not authorized") || message.includes("-1743") || message.includes("-25211")) return "Grant Accessibility and Automation permission to the MCP host for Final Cut Pro";
  const executionError = message.split("\n").find((line) => line.includes("execution error:"));
  return executionError?.trim() ?? message;
}

function isRecoverableNativeFocusRace(error: unknown): boolean {
  const code = nativeErrorCode(error);
  if (code === "FINAL_CUT_NATIVE_NOT_FRONTMOST" || code === "FINAL_CUT_NATIVE_TIMELINE_FOCUS_REQUIRED") return true;
  const message = String(error);
  return message.includes("execution error:") && message.includes("-1719");
}
