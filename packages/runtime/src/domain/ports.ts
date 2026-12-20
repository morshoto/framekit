import type { ContextRevision, RationalTime } from "./primitives.js";

import type { ProjectSnapshot } from "./project.js";

import type {
  EditorLiveState,
  EditorChange,
  ContextChangeSet,
  ProjectCatalog,
  ProjectSelection,
  ProjectSelectionResult,
} from "./context.js";

import type { CapturedFrameSource, MediaContext } from "./media.js";

import type { CapabilityInspectionOptions, EditorIdentity, RuntimeCapabilities } from "./capabilities.js";

import type { WorkflowOperation, EditOperation } from "./editing.js";

export interface EditorAdapter {
  read(): Promise<ProjectSnapshot>;
  /** Apply atomically and return the resulting revision for read-failure rollback. */
  apply(operation: EditOperation, expectedRevision: ContextRevision): Promise<ContextRevision>;
}

export interface EditorPort extends EditorAdapter {
  /** Reject analysis before reading a snapshot when the editor cannot establish original media. */
  readonly sourceAnalysisUnavailableReason?: string;
  /** Share a single canonical observation only within this read operation. */
  withCanonicalReadScope?<T>(operation: () => Promise<T>): Promise<T>;
  getIdentity(): Promise<EditorIdentity>;
  getCapabilities(options?: CapabilityInspectionOptions): Promise<RuntimeCapabilities>;
  getManagedArtifact?(): Promise<ManagedArtifact>;
  getManagedArtifactDigest?(): Promise<string | undefined>;
  readProject(): Promise<ProjectSnapshot>;
  restore(snapshot: ProjectSnapshot, expectedRevision: ContextRevision): Promise<void>;
  listAssets?(query?: AssetSearchQuery): Promise<EditorAsset[]>;
  listMedia?(query?: MediaSearchQuery): Promise<MediaContext[]>;
  /** Optional native change feed; absence falls back to a snapshot diff. */
  readChanges?(since: ContextRevision): Promise<ContextChangeSet>;
  listProjects?(): Promise<ProjectCatalog>;
  selectProject?(selection: ProjectSelection): Promise<ProjectSelectionResult>;
  /** Capture only if the active editor target still matches the inspected revision. */
  captureFrame?(position: RationalTime, expectedRevision: ContextRevision): Promise<CapturedFrameSource>;
  previewTransaction?(operations: WorkflowOperation[], expectedRevision: ContextRevision): Promise<ProjectSnapshot>;
  /**
   * True only for a terminal, exclusively owned prefix of this exact failed dispatch.
   * The revision object is scoped to one call. Neither an observed change nor an
   * unchanged snapshot is sufficient evidence. Omit when proof is unavailable.
   */
  ownsFailedTransaction?(operations: WorkflowOperation[], dispatchRevision: ContextRevision, observed: ProjectSnapshot): Promise<boolean>;
  /** Return the committed revision directly, or supply it via a single-use dispatch receipt. */
  applyTransaction?(operations: WorkflowOperation[], expectedRevision: ContextRevision): Promise<ContextRevision | void>;
  takeTransactionRevision?(dispatchRevision: ContextRevision): ContextRevision | undefined;
}

export interface ManagedArtifact {
  id: string;
  path: string;
  format: "fcpxml";
  digest?: string;
}

export interface LiveEditorStatePort {
  readLiveState(): Promise<EditorLiveState>;
  liveChangesSince(revision: ContextRevision, waitMs?: number): Promise<EditorChange[]>;
}

export interface EditorAsset {
  id: string;
  kind: "transition" | "effect" | "title" | "generator" | "audio-effect" | "template";
  name: string;
  vendor: string;
  metadata: Record<string, unknown>;
  compatibility?: {
    timelineKinds?: string[];
    mediaKinds?: string[];
  };
}

export interface AssetSearchQuery {
  query?: string;
  kind?: EditorAsset["kind"];
  vendor?: string;
  discovery?: "background" | "native" | "all";
}

export interface MediaSearchQuery {
  query?: string;
  mediaKind?: "video" | "audio";
}
