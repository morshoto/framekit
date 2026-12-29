import { execFile as execFileCallback } from "node:child_process";
import { XMLParser } from "fast-xml-parser";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, closeSync, constants, createReadStream, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual, promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { EditorLiveState, ProjectSnapshot } from "@framekit/runtime";
import { FcpxmlDocumentAdapter } from "./fcpxml.js";
import { verifyFinalCutPublishReadback, type FinalCutPublishReadbackEvidence } from "./publish-readback.js";
import { NoActiveSequenceError, type FinalCutFcpxmlDelivery } from "./live.js";

import { isVerifiedPublishJob, normalizePersistedPublishJob, reconcilePublishJob } from "./publisher-status.js";
export { readPersistedFinalCutPublishJobStatus, readPersistedPublishRecord } from "./publisher-status.js";

const execFile = promisify(execFileCallback);

export interface FinalCutPublishSourceMediaDigest {
  source: string;
  sha256: string;
}

export interface FinalCutProjectPublishDelivery {
  status: "dispatched";
  route: "background-document-open" | "headed-apple-event";
  requestedActivates: boolean;
  activation: FinalCutFcpxmlDelivery["activation"];
  ui: FinalCutFcpxmlDelivery["ui"];
  target: FinalCutFcpxmlDelivery["target"];
}

export interface FinalCutProjectPublishResult {
  sourceTransactionId: string;
  sourcePath: string;
  sourceTarget: {
    kind: "artifact";
    artifactPath: string;
  };
  importedPath: string;
  projectName: string;
  createdTarget: {
    kind: "editor.project";
    projectId: string;
    sequenceId: string;
    libraryId?: string;
    eventId?: string;
    libraryPath?: string;
    projectName: string;
    sequenceName?: string;
  };
  activeProject: {
    before?: { id: string; name: string };
    after?: { id: string; name: string };
    changed?: boolean;
  };
  verified: boolean;
  importedDigest: string;
  semanticReadback: FinalCutPublishReadbackEvidence;
  sourceMediaIntegrity: {
    unchanged: true;
    digests: FinalCutPublishSourceMediaDigest[];
  };
  targetLibraryPath?: string;
  liveProject?: string;
  liveSequence?: string;
  delivery?: FinalCutProjectPublishDelivery;
}

export interface FinalCutProjectPublishRequest {
  sourceTransactionId: string;
  artifactPath: string;
  artifactDigest: string;
  targetLibraryPath?: string;
  confirm: boolean;
  confirmVerification?: boolean;
}

export interface FinalCutProjectPublishPreparationRequest {
  sourceTransactionId: string;
  artifactPath: string;
  artifactDigest: string;
  targetLibraryPath?: string;
}

export interface FinalCutProjectPublishTargetBinding {
  projectId: string;
  sequenceId: string;
  libraryId?: string;
  eventId?: string;
  libraryPath?: string;
}

export interface FinalCutProjectPublishReadiness {
  available: boolean;
  targetBindingAvailable: boolean;
  reasons: Array<{ code: string; message: string }>;
}

export interface FinalCutHeadlessPublishSourceProof {
  targetLibraryUid: string;
  sourceMediaDigests: FinalCutPublishSourceMediaDigest[];
}
export type FinalCutProjectPublishJobState =
  | "awaiting-confirmation"
  | "awaiting-final-cut"
  | "awaiting-user"
  | "verification-pending"
  | "verified"
  | "failed";

export type FinalCutProjectPublishJobAction = "confirm" | "confirm-verification" | "retry" | "status" | "none";

export interface FinalCutProjectPublishJob {
  jobId: string;
  state: FinalCutProjectPublishJobState;
  assisted?: true;
  assistance?: {
    step: "save-reviewed-library";
    destination: NonNullable<FinalCutProjectPublishJob["handoff"]["newLibrary"]>;
    expiresAt: number;
  };
  nextAction: FinalCutProjectPublishJobAction;
  retryable: boolean;
  executionMode: "headed-only" | "background-capable";
  sourceTransactionId: string;
  sourcePath: string;
  sourceTarget: {
    kind: "artifact";
    artifactPath: string;
  };
  artifactDigest: string;
  targetLibraryPath?: string;
  projectName: string;
  sequenceName: string;
  confirmationRequired: boolean;
  requireEmptySession?: true;
  handoff: {
    automaticOpening?: true;
    newLibrary?: { path: string; eventName: string; projectName: string };
    mode: "headed-only" | "background-document-open";
    route: FinalCutProjectPublishRoute;
    backgroundSupported: boolean;
    reason: string;
  };
  reconciliation?: {
    outcome: "pre-dispatch-rejected" | "ambiguous-dispatch" | "acknowledged" | "verified-delivery";
    dispatchId?: string;
    nativeReservationId?: string;
    targetReservationId?: string;
    sender: "unknown" | "not-started" | "active-or-interrupted" | "sender-settled";
    receiver: "unproven";
    recoveryEligibility: "unavailable";
    missingEvidence: string[];
    safeNextActions: string[];
  };
  /** Dispatch acknowledgement alone does not prove a native project exists. */
  delivery?: FinalCutProjectPublishDelivery;
  /** Matching live target observation; this does not prove semantic readback. */
  observedTarget?: FinalCutProjectPublishTargetBinding;
  createdTarget?: FinalCutProjectPublishResult["createdTarget"];
  result?: FinalCutProjectPublishResult;
  error?: {
    code: string;
    message: string;
  };
  /** Retains an unacknowledged import attempt even if later verification fails differently. */
  dispatchError?: {
    code: string;
    message: string;
  };
}

export type FinalCutProjectPublishRoute = "background-document-open" | "headed-apple-event";

export function parseFinalCutProjectPublishRoute(
  value: string | undefined,
  backgroundDeliveryAvailable: boolean,
): FinalCutProjectPublishRoute {
  if (value === undefined || value === "") {
    return backgroundDeliveryAvailable ? "background-document-open" : "headed-apple-event";
  }
  if (value === "background-document-open" || value === "headed-apple-event") return value;
  throw new Error(`FRAMEKIT_FINAL_CUT_PUBLISH_ROUTE_INVALID: unsupported route ${value}`);
}

export interface ImportedProjectOpener {
  preflight(): Promise<void>;
  activate(): Promise<void>;
  assertForeground?(): Promise<void>;
  completeImport?(artifactPath: string, destination: string, observeOnly: boolean): Promise<boolean | "awaiting-user">;
  open(request: FinalCutProjectPublishTargetBinding & { projectName: string }, checkOwnership?: () => Promise<void>): Promise<void>;
}

export interface FinalCutProjectPublisherOptions {
  inspectPermissions?: () => Promise<{ automation?: boolean; accessibility?: boolean }>;
  inspectCatalog?: () => Promise<boolean | undefined>;
  projectOpener?: ImportedProjectOpener;
  requireEmptySession?: boolean;
  enabled?: boolean;
  /** Managed FCPXML path for legacy publishing; headless artifacts use request paths. */
  sourcePath?: string;
  /** Persists verified publish jobs so native target identity survives MCP restarts. */
  publishJobDirectory?: string;
  executor?: (script: string) => Promise<string>;
  liveState?: () => Promise<EditorLiveState>;
  /** Reads the exact created target from the requested native library after import. */
  targetBinding?: (
    targetLibraryPath: string | undefined,
    identity: { projectName: string; sequenceName: string; eventName?: string },
  ) => Promise<FinalCutProjectPublishTargetBinding>;
  /** Exports the active target through Final Cut for semantic verification. */
  readCanonicalSnapshot?: (
    targetBinding: FinalCutProjectPublishTargetBinding,
    identity: { projectName: string; sequenceName: string },
  ) => Promise<ProjectSnapshot>;
  /** Validates an approved headless rough-cut execution for external artifact paths. */
  headlessSourceVerifier?: (request: FinalCutProjectPublishPreparationRequest) => Promise<FinalCutHeadlessPublishSourceProof>;
  /** Opens the staged FCPXML through the native Workflow Extension bridge. */
  documentDelivery?: {
    deliverFcpxml(request: { artifactPath: string; targetLibraryLocation?: string; activates: boolean }): Promise<FinalCutFcpxmlDelivery>;
  };
  /** Selects the native delivery route before preview and user confirmation. */
  publishRoute?: FinalCutProjectPublishRoute;
  /** Stores publish jobs so verification can resume after an MCP restart. */
  publishJobsDirectory?: string;
  verificationTimeoutMs?: number;
  pollIntervalMs?: number;
  /** @deprecated Use pollIntervalMs. */
  waitMs?: number;
}

interface PublishJobRuntime {
  beforeLive: PublishBaseline;
  identity: { projectName: string; sequenceName: string };
  targetLibraryPath?: string;
  /** Logical UID from the source FCPXML; Final Cut assigns the native library ID on import. */
  targetLibraryUid?: string;
  importedPath?: string;
  importedDigest?: string;
  delivery?: FinalCutProjectPublishDelivery;
  observedTarget?: FinalCutProjectPublishTargetBinding;
  reservationPath?: string;
  reservationId?: string;
  importAttempted?: boolean;
  dispatch?: {
    jobId: string;
    dispatchId: string;
    nativeReservationId?: string;
    targetReservationId?: string;
    route: FinalCutProjectPublishRoute;
    artifactDigest: string;
    importedDigest: string;
    targetLibraryPath?: string;
    senderSettled: boolean;
  };
  expectedSnapshot?: ProjectSnapshot;
  sourceMediaDigests?: FinalCutPublishSourceMediaDigest[];
  approvedSourceMediaDigests?: FinalCutPublishSourceMediaDigest[];
}

export interface PersistedPublishJob {
  version: 1 | 2;
  job: FinalCutProjectPublishJob;
  runtime?: PublishJobRuntime;
}

class ImportTargetMismatch extends Error {}

class ImportOwnershipLost extends Error {
  constructor() { super("FINAL_CUT_IMPORT_BLOCKED: automatic import ownership or staged artifact changed"); }
}

class ManualSaveRequired extends Error {
  constructor() { super("FINAL_CUT_IMPORT_BLOCKED: cannot establish ownership of the Save panel"); }
}

interface DispatchCorrelation {
  dispatchId: string;
  nativeReservationId: string;
  ownsReservation?: () => Promise<boolean>;
}

/** Never persist a session's authority to act on a live Save panel. */
export function durablePublishJob(job: FinalCutProjectPublishJob): FinalCutProjectPublishJob {
  const snapshot = structuredClone(job);
  if (snapshot.state === "awaiting-user") {
    snapshot.state = "verification-pending";
    snapshot.nextAction = "status";
    delete snapshot.assistance;
  }
  // Older executors use the observed target as permission for pending readback.
  // Keep that binding in the live one-shot continuation until verification commits.
  if (snapshot.assisted && snapshot.state === "verification-pending") delete snapshot.observedTarget;
  return snapshot;
}

/** Imports a validated FCPXML artifact as a new Final Cut project. */
export class FinalCutProjectPublisher {
  private readonly inspectPermissions?: FinalCutProjectPublisherOptions["inspectPermissions"];
  private readonly inspectCatalog?: FinalCutProjectPublisherOptions["inspectCatalog"];
  private readonly revisions = new Map<string, string>();
  private readonly executing = new Set<string>();
  private readonly dispatchContext = new AsyncLocalStorage<{
    onDispatch: () => void;
    correlation?: DispatchCorrelation;
  }>();
  private readonly enabled: boolean;
  private readonly requireEmptySession: boolean;
  private readonly sourcePath?: string;
  private readonly publishJobDirectory?: string;
  private readonly executor: (script: string) => Promise<string>;
  private readonly projectOpener?: ImportedProjectOpener;
  private readonly liveState?: () => Promise<EditorLiveState>;
  private readonly targetBinding?: FinalCutProjectPublisherOptions["targetBinding"];
  private readonly readCanonicalSnapshot?: FinalCutProjectPublisherOptions["readCanonicalSnapshot"];
  private readonly headlessSourceVerifier?: FinalCutProjectPublisherOptions["headlessSourceVerifier"];
  private readonly documentDelivery?: FinalCutProjectPublisherOptions["documentDelivery"];
  private readonly publishRoute: FinalCutProjectPublishRoute;
  private readonly publishJobsDirectory?: string;
  private readonly verificationTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly publishJobs = new Map<string, FinalCutProjectPublishJob>();
  private readonly publishJobRuntime = new Map<string, PublishJobRuntime>();

  public constructor(options: FinalCutProjectPublisherOptions) {
    this.inspectPermissions = options.inspectPermissions;
    this.inspectCatalog = options.inspectCatalog;
    this.enabled = options.enabled ?? false;
    this.requireEmptySession = options.requireEmptySession === true;
    this.sourcePath = options.sourcePath;
    this.publishJobDirectory = options.publishJobDirectory;
    this.executor = options.executor ?? runAppleScript;
    this.liveState = options.liveState;
    this.projectOpener = options.projectOpener;
    this.targetBinding = options.targetBinding;
    this.readCanonicalSnapshot = options.readCanonicalSnapshot;
    this.headlessSourceVerifier = options.headlessSourceVerifier;
    this.documentDelivery = options.documentDelivery;
    this.publishRoute = options.publishRoute ?? (this.documentDelivery ? "background-document-open" : "headed-apple-event");
    this.publishJobsDirectory = options.publishJobsDirectory;
    this.verificationTimeoutMs = Math.max(0, options.verificationTimeoutMs ?? 15_000);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? options.waitMs ?? 100);
    this.loadPersistedPublishJobs();
  }

  public async trackNativeDispatch<T>(operation: () => Promise<T>, onDispatch: () => void,
    correlation?: DispatchCorrelation): Promise<T> {
    return this.dispatchContext.run({ onDispatch, correlation }, operation);
  }

  public isAvailable(): boolean {
    return this.inspectReadiness().available;
  }

  /** Describe configured handoff providers without querying or changing Final Cut. */
  public inspectReadiness(): FinalCutProjectPublishReadiness {
    const reasons: FinalCutProjectPublishReadiness["reasons"] = [];
    if (!this.enabled) {
      reasons.push({
        code: "FINAL_CUT_PUBLISH_DISABLED",
        message: "Final Cut project publishing is disabled",
      });
    }
    if (!this.liveState) {
      reasons.push({
        code: "FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE",
        message: "Live Final Cut project and sequence verification is unavailable",
      });
    }
    if (!this.targetBinding) {
      reasons.push({
        code: "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE",
        message: "No native provider can bind the imported artifact to a created target",
      });
    }
    if (!this.readCanonicalSnapshot) {
      reasons.push({
        code: "FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE",
        message: "Headed canonical timeline readback is unavailable",
      });
    }
    return {
      available: reasons.length === 0,
      targetBindingAvailable: Boolean(this.targetBinding),
      reasons,
    };
  }

  /** Read the baseline without preparing a job or asking for UI access. */
  public async inspectFreshProject() {
    const permissions = await this.inspectPermissions?.().catch(() => undefined);
    const catalog = permissions?.automation === true
      ? await this.inspectCatalog?.().catch(() => undefined) : undefined;
    let baseline: "active" | "empty" | "unknown" | "blocked" = "unknown";
    try {
      const live = await this.liveState?.();
      if (live?.project?.id.trim() && live.sequence?.id.trim()) {
        baseline = this.requireEmptySession ? "blocked" : "active";
      }
    } catch (error) {
      if (error instanceof NoActiveSequenceError) baseline = "empty";
    }
    return { ...permissions, catalog, baseline };
  }

  public executionMode(): "background-capable" | "headed-only" {
    // Dispatch may be background-capable, but native semantic readback uses
    // Final Cut's headed File > Export XML command.
    return "headed-only";
  }

  public async preparePublish(
    request: FinalCutProjectPublishPreparationRequest,
  ): Promise<FinalCutProjectPublishJob> {
    const validated = await this.readValidatedSource(request);
    const targetLibraryPath = await validateTargetLibraryPath(
      request.targetLibraryPath,
      Boolean(this.documentDelivery)
        || request.sourceTransactionId.startsWith("headless-rough-cut:"),
    );
    const newLibrary = this.projectOpener?.completeImport
      ? await reviewedImport(validated.source, targetLibraryPath) : undefined;
    const job: FinalCutProjectPublishJob = {
      jobId: `publish-job-${randomUUID()}`,
      state: "awaiting-confirmation",
      nextAction: "confirm",
      retryable: false,
      executionMode: "headed-only",
      sourceTransactionId: request.sourceTransactionId,
      sourcePath: request.artifactPath,
      sourceTarget: { kind: "artifact", artifactPath: request.artifactPath },
      artifactDigest: request.artifactDigest,
      ...(targetLibraryPath ? { targetLibraryPath } : {}),
      projectName: validated.identity.projectName,
      sequenceName: validated.identity.sequenceName,
      confirmationRequired: true,
      ...(this.requireEmptySession ? { requireEmptySession: true as const } : {}),
      handoff: {
        mode: this.publishRoute === "background-document-open" ? "background-document-open" : "headed-only",
        route: this.publishRoute,
        backgroundSupported: this.publishRoute === "background-document-open",
        ...(this.projectOpener ? { automaticOpening: true as const } : {}),
        ...(newLibrary ? { newLibrary } : {}),
        reason: publishHandoffReason(this.publishRoute) + (newLibrary
          ? ` Framekit will bring Final Cut Pro to the foreground, choose New and Save at ${newLibrary.path} if prompted, then automatically open ${newLibrary.projectName} in ${newLibrary.eventName} using Accessibility.`
          : this.projectOpener
          ? " After delivery Framekit will bring Final Cut Pro to the foreground and automatically open the uniquely matched project using Accessibility if needed." : ""),
      },
    };
    this.persistPublishJob(job);
    return clonePublishJob(job);
  }

  /** Production read-only checks before entering the native operation guard. */
  public async preflightPublishJob(jobId: string): Promise<void> {
    const job = this.getPublishJob(jobId);
    if (job.state !== "awaiting-confirmation" && job.state !== "awaiting-final-cut") return;
    if (!this.enabled || !this.liveState || !this.targetBinding || !this.readCanonicalSnapshot) {
      throw new Error("FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE: incomplete native publish providers");
    }
    if (Boolean(job.handoff.automaticOpening) !== Boolean(this.projectOpener)) {
      throw new Error("PUBLISH_PREVIEW_REQUIRED: automatic opening must match the reviewed handoff");
    }
    const validated = await this.readValidatedSource({
      sourceTransactionId: job.sourceTransactionId, artifactPath: job.sourcePath,
      artifactDigest: job.artifactDigest, targetLibraryPath: job.targetLibraryPath,
    });
    await this.checkImportReview(job, validated.source);
    await validateTargetLibraryPath(job.targetLibraryPath, Boolean(this.documentDelivery) || Boolean(this.projectOpener));
    const snapshot = await new FcpxmlDocumentAdapter(job.sourcePath, undefined, {
      allowMissingImmutableIdsForReadback: true,
    }).readProject();
    const media = await captureSourceMediaDigests(snapshot);
    if (validated.sourceProof) assertSourceMediaMatchesApproval(media, validated.sourceProof.sourceMediaDigests);
    await readPublishBaseline(this.liveState, job.targetLibraryPath, Boolean(job.requireEmptySession || this.requireEmptySession));
    await this.projectOpener?.preflight();
  }

  public getPublishJob(jobId: string): FinalCutProjectPublishJob {
    const job = this.publishJobs.get(jobId);
    if (!job) throw new Error(`PUBLISH_JOB_NOT_FOUND: unknown publish job ${jobId}`);
    return clonePublishJob(job);
  }

  public async loadPublishJob(jobId: string): Promise<FinalCutProjectPublishJob> {
    const current = this.publishJobs.get(jobId);
    if (current) {
      const snapshot = clonePublishJob(current);
      if (snapshot.state === "awaiting-user" && (!snapshot.assistance || Date.now() >= snapshot.assistance.expiresAt
        || !await this.ownsSaveTarget(snapshot))) {
        snapshot.state = "verification-pending";
        snapshot.nextAction = "status";
        delete snapshot.assistance;
      }
      return snapshot;
    }
    if (!this.publishJobDirectory) {
      throw new Error(`PUBLISH_JOB_NOT_FOUND: unknown publish job ${jobId}`);
    }

    let persisted: unknown;
    try {
      persisted = JSON.parse(await readFile(this.publishJobPath(jobId), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`PUBLISH_JOB_NOT_FOUND: unknown publish job ${jobId}`);
      }
      throw new Error(`PUBLISH_JOB_STATE_INVALID: could not read verified publish job ${jobId}`);
    }

    if (!isVerifiedPublishJob(persisted, jobId)) {
      throw new Error(`PUBLISH_JOB_STATE_INVALID: verified publish job ${jobId} has incomplete target proof`);
    }
    const job = clonePublishJob(persisted);
    this.publishJobs.set(jobId, job);
    return clonePublishJob(job);
  }

  /** Revalidate a persisted native target against the live catalog and active project. */
  public async verifyCreatedTarget(jobId: string): Promise<FinalCutProjectPublishResult["createdTarget"]> {
    const job = await this.loadPublishJob(jobId);
    const createdTarget = job.result?.createdTarget;
    if (job.state !== "verified" || !job.result?.verified || !createdTarget) {
      throw new Error(`FINAL_CUT_PUBLISH_TARGET_UNVERIFIED: publish job ${jobId} has no verified native target`);
    }
    const libraryPath = job.targetLibraryPath ?? createdTarget.libraryPath;
    if (!libraryPath || !createdTarget.libraryId || !createdTarget.eventId || !this.targetBinding) {
      throw new Error(`FINAL_CUT_PUBLISH_TARGET_REBIND_UNAVAILABLE: publish job ${jobId} has no live library binding provider`);
    }
    if (!this.liveState) {
      throw new Error(`FINAL_CUT_PUBLISH_TARGET_REBIND_UNAVAILABLE: publish job ${jobId} has no live active-target provider`);
    }
    const observed = await this.targetBinding(libraryPath, {
      projectName: createdTarget.projectName,
      sequenceName: createdTarget.sequenceName ?? job.sequenceName,
    });
    if (observed.projectId !== createdTarget.projectId
      || observed.sequenceId !== createdTarget.sequenceId
      || observed.libraryId !== createdTarget.libraryId
      || observed.eventId !== createdTarget.eventId
      || !observed.libraryPath
      || normalizeLibraryPath(libraryPath) !== normalizeLibraryPath(observed.libraryPath)) {
      throw new Error(
        `FINAL_CUT_PUBLISH_TARGET_REBIND_MISMATCH: catalog target ${observed.libraryId}/${observed.eventId}/${observed.projectId}/${observed.sequenceId} does not match persisted ${createdTarget.libraryId}/${createdTarget.eventId}/${createdTarget.projectId}/${createdTarget.sequenceId}`,
      );
    }
    const live = await readLiveState(this.liveState, "after publisher restart");
    if (live.project?.id !== createdTarget.projectId
      || live.project?.name !== createdTarget.projectName
      || live.sequence?.id !== createdTarget.sequenceId
      || live.sequence?.name !== createdTarget.sequenceName) {
      throw new Error(
        `FINAL_CUT_PUBLISH_TARGET_REBIND_MISMATCH: active target ${live.project?.id ?? "<unavailable>"}/${live.sequence?.id ?? "<unavailable>"} does not match persisted ${createdTarget.projectId}/${createdTarget.sequenceId}`,
      );
    }
    return structuredClone(createdTarget);
  }

  public async executePublishJob(
    jobId: string,
    confirm: boolean,
    confirmVerification = false,
  ): Promise<FinalCutProjectPublishJob> {
    return this.executePublishJobInternal(jobId, confirm, confirmVerification, false);
  }

  /** Resume readback only; a prepared or retryable job must never be dispatched here. */
  public async verifyPublishJob(jobId: string, correlation?: DispatchCorrelation): Promise<FinalCutProjectPublishJob> {
    if (correlation) {
      return this.trackNativeDispatch(() => this.executePublishJobInternal(jobId, true, true, true),
        () => { throw new Error("PUBLISH_DISPATCH_FORBIDDEN"); }, correlation);
    }
    return this.executePublishJobInternal(jobId, true, true, true);
  }

  /** A separate approval permits opening after Save, never a new import. */
  public async verifyAssistedSave(jobId: string, correlation: DispatchCorrelation): Promise<FinalCutProjectPublishJob> {
    const job = this.getPublishJob(jobId);
    if (job.state !== "awaiting-user" || this.executing.has(jobId)) throw new Error("PUBLISH_ASSISTANCE_UNAVAILABLE");
    this.executing.add(jobId);
    try {
      return await this.trackNativeDispatch(() => this.continueAssistedSave(job),
        () => { throw new Error("PUBLISH_DISPATCH_FORBIDDEN"); }, correlation);
    } finally {
      this.executing.delete(jobId);
    }
  }

  private async executePublishJobInternal(
    jobId: string,
    confirm: boolean,
    confirmVerification: boolean,
    verificationOnly: boolean,
  ): Promise<FinalCutProjectPublishJob> {
    if (this.executing.has(jobId)) throw new Error("PUBLISH_JOB_CHANGED: job is already executing");
    this.executing.add(jobId);
    try {
      return await this.runPublishJob(jobId, confirm, confirmVerification, verificationOnly);
    } finally {
      this.executing.delete(jobId);
    }
  }

  private async runPublishJob(jobId: string, confirm: boolean, confirmVerification: boolean, verificationOnly: boolean) {
    const storedJob = this.publishJobs.get(jobId) ?? await this.loadPublishJob(jobId);
    const job = clonePublishJob(storedJob);
    if (job.state === "verified") return clonePublishJob(job);
    if (verificationOnly && job.state !== "verification-pending") {
      throw new Error("PUBLISH_VERIFICATION_ONLY_UNAVAILABLE: job is not awaiting verification; no import was attempted");
    }
    if (job.state === "awaiting-user") {
      throw new Error("PUBLISH_ASSISTANCE_REQUIRED: separate opening approval is required");
    }
    if (job.state === "failed" && !job.retryable) return clonePublishJob(job);
    if (!confirm) throw new Error("PUBLISH_CONFIRMATION_REQUIRED: set confirm=true to create a new Final Cut project");

    // Once a dispatch may have occurred, unavailable providers must never
    // transition the job back to a state that can dispatch again.
    if (job.state === "verification-pending") {
      if (job.assisted || (job.handoff.automaticOpening && job.delivery && !job.observedTarget)) {
        // Assisted readback belongs exclusively to the original one-shot continuation.
        // An acknowledged delivery alone cannot establish what was opened.
        job.nextAction = "status";
        job.retryable = false;
        return clonePublishJob(job);
      }
      const pending = this.publishJobRuntime.get(jobId);
      if (!pending?.importAttempted || !pending.expectedSnapshot || !pending.sourceMediaDigests) {
        job.nextAction = "status";
        job.retryable = false;
        job.error = { code: "PUBLISH_EVIDENCE_UNAVAILABLE", message: "Missing dispatch marker or readback inputs. Inspect the job and retain the reservation." };
        return job;
      }
      if (!confirmVerification) {
        job.nextAction = "confirm-verification";
        job.retryable = false;
        this.persistPublishJob(job);
        return clonePublishJob(job);
      }
      if (!this.enabled || !this.liveState || !this.targetBinding || !this.readCanonicalSnapshot) {
        job.nextAction = "retry";
        job.retryable = true;
        job.error = {
          code: "FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE",
          message: "Verification is unavailable; retain this job and resume verification without dispatching again",
        };
        this.persistPublishJob(job);
        return clonePublishJob(job);
      }
      return this.resumePublishVerification(job, this.automaticOwnershipCheck(job));
    }

    if (!this.enabled) {
      job.state = "awaiting-final-cut";
      job.nextAction = "retry";
      job.retryable = true;
      job.error = {
        code: "CAPABILITY_UNAVAILABLE",
        message: "Final Cut project publishing is unavailable; bring Final Cut Pro to the front and retry this job",
      };
      this.persistPublishJob(job);
      return clonePublishJob(job);
    }

    if (!this.liveState) return this.markAwaitingFinalCut(
      job,
      "FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE",
      "Final Cut project state verification is unavailable; retry this job when the live provider is ready",
    );

    if (!this.readCanonicalSnapshot) {
      return this.markFailed(job, new Error("FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE: headed canonical timeline readback is not configured; no import was attempted"));
    }

    let validated: Awaited<ReturnType<FinalCutProjectPublisher["readValidatedSource"]>>;
    try {
      validated = await this.readValidatedSource({
        sourceTransactionId: job.sourceTransactionId,
        artifactPath: job.sourcePath,
        artifactDigest: job.artifactDigest,
        ...(job.targetLibraryPath ? { targetLibraryPath: job.targetLibraryPath } : {}),
      });
      await validateTargetLibraryPath(
        job.targetLibraryPath,
        Boolean(this.documentDelivery) || job.sourceTransactionId.startsWith("headless-rough-cut:"),
      );
    } catch (error) {
      return this.markFailed(job, error);
    }

    if (!this.targetBinding) {
      return this.markFailed(job, new Error("FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE: no native provider can bind the imported artifact to a created target; no import was attempted"));
    }

    let beforeLive: PublishBaseline;
    try {
      beforeLive = await readPublishBaseline(this.liveState, job.targetLibraryPath, job.requireEmptySession || this.requireEmptySession);
      await this.checkImportReview(job, validated.source);
    } catch (error) {
      const normalized = publishError(error);
      return this.markAwaitingFinalCut(job, normalized.code, normalized.message);
    }

    const runtime: PublishJobRuntime = {
      beforeLive,
      identity: { ...validated.identity, ...(job.handoff.newLibrary ? { eventName: job.handoff.newLibrary.eventName } : {}) },
      ...(job.targetLibraryPath ? { targetLibraryPath: job.targetLibraryPath } : {}),
      ...(validated.sourceProof ? { targetLibraryUid: validated.sourceProof.targetLibraryUid } : {}),
      ...(validated.sourceProof ? { approvedSourceMediaDigests: structuredClone(validated.sourceProof.sourceMediaDigests) } : {}),
    };
    const previousRuntime = this.publishJobRuntime.get(job.jobId);
    this.publishJobRuntime.set(job.jobId, runtime);
    job.state = "verification-pending";
    job.nextAction = "status";
    job.retryable = false;
    try {
      this.persistPublishJob(job);
    } catch (error) {
      if (previousRuntime) this.publishJobRuntime.set(job.jobId, previousRuntime);
      else this.publishJobRuntime.delete(job.jobId);
      throw error;
    }
    try {
      const result = await this.importAndVerify(
        {
          sourceTransactionId: job.sourceTransactionId,
          artifactPath: job.sourcePath,
          artifactDigest: job.artifactDigest,
          ...(job.targetLibraryPath ? { targetLibraryPath: job.targetLibraryPath } : {}),
          confirm: true,
        },
        validated.source,
        runtime.identity,
        beforeLive,
        runtime,
        job,
      );
      if (!result) {
        job.state = "verification-pending";
        job.nextAction = "confirm-verification";
        job.retryable = false;
        delete job.error;
        this.persistPublishJob(job);
        return clonePublishJob(job);
      }
      return this.markVerified(job, result);
    } catch (error) {
      const normalized = publishError(error);
      if (!runtime.importAttempted && normalized.code === "PUBLISH_TARGET_LIBRARY_RESERVED") return this.markFailed(job, error);
      if (!runtime.importAttempted) {
        await releaseTargetLibraryReservation(runtime);
        return this.markAwaitingFinalCut(job, normalized.code, normalized.message);
      }
      job.state = "verification-pending";
      if (error instanceof ManualSaveRequired && job.handoff.newLibrary && runtime.delivery
        && runtime.dispatch?.nativeReservationId && runtime.dispatch.senderSettled
        && await this.ownsSaveTarget(job) && await this.dispatchContext.getStore()?.correlation?.ownsReservation?.()) {
        job.assisted = true;
        job.state = "awaiting-user";
        job.assistance = { step: "save-reviewed-library", destination: job.handoff.newLibrary, expiresAt: Date.now() + 300_000 };
        job.nextAction = "confirm-verification";
        job.retryable = false;
        this.persistPublishJob(job);
        return clonePublishJob(job);
      }
      // Once delivery is acknowledged, opening errors never authorize another import.
      job.nextAction = runtime.delivery ? "status" : "retry";
      job.retryable = !runtime.delivery;
      if (!runtime.delivery) job.dispatchError = structuredClone(normalized);
      job.error = normalized;
      this.persistPublishJob(job);
      return clonePublishJob(job);
    }
  }

  public async publishNewProject(request: FinalCutProjectPublishRequest): Promise<FinalCutProjectPublishResult> {
    if (!this.enabled) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing is disabled; configure FRAMEKIT_EDITOR=final-cut-live and FRAMEKIT_FCPXML_PATH, and ensure Final Cut is reachable through FRAMEKIT_FINAL_CUT_SOCKET");
    if (!request.confirm) throw new Error("PUBLISH_CONFIRMATION_REQUIRED: set confirm=true to create a new Final Cut project");
    if (!request.confirmVerification) throw new Error("PUBLISH_VERIFICATION_CONFIRMATION_REQUIRED: separately confirm headed semantic readback before direct publish");
    if (request.sourceTransactionId.startsWith("headless-rough-cut:")) {
      throw new Error("HEADLESS_ROUGH_CUT_PUBLISH_JOB_REQUIRED: use artifact.publish.preview and artifact.publish.execute to preserve the approved target binding");
    }
    if (!this.readCanonicalSnapshot) {
      throw new Error("FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE: headed canonical timeline readback is not configured; no import was attempted");
    }
    const { source, identity } = await this.readValidatedSource(request);
    if (!this.liveState) {
      throw new Error("FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE: live project and sequence state is required");
    }
    if (!this.targetBinding) {
      throw new Error("FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE: no native provider can bind the imported artifact to a created target; no import was attempted");
    }
    const targetLibraryPath = await validateTargetLibraryPath(
      request.targetLibraryPath,
      Boolean(this.documentDelivery) || request.sourceTransactionId.startsWith("headless-rough-cut:"),
    );
    const beforeLive = await readPublishBaseline(this.liveState, targetLibraryPath, this.requireEmptySession);
    const runtime: PublishJobRuntime = {
      beforeLive,
      identity,
      ...(targetLibraryPath ? { targetLibraryPath } : {}),
    };
    const job: FinalCutProjectPublishJob = {
      jobId: `publish-job-${randomUUID()}`,
      state: "verification-pending",
      nextAction: "retry",
      retryable: true,
      executionMode: "headed-only",
      sourceTransactionId: request.sourceTransactionId,
      sourcePath: this.sourcePath ?? request.artifactPath,
      sourceTarget: { kind: "artifact", artifactPath: this.sourcePath ?? request.artifactPath },
      artifactDigest: request.artifactDigest,
      ...(targetLibraryPath ? { targetLibraryPath } : {}),
      projectName: identity.projectName,
      sequenceName: identity.sequenceName,
      confirmationRequired: false,
      handoff: {
        mode: "headed-only",
        route: this.publishRoute,
        backgroundSupported: false,
        reason: "A direct publish may have reached Final Cut; verify this job before another import so its target reservation remains protected.",
      },
    };
    this.publishJobRuntime.set(job.jobId, runtime);
    try {
      const result = await this.importAndVerify({ ...request, ...(targetLibraryPath ? { targetLibraryPath } : {}) },
        source, identity, beforeLive, runtime, job);
      if (!result) throw new Error("FINAL_CUT_PUBLISH_VERIFICATION_PENDING: separate verification is required");
      const verified = await this.markVerified(job, result);
      if (!verified.result) throw new Error(verified.error?.message);
      return verified.result;
    } catch (error) {
      if (!runtime.importAttempted) {
        if (this.publishJobs.has(job.jobId)) this.markFailed(job, error);
        else this.publishJobRuntime.delete(job.jobId);
        throw error;
      }
      const normalized = publishError(error);
      job.error = normalized;
      if (!runtime.delivery) job.dispatchError = structuredClone(normalized);
      this.persistPublishJob(job);
      throw new Error(`FINAL_CUT_PUBLISH_VERIFICATION_PENDING: publish job ${job.jobId} retained the target reservation; inspect with artifact.publish.status and resume with artifact.publish.execute (${normalized.message})`);
    }
  }

  private async readValidatedSource(
    request: FinalCutProjectPublishPreparationRequest,
  ): Promise<{
    source: string;
    identity: { projectName: string; sequenceName: string };
    sourceProof?: FinalCutHeadlessPublishSourceProof;
  }> {
    if (!request.sourceTransactionId.trim()) throw new Error("INVALID_PUBLISH_REQUEST: sourceTransactionId is required");
    if (!request.artifactDigest.trim()) throw new Error("INVALID_PUBLISH_REQUEST: artifactDigest is required");
    let sourceProof: FinalCutHeadlessPublishSourceProof | undefined;
    if (request.sourceTransactionId.startsWith("headless-rough-cut:")) {
      if (!this.headlessSourceVerifier) {
        throw new Error("HEADLESS_ROUGH_CUT_VERIFICATION_UNAVAILABLE: no approved headless source verifier is configured");
      }
      sourceProof = await this.headlessSourceVerifier(request);
      if (!sourceProof.targetLibraryUid.trim()) {
        throw new Error("HEADLESS_ROUGH_CUT_TARGET_INVALID: approved FCPXML has no explicit target library identity");
      }
      validateApprovedSourceMediaDigests(sourceProof.sourceMediaDigests);
    } else if (!this.sourcePath) {
      throw new Error("PUBLISH_SOURCE_UNAVAILABLE: a managed FCPXML path is required for non-headless publishing");
    } else if (request.artifactPath !== this.sourcePath) {
      throw new Error(`PUBLISH_TARGET_MISMATCH: requested artifact ${request.artifactPath} is not managed by this publisher`);
    }
    const source = await readFile(request.artifactPath, "utf8");
    if (hash(source) !== request.artifactDigest) {
      throw new Error(sourceProof
        ? "HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED: approved FCPXML changed after execution verification"
        : "PUBLISH_SOURCE_CHANGED: managed FCPXML artifact changed after transaction verification");
    }
    if (!source.includes("<fcpxml") || !source.includes("<project")) {
      throw new Error("FINAL_CUT_PUBLISH_VALIDATION_FAILED: source is not a valid FCPXML project artifact");
    }
    return {
      source,
      identity: projectIdentityFromXml(source),
      ...(sourceProof ? { sourceProof } : {}),
    };
  }

  private async checkImportReview(job: FinalCutProjectPublishJob, source: string): Promise<void> {
    const approved = job.handoff.newLibrary;
    const current = this.projectOpener?.completeImport ? await reviewedImport(source, job.targetLibraryPath) : undefined;
    if (approved?.path !== current?.path || approved?.eventName !== current?.eventName
      || approved?.projectName !== current?.projectName || (current && !job.handoff.automaticOpening)) {
      throw new Error("PUBLISH_PREVIEW_REQUIRED: review the new library, event and project again");
    }
  }

  private async openDeliveredProject(
    path: string, identity: { projectName: string; sequenceName: string },
    before: PublishBaseline, opener: ImportedProjectOpener, artifact: string, approvedPath?: string,
    checkOwnership?: () => Promise<void>,
    alreadySaved = false,
  ): Promise<FinalCutProjectPublishTargetBinding> {
    if (!opener.completeImport) await opener.activate();
    let saved = alreadySaved;
    const deadline = Date.now() + this.verificationTimeoutMs;
    let bound: FinalCutProjectPublishTargetBinding;
    for (;;) {
      if (opener.completeImport && approvedPath) {
        await checkOwnership?.();
        const result = await opener.completeImport(artifact, approvedPath, saved);
        if (result === "awaiting-user") {
          if (saved) throw new Error("FINAL_CUT_IMPORT_BLOCKED: unexpected dialog during observation");
          throw new ManualSaveRequired();
        }
        saved = result || saved;
      }
      await checkOwnership?.();
      try {
        bound = await this.targetBinding!(path, identity);
        break;
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith("FINAL_CUT_PUBLISH_TARGET_PENDING:"))
          || Date.now() >= deadline) throw error;
        await delay(this.pollIntervalMs);
      }
    }
    if (!bound.libraryPath || normalizeLibraryPath(bound.libraryPath) !== normalizeLibraryPath(path)
      || !bound.eventId?.trim() || !bound.libraryId?.trim() || !bound.projectId.trim() || !bound.sequenceId.trim()
      || bound.projectId === before.project?.id || bound.sequenceId === before.sequence?.id) {
      throw new Error("FINAL_CUT_PUBLISH_TARGET_MISMATCH: missing or conflicting imported project identity");
    }
    let opened = false;
    for (;;) {
      await checkOwnership?.();
      const live = await readPublishBaseline(this.liveState!, path, false);
      if (live.project && live.sequence && isImportedProject(live, identity, before, bound)) {
        return bound;
      }
      if (live.project?.id !== before.project?.id || live.sequence?.id !== before.sequence?.id) {
        throw new Error("FINAL_CUT_PUBLISH_TARGET_MISMATCH: unexpected active timeline during opening");
      }
      if (!opened) {
        await checkOwnership?.();
        await opener.open({ ...bound, projectName: identity.projectName }, checkOwnership);
        opened = true;
        continue;
      }
      if (Date.now() >= deadline) throw new Error("FINAL_CUT_PUBLISH_OPEN_TIMEOUT: imported timeline did not become active");
      await delay(this.pollIntervalMs);
    }
  }

  private async importAndVerify(
    request: FinalCutProjectPublishRequest,
    source: string,
    identity: { projectName: string; sequenceName: string },
    beforeLive: PublishBaseline,
    runtime?: PublishJobRuntime,
    publishJob?: FinalCutProjectPublishJob,
  ): Promise<FinalCutProjectPublishResult | undefined> {
    if (!this.liveState) throw new Error("FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE: live project and sequence state is required");
    if (!this.targetBinding) throw new Error("FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE: no native provider can bind the imported artifact to a created target; no import was attempted");
    if (!this.readCanonicalSnapshot) throw new Error("FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE: headed canonical timeline readback is not configured; no import was attempted");
    const route = publishJob?.handoff.route ?? this.publishRoute;
    const targetLibraryPath = await validateTargetLibraryPath(
      request.targetLibraryPath,
      Boolean(this.documentDelivery) || request.sourceTransactionId.startsWith("headless-rough-cut:"),
    );
    const expectedSnapshot = await new FcpxmlDocumentAdapter(request.artifactPath, undefined, {
      allowMissingImmutableIdsForReadback: true,
    }).readProject();
    const sourceMediaDigests = await captureSourceMediaDigests(expectedSnapshot);
    if (runtime?.approvedSourceMediaDigests) {
      assertSourceMediaMatchesApproval(sourceMediaDigests, runtime.approvedSourceMediaDigests);
    }
    if (hash(await readFile(request.artifactPath, "utf8")) !== request.artifactDigest) {
      throw new Error("PUBLISH_SOURCE_CHANGED: managed FCPXML artifact changed before import");
    }
    if (runtime) {
      runtime.expectedSnapshot = structuredClone(expectedSnapshot);
      runtime.sourceMediaDigests = structuredClone(sourceMediaDigests);
    }
    const directory = await mkdtemp(join(tmpdir(), "framekit-finalcut-publish-"));
    const reviewed = publishJob?.handoff.newLibrary;
    const importedPath = join(directory, reviewed ? `Framekit-${randomUUID()}.fcpxml` : basename(request.artifactPath));
    if (runtime) runtime.importedPath = importedPath;
    const importedSource = targetLibraryPath && !reviewed ? withLibraryLocationImportOption(source, targetLibraryPath) : source;
    const importedDigest = hash(importedSource);
    if (runtime) runtime.importedDigest = importedDigest;
    let delivery: FinalCutProjectPublishDelivery | undefined;
    let completed = false;
    try {
      await writeFile(importedPath, importedSource, "utf8");
      await validateTargetLibraryPath(targetLibraryPath, Boolean(this.documentDelivery));
      const reservation = targetLibraryPath ? await reserveTargetLibraryPath(targetLibraryPath) : undefined;
      if (runtime && reservation) {
        runtime.reservationPath = reservation.path;
        runtime.reservationId = reservation.id;
      }
      if (publishJob?.requireEmptySession || this.requireEmptySession) {
        await readPublishBaseline(this.liveState, targetLibraryPath, true);
      }
      await validateTargetLibraryPath(targetLibraryPath, Boolean(this.documentDelivery));
      if (reviewed && publishJob) {
        await this.checkImportReview(publishJob, source);
        const opener = this.projectOpener!;
        if (opener.assertForeground) await opener.activate();
        await opener.preflight();
        if (opener.assertForeground) {
          await assertSourceMediaUnchanged(sourceMediaDigests);
          await opener.assertForeground();
        }
        await validateTargetLibraryPath(reviewed.path, true);
        if (hash(await readFile(importedPath, "utf8")) !== request.artifactDigest) {
          throw new Error("PUBLISH_SOURCE_CHANGED: staged XML differs from the approved artifact");
        }
        if (opener.assertForeground) {
          const current = await readPublishBaseline(this.liveState, targetLibraryPath, false);
          if (current.project?.id !== beforeLive.project?.id || current.sequence?.id !== beforeLive.sequence?.id) {
            throw new Error("PUBLISH_BASELINE_MISMATCH: active timeline changed during activation");
          }
        }
      }
      if (route === "headed-apple-event") {
        this.persistImportAttemptBeforeDispatch(publishJob, runtime);
        try {
          await this.executor(importXmlScript(importedPath));
        } finally {
          if (runtime?.dispatch) runtime.dispatch.senderSettled = true;
        }
        delivery = {
          status: "dispatched",
          route: "headed-apple-event",
          requestedActivates: true,
          activation: "activated",
          ui: "displayed",
          target: targetLibraryPath
            ? { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" }
            : { guarantee: "unavailable" },
        };
      } else if (this.documentDelivery) {
        this.persistImportAttemptBeforeDispatch(publishJob, runtime);
        let dispatched: FinalCutFcpxmlDelivery;
        try {
          dispatched = await this.documentDelivery.deliverFcpxml({
            artifactPath: importedPath,
            ...(targetLibraryPath ? { targetLibraryLocation: targetLibraryPath } : {}),
            activates: false,
          });
        } finally {
          if (runtime?.dispatch) runtime.dispatch.senderSettled = true;
        }
        if (runtime && dispatched.status !== "dispatched" && dispatched.attempted === false && dispatched.imported === false) {
          delete runtime.dispatch;
          runtime.importAttempted = false;
          this.persistRuntimeForJob(publishJob, runtime);
        }
        if (dispatched.status !== "dispatched") {
          const error = dispatched.error ?? {
            code: "FINAL_CUT_DELIVERY_USER_INTERACTION_REQUIRED",
            message: "Final Cut did not accept the background document-open request",
          };
          throw new Error(`${error.code}: ${error.message}`);
        }
        delivery = {
          status: "dispatched",
          route: dispatched.route,
          requestedActivates: dispatched.requestedActivates,
          activation: dispatched.activation,
          ui: dispatched.ui,
          target: dispatched.target,
        };
      } else {
        throw new Error("FINAL_CUT_DELIVERY_UNAVAILABLE: selected background document-open route is not configured; no import was attempted");
      }
      if (runtime) runtime.delivery = delivery;
      if (publishJob) publishJob.delivery = structuredClone(delivery);
      this.persistRuntimeForJob(publishJob, runtime);
      if (publishJob?.handoff.automaticOpening && this.projectOpener && targetLibraryPath) {
        const checkOwnership = this.automaticOwnershipCheck(publishJob);
        const opened = await this.openDeliveredProject(targetLibraryPath, identity, beforeLive,
          this.projectOpener, importedPath, reviewed?.path, checkOwnership);
        // A catalog match or a successful open request cannot establish continuing ownership.
        await checkOwnership?.();
        publishJob.observedTarget = structuredClone(opened);
        // A later focus loss must not erase the uniquely matched active timeline.
        this.persistPublishJob(publishJob);
        await this.projectOpener.assertForeground?.();
      }
      if (!request.confirmVerification) return undefined;
      const verifiedTarget = await waitForImportedProject(
        this.liveState,
        async (targetPath, targetIdentity) => {
          return this.targetBinding!(targetPath, targetIdentity);
        },
        targetLibraryPath,
        identity,
        beforeLive,
        this.verificationTimeoutMs,
        this.pollIntervalMs,
      );
      if (publishJob) {
        publishJob.observedTarget = structuredClone(verifiedTarget.targetBinding);
        this.persistPublishJob(publishJob);
      }
      await assertSourceMediaUnchanged(sourceMediaDigests);
      const semanticReadback = await this.readAndVerifyCanonicalTarget(
        expectedSnapshot,
        sourceMediaDigests,
        verifiedTarget.targetBinding,
        identity,
      );
      const result = publishResult(
        request,
        importedPath,
        importedDigest,
        identity,
        beforeLive,
        verifiedTarget.live,
        verifiedTarget.targetBinding,
        delivery,
        semanticReadback,
        sourceMediaDigests,
      );
      completed = true;
      return result;
    } catch (error) {
      if (!runtime?.importAttempted) {
        if (runtime) await releaseTargetLibraryReservation(runtime);
      }
      throw error;
    } finally {
      if (completed || !runtime?.importAttempted) await rm(directory, { recursive: true, force: true });
    }
  }

  private automaticOwnershipCheck(job: FinalCutProjectPublishJob) {
    if (!job.handoff.newLibrary) return;
    const correlation = this.dispatchContext.getStore()?.correlation;
    return async () => {
      const dispatch = this.publishJobRuntime.get(job.jobId)?.dispatch;
      if (!dispatch || dispatch.jobId !== job.jobId || !await this.ownsSaveTarget(job)
        || dispatch.nativeReservationId !== correlation?.nativeReservationId
        || (correlation && (dispatch.dispatchId !== correlation.dispatchId
          || !await correlation.ownsReservation?.().catch(() => false)))) {
        throw new ImportOwnershipLost();
      }
    };
  }

  private async ownsSaveTarget(job: FinalCutProjectPublishJob): Promise<boolean> {
    const runtime = this.publishJobRuntime.get(job.jobId);
    const dispatch = runtime?.dispatch;
    const approval = job.handoff.newLibrary;
    if (!runtime?.reservationPath || !runtime.importedPath || !runtime.targetLibraryPath
      || !dispatch?.targetReservationId || !approval) return false;
    try {
      const handle = await open(runtime.reservationPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 16384) return false;
        const lock = JSON.parse(await handle.readFile("utf8"));
        return lock.phase === "dispatch-attempted" && lock.jobId === job.jobId
          && lock.dispatchId === dispatch.dispatchId && lock.reservationId === dispatch.targetReservationId
          && lock.targetLibraryPath === approval.path
          && join(await realpath(dirname(runtime.targetLibraryPath)), basename(runtime.targetLibraryPath)) === approval.path
          && hash(await readFile(runtime.importedPath, "utf8")) === job.artifactDigest;
      } finally { await handle.close(); }
    } catch { return false; }
  }

  private async continueAssistedSave(job: FinalCutProjectPublishJob): Promise<FinalCutProjectPublishJob> {
    const runtime = this.publishJobRuntime.get(job.jobId);
    const dispatch = runtime?.dispatch;
    const correlation = this.dispatchContext.getStore()?.correlation;
    const approval = job.handoff.newLibrary;
    const assistance = job.assistance;
    if (!this.enabled || !this.projectOpener?.completeImport || !this.liveState || !this.targetBinding
      || !this.readCanonicalSnapshot || !runtime?.delivery || !runtime.importAttempted || !runtime.expectedSnapshot
      || !runtime.sourceMediaDigests || !runtime.targetLibraryPath || !runtime.importedPath || !runtime.reservationPath
      || !dispatch?.senderSettled || !approval || !assistance || !isDeepStrictEqual(assistance.destination, approval)
      || !correlation?.ownsReservation || correlation.dispatchId !== dispatch.dispatchId
      || correlation.nativeReservationId !== dispatch.nativeReservationId || dispatch.jobId !== job.jobId) {
      throw new Error("FINAL_CUT_IMPORT_BLOCKED: cannot prove assisted import ownership");
    }
    const staged = runtime.importedPath;
    const checkOwnership = async () => {
      if (!await this.ownsSaveTarget(job) || !await correlation.ownsReservation!() || Date.now() >= assistance.expiresAt) {
        throw new Error("FINAL_CUT_IMPORT_BLOCKED: assisted import expired or ownership changed");
      }
    };
    await checkOwnership();
    // Refused callers cannot spend another session's one-shot authority.
    delete job.assistance;
    job.state = "verification-pending";
    job.nextAction = "status";
    try {
      this.persistPublishJob(job);
      await assertSourceMediaUnchanged(runtime.sourceMediaDigests);
      job.observedTarget = await this.openDeliveredProject(runtime.targetLibraryPath, runtime.identity, runtime.beforeLive,
        this.projectOpener, staged, approval.path, checkOwnership, true);
      await checkOwnership();
      this.persistPublishJob(job);
    } catch (error) {
      job.error = publishError(error);
      return this.retainInspectionOnly(job);
    }
    return this.resumePublishVerification(job, checkOwnership);
  }

  private async resumePublishVerification(job: FinalCutProjectPublishJob, checkOwnership?: () => Promise<void>): Promise<FinalCutProjectPublishJob> {
    const runtime = this.publishJobRuntime.get(job.jobId);
    if (!runtime || !this.liveState) {
      return this.markAwaitingFinalCut(
        job,
        "FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE",
        "Final Cut project state verification is unavailable; retry this job when the live provider is ready",
      );
    }
    if (!this.targetBinding) {
      return this.markFailed(job, new Error("FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE: no native provider can bind the imported artifact to a created target; no publish success was reported"));
    }
    if (!this.readCanonicalSnapshot || !runtime.expectedSnapshot || !runtime.sourceMediaDigests) {
      return this.markFailed(job, new Error("FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE: retained canonical readback evidence is missing; no publish success was reported"));
    }
    try {
      const verifiedTarget = await waitForImportedProject(
        this.liveState,
        (targetPath, identity) => this.targetBinding!(targetPath, identity),
        runtime.targetLibraryPath,
        runtime.identity,
        runtime.beforeLive,
        this.verificationTimeoutMs,
        this.pollIntervalMs,
        checkOwnership,
        job.handoff.newLibrary ? job.observedTarget : undefined,
      );
      await checkOwnership?.();
      const opened = job.observedTarget;
      const current = verifiedTarget.targetBinding;
      if (job.handoff.automaticOpening && (!opened || !opened.libraryPath || !current.libraryPath
        || normalizeLibraryPath(opened.libraryPath) !== normalizeLibraryPath(current.libraryPath)
        || opened.libraryId !== current.libraryId || opened.eventId !== current.eventId
        || opened.projectId !== current.projectId || opened.sequenceId !== current.sequenceId)) {
        throw new Error("FINAL_CUT_PUBLISH_TARGET_MISMATCH: cannot verify the same automatically opened target");
      }
      if (job.observedTarget && !isDeepStrictEqual(job.observedTarget, verifiedTarget.targetBinding)) {
        throw new Error("PUBLISH_OBSERVED_TARGET_CHANGED: retained destination differs from live identity. Keep the reservation.");
      }
      job.observedTarget = structuredClone(verifiedTarget.targetBinding);
      this.persistPublishJob(job);
      await assertSourceMediaUnchanged(runtime.sourceMediaDigests);
      const semanticReadback = await this.readAndVerifyCanonicalTarget(
        runtime.expectedSnapshot,
        runtime.sourceMediaDigests,
        verifiedTarget.targetBinding,
        runtime.identity,
        checkOwnership,
      );
      await checkOwnership?.();
      const result = publishResult(
        {
          sourceTransactionId: job.sourceTransactionId,
          artifactPath: job.sourcePath,
          artifactDigest: job.artifactDigest,
          ...(runtime.targetLibraryPath ? { targetLibraryPath: runtime.targetLibraryPath } : {}),
          confirm: true,
        },
        runtime.importedPath ?? job.sourcePath,
        runtime.importedDigest ?? job.artifactDigest,
        runtime.identity,
        runtime.beforeLive,
        verifiedTarget.live,
        verifiedTarget.targetBinding,
        runtime.delivery,
        semanticReadback,
        runtime.sourceMediaDigests,
      );
      // Readback proves delivery, never receiver quiescence or writer exclusion.
      const verified = await this.markVerified(job, result);
      if (verified.state === "verified") await removeCompletedImportArtifact(runtime);
      return verified;
    } catch (error) {
      job.state = "verification-pending";
      job.error = publishError(error);
      if (job.assisted || error instanceof ImportOwnershipLost || (job.handoff.newLibrary && error instanceof ImportTargetMismatch)) {
        return this.retainInspectionOnly(job);
      }
      job.nextAction = "retry";
      job.retryable = true;
      this.persistPublishJob(job);
      return clonePublishJob(job);
    }
  }

  private retainInspectionOnly(job: FinalCutProjectPublishJob): FinalCutProjectPublishJob {
    delete job.observedTarget;
    job.nextAction = "status";
    job.retryable = false;
    try {
      this.persistPublishJob(job);
    } catch (error) {
      // Keep the live owner fail-closed even if a concurrent writer prevents cleanup.
      job.error = { code: "FINAL_CUT_PUBLISH_JOB_PERSISTENCE_FAILED",
        message: error instanceof Error ? error.message : String(error) };
      this.publishJobs.set(job.jobId, clonePublishJob(job));
    }
    return clonePublishJob(job);
  }

  private async markVerified(job: FinalCutProjectPublishJob, result: FinalCutProjectPublishResult): Promise<FinalCutProjectPublishJob> {
    job.state = "verified";
    job.nextAction = "none";
    job.retryable = false;
    job.createdTarget = structuredClone(result.createdTarget);
    job.result = structuredClone(result);
    delete job.error;

    try {
      reconcilePublishJob(job, this.publishJobRuntime.get(job.jobId));
      await this.persistVerifiedPublishJob(job);
      this.persistPublishJob(job);
    } catch (error) {
      job.state = "verification-pending";
      job.nextAction = "retry";
      job.retryable = true;
      delete job.createdTarget;
      delete job.result;
      reconcilePublishJob(job, this.publishJobRuntime.get(job.jobId));
      job.error = {
        code: "FINAL_CUT_PUBLISH_JOB_PERSISTENCE_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
      if (job.assisted) return this.retainInspectionOnly(job);
    }
    this.publishJobs.set(job.jobId, job);
    return clonePublishJob(job);
  }

  private async persistVerifiedPublishJob(job: FinalCutProjectPublishJob): Promise<void> {
    if (!this.publishJobDirectory) return;
    const path = this.publishJobPath(job.jobId);
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporaryPath, `${JSON.stringify(job)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporaryPath, path);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private publishJobPath(jobId: string): string {
    const key = createHash("sha256").update(jobId).digest("hex");
    return join(this.publishJobDirectory!, `${key}.json`);
  }

  private async readAndVerifyCanonicalTarget(
    expected: ProjectSnapshot,
    expectedMediaDigests: FinalCutPublishSourceMediaDigest[],
    targetBinding: FinalCutProjectPublishTargetBinding,
    identity: { projectName: string; sequenceName: string },
    checkOwnership?: () => Promise<void>,
  ): Promise<FinalCutPublishReadbackEvidence> {
    if (!this.liveState || !this.readCanonicalSnapshot) {
      throw new Error("FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE: headed canonical timeline readback is not configured");
    }
    const assertCatalog = async (phase: string) => {
      const current = await this.targetBinding!(targetBinding.libraryPath, identity);
      if (!isDeepStrictEqual(current, targetBinding)) {
        throw new Error(`FINAL_CUT_PUBLISH_TARGET_MISMATCH: catalog binding changed ${phase}`);
      }
    };
    const assertActiveTarget = async (phase: string): Promise<void> => {
      await checkOwnership?.();
      if (this.projectOpener?.assertForeground) {
        await assertCatalog(phase);
        await this.projectOpener.assertForeground();
        await assertCatalog(phase);
      }
      const live = await readLiveState(this.liveState!, phase);
      if (live.project?.id !== targetBinding.projectId
        || live.sequence?.id !== targetBinding.sequenceId
        || live.project.name !== identity.projectName
        || live.sequence.name !== identity.sequenceName) {
        throw new Error(`FINAL_CUT_PUBLISH_READBACK_TARGET_MISMATCH: exact created project and sequence are not active ${phase}`);
      }
    };
    await assertActiveTarget("before canonical export");
    await checkOwnership?.();
    const actual = await this.readCanonicalSnapshot(targetBinding, identity);
    await assertActiveTarget("after canonical export");
    const actualMediaDigests = await captureSourceMediaDigests(actual);
    assertPublishedMediaBindings(expectedMediaDigests, actualMediaDigests);
    const semanticReadback = verifyFinalCutPublishReadback(expected, actual, {
      expectedSourceMediaDigests: expectedMediaDigests,
      actualSourceMediaDigests: actualMediaDigests,
    });
    return semanticReadback;
  }

  private markAwaitingFinalCut(
    job: FinalCutProjectPublishJob,
    code: string,
    message: string,
  ): FinalCutProjectPublishJob {
    job.state = "awaiting-final-cut";
    job.nextAction = "retry";
    job.retryable = true;
    job.error = { code, message };
    this.persistPublishJob(job);
    return clonePublishJob(job);
  }

  private markFailed(job: FinalCutProjectPublishJob, error: unknown): FinalCutProjectPublishJob {
    job.state = "failed";
    job.nextAction = "none";
    job.retryable = false;
    job.error = publishError(error);
    this.persistPublishJob(job);
    return clonePublishJob(job);
  }

  private loadPersistedPublishJobs(): void {
    if (!this.publishJobsDirectory) return;
    mkdirSync(this.publishJobsDirectory, { recursive: true, mode: 0o700 });
    chmodSync(this.publishJobsDirectory, 0o700);
    for (const name of readdirSync(this.publishJobsDirectory)) {
      if (!name.endsWith(".json")) continue;
      const path = join(this.publishJobsDirectory, name);
      if (/^[a-f0-9]{64}\.json$/i.test(name)) {
        let legacyJob: unknown;
        try {
          legacyJob = JSON.parse(readFileSync(path, "utf8"));
        } catch (error) {
          throw new Error(`PUBLISH_JOB_STORE_INVALID: could not read ${path}`, { cause: error });
        }
        const jobId = legacyJob && typeof legacyJob === "object"
          ? (legacyJob as { jobId?: unknown }).jobId
          : undefined;
        if (typeof jobId !== "string" || !isVerifiedPublishJob(legacyJob, jobId)
          || name !== `${createHash("sha256").update(jobId).digest("hex")}.json`) {
          throw new Error(`PUBLISH_JOB_STORE_INVALID: invalid legacy verified publish job ${path}`);
        }
        continue;
      }
      let persisted: PersistedPublishJob;
      try {
        const contents = readFileSync(path, "utf8");
        persisted = JSON.parse(contents) as PersistedPublishJob;
        this.revisions.set(name, hash(contents));
      } catch (error) {
        throw new Error(`PUBLISH_JOB_STORE_INVALID: could not read ${path}`, { cause: error });
      }
      const normalized = normalizePersistedPublishJob(persisted, name);
      const job = normalized.job;
      persisted = normalized;
      this.publishJobs.set(job.jobId, job);
      if (persisted.runtime) this.publishJobRuntime.set(job.jobId, persisted.runtime);
    }
  }

  private persistRuntimeForJob(job: FinalCutProjectPublishJob | undefined, runtime: PublishJobRuntime | undefined): void {
    if (!job || !runtime) return;
    this.persistPublishJob(job);
  }

  private persistImportAttemptBeforeDispatch(
    job: FinalCutProjectPublishJob | undefined,
    runtime: PublishJobRuntime | undefined,
  ): void {
    if (!runtime) return;
    const context = this.dispatchContext.getStore();
    if (job && runtime.importedDigest) {
      runtime.dispatch = {
        jobId: job.jobId, dispatchId: context?.correlation?.dispatchId ?? randomUUID(),
        nativeReservationId: context?.correlation?.nativeReservationId,
        targetReservationId: runtime.reservationId, route: job.handoff.route,
        artifactDigest: job.artifactDigest, importedDigest: runtime.importedDigest,
        targetLibraryPath: job.targetLibraryPath, senderSettled: false,
      };
    }
    runtime.importAttempted = true;
    try {
      this.persistRuntimeForJob(job, runtime);
    } catch (error) {
      delete runtime.dispatch;
      runtime.importAttempted = false;
      throw error;
    }
    markReservationDispatchAttempt(runtime);
    context?.onDispatch();
  }

  private persistPublishJob(job: FinalCutProjectPublishJob): void {
    reconcilePublishJob(job, this.publishJobRuntime.get(job.jobId), true);
    if (!this.publishJobsDirectory) {
      this.publishJobs.set(job.jobId, clonePublishJob(job));
      return;
    }
    if (!/^publish-job-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job.jobId)) {
      throw new Error(`PUBLISH_JOB_STORE_INVALID: invalid publish job ID ${job.jobId}`);
    }
    mkdirSync(this.publishJobsDirectory, { recursive: true, mode: 0o700 });
    chmodSync(this.publishJobsDirectory, 0o700);
    const path = join(this.publishJobsDirectory, `${job.jobId}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    const record: PersistedPublishJob = {
      // Version 1 executors rewrite XML and cannot honor reviewed dialog consent.
      version: job.handoff.newLibrary ? 2 : 1,
      job: durablePublishJob(job),
      ...(this.publishJobRuntime.has(job.jobId)
        ? { runtime: structuredClone(this.publishJobRuntime.get(job.jobId)!) }
        : {}),
    };
    // Serialize compare-and-replace across publishers. A crash while holding
    // this guard fails closed. Never steal a writer's claim based on age.
    const name = basename(path);
    const claim = path + ".writing";
    const contents = JSON.stringify(record) + "\n";
    writeFileSync(claim, job.jobId, { flag: "wx", mode: 0o600 });
    try {
      const expected = this.revisions.get(name);
      let current: string | undefined;
      try { current = hash(readFileSync(path, "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (current !== expected) throw new Error("PUBLISH_JOB_CHANGED: inspect the latest stored job before continuing");
      writeFileSync(temporary, contents, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, path);
      this.revisions.set(name, hash(contents));
      const directory = openSync(this.publishJobsDirectory, constants.O_RDONLY);
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } finally {
      rmSync(temporary, { force: true });
      rmSync(claim);
    }
    this.publishJobs.set(job.jobId, clonePublishJob(job));
  }
}

async function runAppleScript(script: string): Promise<string> {
  try {
    const result = await execFile("osascript", ["-e", script], { maxBuffer: 1_000_000 });
    return result.stdout.trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (detail.includes("not authorized") || detail.includes("-1743") || detail.includes("-25211")) {
      throw new Error(`FINAL_CUT_NATIVE_PERMISSION_REQUIRED: ${detail}`);
    }
    throw new Error(`FINAL_CUT_PUBLISH_AUTOMATION_FAILED: ${detail}`);
  }
}

function importXmlScript(path: string): string {
  return `
tell application "Final Cut Pro"
  activate
  open POSIX file ${appleScriptString(path)}
end tell`;
}

function publishHandoffReason(route: FinalCutProjectPublishRoute): string {
  const verification = "After dispatch, Final Cut must expose the new project as the active target. The publisher verifies its native IDs, exports the active timeline through File > Export XML, and compares timeline semantics and source media digests before reporting success.";
  return route === "headed-apple-event"
    ? `The preview selects the headed AppleEvent route. It activates Final Cut Pro and opens the staged FCPXML with the approved library location. ${verification}`
    : `The preview selects the background document-open route and does not request activation. ${verification}`;
}

async function reviewedImport(source: string, path?: string) {
  const root = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@" }).parse(source).fcpxml;
  const library = root?.library;
  const event = library?.event;
  const eventName = event?.["@name"];
  const projectName = event?.project?.["@name"];
  if (!path || !eventName?.trim() || !projectName?.trim() || root["import-options"] !== undefined
    || library["@location"] !== undefined || root.event !== undefined || root.project !== undefined
    || projectIdentityFromXml(source).projectName !== projectName) {
    throw new Error("FINAL_CUT_IMPORT_BLOCKED: require one named event and project without an embedded destination");
  }
  return { path: join(await realpath(dirname(path)), basename(path)), eventName: String(eventName), projectName: String(projectName) };
}

function projectIdentityFromXml(source: string): { projectName: string; sequenceName: string } {
  const projectMatch = source.match(/<project\b[^>]*\bname="([^"]+)"/);
  if (!projectMatch?.[1]) throw new Error("FINAL_CUT_PUBLISH_VALIDATION_FAILED: FCPXML project has no name");
  const projectName = decodeXml(projectMatch[1]);
  const sequenceMatch = source.match(/<sequence\b[^>]*\bname="([^"]+)"/);
  return { projectName, sequenceName: sequenceMatch?.[1] ? decodeXml(sequenceMatch[1]) : projectName };
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function appleScriptString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(/[\r\n]/g, " ")}"`;
}

type PublishBaseline = Pick<EditorLiveState, "project" | "sequence">;

async function readPublishBaseline(
  liveState: () => Promise<EditorLiveState>,
  targetLibraryPath: string | undefined,
  requireEmptySession: boolean,
): Promise<PublishBaseline> {
  let live: EditorLiveState;
  try {
    live = await liveState();
  } catch (error) {
    // Only an explicitly empty session can omit the old IDs. The fresh library
    // still needs independent binding, active IDs and canonical XML readback.
    if (targetLibraryPath && error instanceof NoActiveSequenceError) return {};
    throw new Error(`FINAL_CUT_PUBLISH_STATE_UNAVAILABLE: before import: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (requireEmptySession) {
    throw new Error("PUBLISH_BASELINE_MISMATCH: expected an empty Final Cut session before import");
  }
  if (!live.project?.id?.trim() || !live.sequence?.id?.trim()) {
    throw new Error("FINAL_CUT_PUBLISH_STATE_UNAVAILABLE: before import: missing active project or sequence identity");
  }
  return live;
}

async function readLiveState(
  liveState: () => Promise<EditorLiveState>,
  phase: string,
): Promise<EditorLiveState> {
  try {
    return await liveState();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`FINAL_CUT_PUBLISH_STATE_UNAVAILABLE: ${phase}: ${detail}`);
  }
}

async function waitForImportedProject(
  liveState: () => Promise<EditorLiveState>,
  resolveTargetBinding: (
    targetLibraryPath: string | undefined,
    identity: { projectName: string; sequenceName: string },
  ) => Promise<FinalCutProjectPublishTargetBinding>,
  targetLibraryPath: string | undefined,
  identity: { projectName: string; sequenceName: string },
  before: PublishBaseline,
  timeoutMs: number,
  pollIntervalMs: number,
  checkOwnership?: () => Promise<void>,
  openedTarget?: FinalCutProjectPublishTargetBinding,
): Promise<{ live: EditorLiveState; targetBinding: FinalCutProjectPublishTargetBinding }> {
  const deadline = Date.now() + timeoutMs;
  let latest: EditorLiveState | undefined;
  let lastError: unknown;
  let latestBinding: FinalCutProjectPublishTargetBinding | undefined;
  do {
    await checkOwnership?.();
    // A catalog observation cannot validate an active sequence from an earlier poll.
    latest = undefined;
    latestBinding = undefined;
    try {
      latest = await readLiveState(liveState, "after import");
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await checkOwnership?.();
    try {
      latestBinding = await resolveTargetBinding(targetLibraryPath, identity);
      if (!latestBinding.projectId.trim() || !latestBinding.sequenceId.trim()) {
        throw new Error("FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE: native target binding did not return project and sequence identities");
      }
      if (targetLibraryPath) {
        if (!latestBinding.libraryPath || normalizeLibraryPath(latestBinding.libraryPath) !== normalizeLibraryPath(targetLibraryPath)) {
          throw new ImportTargetMismatch(`FINAL_CUT_PUBLISH_TARGET_MISMATCH: expected library ${targetLibraryPath}, observed ${latestBinding.libraryPath ?? "unavailable"}`);
        }
        if (latest && isImportedProject(latest, identity, before, latestBinding)) {
          return { live: latest, targetBinding: latestBinding };
        }
      } else if (latest && isImportedProject(latest, identity, before, latestBinding)) {
        return { live: latest, targetBinding: latestBinding };
      }
    } catch (error) {
      // A different target is positive evidence of a mismatch, even if a later poll would match.
      if (error instanceof ImportTargetMismatch) throw error;
      // Library inspection reports ambiguous matches without returning a binding.
      if (error instanceof Error && error.message.startsWith("FINAL_CUT_PUBLISH_TARGET_MISMATCH:")) {
        throw new ImportTargetMismatch(error.message, { cause: error });
      }
      lastError = error;
    }
    // The caller validates a matched timeline. Never poll past a conflicting catalog entry.
    if (openedTarget && latestBinding && !isDeepStrictEqual(openedTarget, latestBinding)) {
      throw new ImportTargetMismatch("FINAL_CUT_PUBLISH_TARGET_MISMATCH: catalog identity changed after opening");
    }
    if (Date.now() >= deadline) break;
    await delay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  } while (true);

  if (lastError) throw lastError;
  const observedProject = latest?.project?.name ?? "none";
  const observedSequence = latest?.sequence?.name ?? "none";
  if (latestBinding && latest?.project && latest.sequence
    && (latest.project.id !== latestBinding.projectId || latest.sequence.id !== latestBinding.sequenceId)) {
    throw new Error(
      `FINAL_CUT_PUBLISH_TARGET_MISMATCH: expected bound target ${latestBinding.projectId}/${latestBinding.sequenceId}, observed ${latest.project.id}/${latest.sequence.id}`,
    );
  }
  throw new Error(
    `FINAL_CUT_PUBLISH_VERIFICATION_FAILED: expected new project ${identity.projectName} / sequence ${identity.sequenceName}, observed ${observedProject} / ${observedSequence}`,
  );
}

function isImportedProject(
  live: PublishBaseline,
  identity: { projectName: string; sequenceName: string },
  before: PublishBaseline,
  targetBinding?: FinalCutProjectPublishTargetBinding,
): boolean {
  if (!live.project || !live.sequence) return false;
  if (live.project.name !== identity.projectName || live.sequence.name !== identity.sequenceName) return false;
  if (targetBinding
    && (live.project.id !== targetBinding.projectId || live.sequence.id !== targetBinding.sequenceId)) return false;
  if (before.project && live.project.id === before.project.id) return false;
  if (before.sequence && live.sequence.id === before.sequence.id) return false;
  return true;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function reserveTargetLibraryPath(targetLibraryPath: string): Promise<{ path: string; id: string }> {
  const requestedTarget = resolve(targetLibraryPath);
  const parent = await realpath(dirname(requestedTarget));
  const targetName = basename(requestedTarget).normalize("NFC");
  const canonicalTarget = join(parent, basename(requestedTarget));
  const reservationKey = join(parent, targetName);
  const normalizedKey = process.platform === "darwin" ? reservationKey.toLowerCase() : reservationKey;
  const reservationPath = join(parent, `.framekit-publish-${hash(normalizedKey)}.lock`);
  const reservationId = randomUUID();
  const reservationContents = JSON.stringify({
    reservationId,
    targetLibraryPath: canonicalTarget,
    phase: "reserved",
    pid: process.pid,
    createdAt: new Date().toISOString(),
  });
  try {
    await writeFile(reservationPath, reservationContents, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      const recovered = await recoverAbandonedTargetLibraryReservation(reservationPath, canonicalTarget, reservationContents);
      if (recovered) return { path: reservationPath, id: reservationId };
      throw new Error(`PUBLISH_TARGET_LIBRARY_RESERVED: another publisher is creating ${requestedTarget}`);
    }
    throw error;
  }
  return { path: reservationPath, id: reservationId };
}

async function recoverAbandonedTargetLibraryReservation(
  reservationPath: string,
  requestedTarget: string,
  nextReservationContents: string,
): Promise<boolean> {
  const recoveryPath = `${reservationPath}.recovery`;
  const recoveryId = randomUUID();
  const darwinExclusiveLock = process.platform === "darwin";
  // Darwin's O_EXLOCK is 0x20; the descriptor lock is released by the kernel if a publisher exits.
  const recoveryFlags = darwinExclusiveLock
    ? constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW | 0x20
    : "wx";
  let recoveryHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    recoveryHandle = await open(recoveryPath, recoveryFlags, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST" || code === "EAGAIN" || code === "EWOULDBLOCK") return false;
    throw error;
  }
  if (!recoveryHandle) return false;

  try {
    if (!darwinExclusiveLock) {
      await recoveryHandle.writeFile(JSON.stringify({ recoveryId, pid: process.pid }));
    }
    return await reclaimAbandonedTargetLibraryReservation(
      reservationPath,
      requestedTarget,
      nextReservationContents,
    );
  } finally {
    await recoveryHandle.close();
    if (!darwinExclusiveLock) {
      try {
        const current = JSON.parse(await readFile(recoveryPath, "utf8")) as { recoveryId?: unknown };
        if (current.recoveryId === recoveryId) await rm(recoveryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
    }
  }
}

async function reclaimAbandonedTargetLibraryReservation(
  reservationPath: string,
  requestedTarget: string,
  nextReservationContents: string,
): Promise<boolean> {
  let reservationStat;
  let reservationContents: string;
  try {
    reservationStat = await lstat(reservationPath);
    if (!reservationStat.isFile()) return false;
    reservationContents = await readFile(reservationPath, "utf8");
  } catch {
    return false;
  }

  let reservation: { reservationId?: unknown; targetLibraryPath?: unknown; pid?: unknown; phase?: unknown };
  try {
    reservation = JSON.parse(reservationContents) as typeof reservation;
  } catch {
    return false;
  }
  if (reservation.phase !== "reserved"
    || typeof reservation.reservationId !== "string" || !reservation.reservationId
    || typeof reservation.targetLibraryPath !== "string"
    || resolve(reservation.targetLibraryPath) !== requestedTarget
    || !Number.isSafeInteger(reservation.pid) || (reservation.pid as number) <= 0
    || processIsRunning(reservation.pid as number)) return false;

  try {
    await lstat(requestedTarget);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
  }

  let currentStat;
  let currentContents: string;
  try {
    currentStat = await lstat(reservationPath);
    currentContents = await readFile(reservationPath, "utf8");
  } catch {
    return false;
  }
  if (currentStat.dev !== reservationStat.dev || currentStat.ino !== reservationStat.ino || currentContents !== reservationContents) return false;

  try {
    await rm(reservationPath);
  } catch {
    return false;
  }
  try {
    await writeFile(reservationPath, nextReservationContents, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw error;
  }
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function markReservationDispatchAttempt(runtime: PublishJobRuntime): void {
  if (!runtime.reservationPath || !runtime.reservationId) return;
  const fd = openSync(runtime.reservationPath, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const reservation = JSON.parse(readFileSync(fd, "utf8")) as { reservationId?: unknown; phase?: unknown };
    if (reservation.reservationId !== runtime.reservationId || reservation.phase !== "reserved") {
      throw new Error("PUBLISH_TARGET_LIBRARY_RESERVED: reservation changed before dispatch");
    }
    const content = Buffer.from(JSON.stringify({
      ...reservation, phase: "dispatch-attempted",
      jobId: runtime.dispatch?.jobId, dispatchId: runtime.dispatch?.dispatchId,
    }));
    ftruncateSync(fd, 0);
    let written = 0;
    while (written < content.length) {
      const count = writeSync(fd, content, written, content.length - written, written);
      if (count <= 0) throw new Error("PUBLISH_TARGET_RESERVATION_WRITE_FAILED: unable to persist dispatch marker");
      written += count;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function releaseTargetLibraryReservation(runtime: PublishJobRuntime): Promise<void> {
  if (!runtime.reservationPath || !runtime.reservationId) return;
  const reservationPath = runtime.reservationPath;
  try {
    const contents = JSON.parse(await readFile(reservationPath, "utf8")) as { reservationId?: unknown };
    if (contents.reservationId === runtime.reservationId) {
      await rm(reservationPath, { force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new Error(`PUBLISH_TARGET_RESERVATION_RELEASE_FAILED: could not release ${reservationPath}`);
    }
  }
  delete runtime.reservationPath;
  delete runtime.reservationId;
}

async function removeCompletedImportArtifact(runtime: PublishJobRuntime): Promise<void> {
  if (!runtime.importedPath) return;
  const directory = dirname(resolve(runtime.importedPath));
  if (dirname(directory) !== resolve(tmpdir()) || !basename(directory).startsWith("framekit-finalcut-publish-")) return;
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}

export async function inspectFreshLibraryDestination(path?: string) {
  if (!path) return "unknown";
  try {
    await validateTargetLibraryPath(path, true);
    return "ready";
  } catch {
    return "blocked";
  }
}

async function validateTargetLibraryPath(path: string | undefined, required: boolean): Promise<string | undefined> {
  if (!path?.trim()) {
    if (required) throw new Error("PUBLISH_TARGET_LIBRARY_REQUIRED: provide a new absolute .fcpbundle path for the imported project");
    return undefined;
  }
  if (!isAbsolute(path) || extname(path).toLowerCase() !== ".fcpbundle") {
    throw new Error("PUBLISH_TARGET_LIBRARY_INVALID: targetLibraryPath must be an absolute path ending in .fcpbundle");
  }
  const requestedTarget = resolve(path);
  try {
    await lstat(requestedTarget);
    throw new Error(`PUBLISH_TARGET_LIBRARY_EXISTS: target library already exists at ${requestedTarget}`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("PUBLISH_TARGET_LIBRARY_EXISTS:")) throw error;
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  let parent: string;
  try {
    parent = await realpath(dirname(requestedTarget));
    await access(parent, constants.W_OK);
  } catch {
    throw new Error(`PUBLISH_TARGET_LIBRARY_PARENT_UNAVAILABLE: target library parent must exist and be writable: ${dirname(requestedTarget)}`);
  }
  const canonicalTarget = join(parent, basename(requestedTarget));
  try {
    await lstat(canonicalTarget);
    throw new Error(`PUBLISH_TARGET_LIBRARY_EXISTS: target library already exists at ${requestedTarget}`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("PUBLISH_TARGET_LIBRARY_EXISTS:")) throw error;
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  return requestedTarget;
}

function withLibraryLocationImportOption(source: string, targetLibraryPath: string): string {
  const opening = /<fcpxml\b[^>]*>/i.exec(source);
  const closing = /<\/fcpxml\s*>/ig;
  const closings = [...source.matchAll(closing)];
  if (!opening || closings.length !== 1 || (closings[0]?.index ?? -1) < opening.index + opening[0].length) {
    throw new Error("FINAL_CUT_PUBLISH_VALIDATION_FAILED: source FCPXML must have one complete fcpxml root");
  }
  const bodyStart = opening.index + opening[0].length;
  const bodyEnd = closings[0]!.index!;
  const option = `<import-options><option key="library location" value="${escapeXmlAttribute(pathToFileURL(targetLibraryPath).href)}"/></import-options>`;
  const body = source.slice(bodyStart, bodyEnd);
  const existing = /<import-options\b([^>]*)>([\s\S]*?)<\/import-options\s*>/i;
  const selfClosing = /<import-options\b([^>]*)\/>/i;
  const existingMatch = existing.exec(body);
  const selfClosingMatch = existingMatch ? undefined : selfClosing.exec(body);
  let updatedBody: string;
  if (existingMatch) {
    const options = existingMatch[2] ?? "";
    const locationOption = /<option\b(?=[^>]*\bkey=(["'])library location\1)[^>]*(?:\/>|>[\s\S]*?<\/option\s*>)/i;
    const innerOption = option.slice("<import-options>".length, -"</import-options>".length);
    const updatedOptions = locationOption.test(options)
      ? options.replace(locationOption, () => innerOption)
      : `${innerOption}${options}`;
    updatedBody = body.replace(existing, () => `<import-options${existingMatch[1] ?? ""}>${updatedOptions}</import-options>`);
  } else if (selfClosingMatch) {
    updatedBody = body.replace(selfClosing, () => `<import-options${selfClosingMatch[1] ?? ""}>${option.slice("<import-options>".length, -"</import-options>".length)}</import-options>`);
  } else {
    updatedBody = `${option}${body}`;
  }
  return `${source.slice(0, bodyStart)}${updatedBody}${source.slice(bodyEnd)}`;
}

function escapeXmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function normalizeLibraryPath(path: string): string {
  try {
    const resolved = resolve(path.startsWith("file:") ? fileURLToPath(path) : path);
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  } catch {
    return resolve(path);
  }
}

function clonePublishJob(job: FinalCutProjectPublishJob): FinalCutProjectPublishJob {
  return structuredClone(job);
}

function publishResult(
  request: FinalCutProjectPublishRequest,
  importedPath: string,
  importedDigest: string,
  identity: { projectName: string; sequenceName: string },
  beforeLive: PublishBaseline,
  live: EditorLiveState,
  targetBinding: FinalCutProjectPublishTargetBinding,
  delivery: FinalCutProjectPublishDelivery | undefined,
  semanticReadback: FinalCutPublishReadbackEvidence,
  sourceMediaDigests: FinalCutPublishSourceMediaDigest[] = [],
): FinalCutProjectPublishResult {
  return {
    sourceTransactionId: request.sourceTransactionId,
    sourcePath: request.artifactPath,
    sourceTarget: { kind: "artifact", artifactPath: request.artifactPath },
    importedPath,
    importedDigest,
    ...(request.targetLibraryPath ? { targetLibraryPath: request.targetLibraryPath } : {}),
    projectName: identity.projectName,
    createdTarget: {
      kind: "editor.project",
      projectId: targetBinding.projectId,
      sequenceId: targetBinding.sequenceId,
      ...(targetBinding.libraryId ? { libraryId: targetBinding.libraryId } : {}),
      ...(targetBinding.eventId ? { eventId: targetBinding.eventId } : {}),
      ...(targetBinding.libraryPath ? { libraryPath: targetBinding.libraryPath } : {}),
      projectName: identity.projectName,
      sequenceName: identity.sequenceName,
    },
    activeProject: {
      ...(beforeLive.project ? { before: beforeLive.project } : {}),
      ...(live.project ? { after: live.project } : {}),
      ...(beforeLive.project && live.project
        ? { changed: beforeLive.project.id !== live.project.id || beforeLive.project.name !== live.project.name }
        : {}),
    },
    verified: true,
    ...(delivery ? { delivery } : {}),
    semanticReadback,
    sourceMediaIntegrity: {
      unchanged: true,
      digests: structuredClone(sourceMediaDigests),
    },
    ...(live.project?.name ? { liveProject: live.project.name } : {}),
    ...(live.sequence?.name ? { liveSequence: live.sequence.name } : {}),
  };
}

async function captureSourceMediaDigests(snapshot: ProjectSnapshot): Promise<FinalCutPublishSourceMediaDigest[]> {
  const referencedMediaIds = new Set([
    ...snapshot.timeline.clips.map(({ mediaId }) => mediaId),
    ...snapshot.timeline.storyElements.map(({ mediaId }) => mediaId),
  ].filter((mediaId): mediaId is string => mediaId !== undefined));
  const sources = snapshot.media
    .filter(({ mediaId }) => referencedMediaIds.has(mediaId))
    .map(({ source }) => source);
  return captureSourceMediaPaths(sources);
}

async function captureSourceMediaPaths(sources: string[]): Promise<FinalCutPublishSourceMediaDigest[]> {
  const normalizedSources = [...new Set(sources.map((source) => resolve(source)))].sort();
  const digests: FinalCutPublishSourceMediaDigest[] = [];
  for (const source of normalizedSources) {
    try {
      const details = await stat(source);
      if (!details.isFile()) {
        throw new Error("source is not a regular file");
      }
      const hashStream = createHash("sha256");
      for await (const chunk of createReadStream(source)) hashStream.update(chunk);
      digests.push({ source, sha256: hashStream.digest("hex") });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`FINAL_CUT_PUBLISH_SOURCE_MEDIA_UNAVAILABLE: cannot verify ${source}: ${detail}`);
    }
  }
  return digests;
}

function validateApprovedSourceMediaDigests(digests: FinalCutPublishSourceMediaDigest[]): void {
  if (!Array.isArray(digests)) {
    throw new Error("HEADLESS_ROUGH_CUT_SOURCE_MEDIA_DIGEST_UNAVAILABLE: approved source media digests are missing");
  }
  const seenSources = new Set<string>();
  for (const item of digests) {
    if (!item || !isAbsolute(item.source) || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw new Error("HEADLESS_ROUGH_CUT_SOURCE_MEDIA_DIGEST_INVALID: approved source media digest is malformed");
    }
    const source = resolve(item.source);
    if (seenSources.has(source)) {
      throw new Error(`HEADLESS_ROUGH_CUT_SOURCE_MEDIA_DIGEST_INVALID: duplicate source ${source}`);
    }
    seenSources.add(source);
  }
}

export function assertSourceMediaMatchesApproval(
  observed: FinalCutPublishSourceMediaDigest[],
  approved: FinalCutPublishSourceMediaDigest[],
): void {
  const normalized = (digests: FinalCutPublishSourceMediaDigest[]) => digests
    .map(({ source, sha256 }) => ({ source: resolve(source), sha256 }))
    .sort((left, right) => left.source < right.source ? -1 : left.source > right.source ? 1 : 0);
  if (JSON.stringify(normalized(observed)) !== JSON.stringify(normalized(approved))) {
    throw new Error("HEADLESS_ROUGH_CUT_SOURCE_MEDIA_CHANGED: current source media do not match the approved rough-cut digests");
  }
}

async function assertSourceMediaUnchanged(expected: FinalCutPublishSourceMediaDigest[]): Promise<void> {
  let observed: FinalCutPublishSourceMediaDigest[];
  try {
    observed = await captureSourceMediaPaths(expected.map(({ source }) => source));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`FINAL_CUT_PUBLISH_SOURCE_MEDIA_CHANGED: ${detail}`);
  }
  if (JSON.stringify(observed) !== JSON.stringify(expected)) {
    throw new Error("FINAL_CUT_PUBLISH_SOURCE_MEDIA_CHANGED: one or more source media digests changed during native publishing");
  }
}

function assertPublishedMediaBindings(
  expected: FinalCutPublishSourceMediaDigest[],
  actual: FinalCutPublishSourceMediaDigest[],
): void {
  const signature = (digests: FinalCutPublishSourceMediaDigest[]) => digests
    .map(({ source, sha256 }) => ({ name: basename(resolve(source)).normalize("NFC"), sha256 }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1
      : left.sha256 < right.sha256 ? -1 : left.sha256 > right.sha256 ? 1 : 0);
  if (JSON.stringify(signature(expected)) !== JSON.stringify(signature(actual))) {
    throw new Error("FINAL_CUT_PUBLISH_SOURCE_MEDIA_BINDING_MISMATCH: native library media do not match the approved source files");
  }
}

function publishError(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const separator = message.indexOf(":");
  const code = separator > 0 ? message.slice(0, separator) : "FINAL_CUT_PUBLISH_FAILED";
  return { code, message };
}
