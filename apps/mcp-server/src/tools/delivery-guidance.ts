import { basename, dirname, join } from "node:path";
import { normalizeLibraryPath, type FinalCutProjectPublishJob } from "@framekit/final-cut";
import type { CallToolResult } from "@modelcontextprotocol/server";

type Job = Partial<Omit<FinalCutProjectPublishJob, "nextAction" | "handoff" | "reconciliation" | "delivery">> & {
  nextAction?: FinalCutProjectPublishJob["nextAction"] | "inspect";
  handoff?: { automaticOpening?: boolean; newLibrary?: { path: string } };
  reconciliation?: Pick<NonNullable<FinalCutProjectPublishJob["reconciliation"]>, "outcome">;
  delivery?: { status: string };
  recoveryReservation?: unknown;
};

export interface DeliveryGuidance {
  jobId?: string;
  phase: "preflight" | "dispatch" | "dialog" | "opening" | "verification";
  dispatchCertainty: "not-sent" | "unknown" | "acknowledged" | "verified";
  nextAction: "correct-and-reapprove" | "inspect" | "confirm-verification" | "none" | "check-readiness";
  retryScope: "same-job-after-gates" | "same-job-open-and-verify" | "observation-only" | "none";
  verificationRequired: boolean;
}

export function withDelivery(result: CallToolResult, guidance?: DeliveryGuidance): CallToolResult {
  return guidance ? { ...result, _meta: { ...result._meta, "framekit/delivery": guidance } } : result;
}

// Only the guarded, read-only preflight can establish this from a thrown error.
export class PublishPreflightError extends Error {}

function dispatchAcknowledged(job: Job) {
  return job.delivery?.status === "dispatched" || job.reconciliation?.outcome === "acknowledged";
}

export function matchesDeliveryLibrary(job: Job, observed?: string) {
  const requested = job.targetLibraryPath;
  const reviewed = job.handoff?.newLibrary;
  if (!requested?.trim() || !observed?.trim()) return false;
  // The approved Save path resolves the parent before the bundle exists.
  const destination = reviewed ? join(normalizeLibraryPath(dirname(requested)), basename(requested)) : requested;
  if (reviewed && reviewed.path !== destination) return false;
  return observed === requested || observed === destination
    || (requested.startsWith("/") && (observed.startsWith("/") || observed.startsWith("file:"))
      && normalizeLibraryPath(observed) === normalizeLibraryPath(requested));
}

export function observedHandoff(job: Job) {
  const acknowledged = dispatchAcknowledged(job);
  const nativeVerified = job.state === "verified";
  const observed = job.observedTarget;
  const opened = acknowledged && observed?.projectId?.trim() && observed.sequenceId?.trim()
    && observed.libraryId?.trim() && observed.eventId?.trim()
    && matchesDeliveryLibrary(job, observed.libraryPath);
  const stale = opened && ["PUBLISH_OBSERVED_TARGET_CHANGED", "FINAL_CUT_PUBLISH_TARGET_MISMATCH",
    "FINAL_CUT_PUBLISH_READBACK_TARGET_MISMATCH"].includes(job.error?.code ?? "");
  return {
    import: nativeVerified ? "verified" : opened && !stale ? "observed" : acknowledged ? "dispatched" : "unverified",
    open: stale ? "stale" : nativeVerified || opened ? "observed" : "unverified",
    readback: nativeVerified ? "verified" : "unverified",
  };
}

export function deliveryGuidance(job: Job, code = job.error?.code): DeliveryGuidance {
  const reference = job.jobId ? { jobId: job.jobId } : {};
  if (job.state === "verified") return { ...reference, phase: "verification", dispatchCertainty: "verified",
    nextAction: "none", retryScope: "none", verificationRequired: false };
  const outcome = job.reconciliation?.outcome;
  const acknowledged = dispatchAcknowledged(job);
  if (job.state === "awaiting-user" && acknowledged && job.assistance && job.nextAction === "confirm-verification") {
    return { ...reference, phase: "dialog", dispatchCertainty: "acknowledged", nextAction: "confirm-verification",
      retryScope: "same-job-open-and-verify", verificationRequired: true };
  }
  const rejected = outcome === "pre-dispatch-rejected" && !acknowledged && !job.dispatchError
    && !job.recoveryReservation && job.nextAction !== "inspect"
    && (job.state === "awaiting-final-cut" || job.state === "failed");
  const retry = rejected && job.state === "awaiting-final-cut" && job.nextAction === "retry" && job.retryable;
  const unopened = job.handoff?.automaticOpening && observedHandoff(job).open !== "observed";
  const dialog = code === "FINAL_CUT_IMPORT_BLOCKED";
  const opening = (acknowledged && unopened) || code?.startsWith("FINAL_CUT_PUBLISH_OPEN_");
  const verify = job.state === "verification-pending" && job.nextAction === "confirm-verification"
    && !unopened && code !== "PUBLISH_EVIDENCE_UNAVAILABLE";
  return {
    ...reference,
    phase: dialog ? "dialog" : opening ? "opening" : rejected ? "preflight"
      : acknowledged || code === "PUBLISH_EVIDENCE_UNAVAILABLE" || code?.includes("READBACK") ? "verification" : "dispatch",
    dispatchCertainty: rejected ? "not-sent" : acknowledged ? "acknowledged" : "unknown",
    nextAction: retry ? "correct-and-reapprove" : verify ? "confirm-verification" : "inspect",
    retryScope: retry ? "same-job-after-gates" : "observation-only",
    verificationRequired: !rejected,
  };
}

export function readinessGuidance(retained: boolean, jobId?: string): DeliveryGuidance {
  if (retained || jobId) return deliveryGuidance({ jobId });
  return { phase: "preflight", dispatchCertainty: "not-sent", nextAction: "check-readiness",
    retryScope: "observation-only", verificationRequired: false };
}

export function deliveryFailure(tool: string, input: unknown, code: unknown, error?: Error): DeliveryGuidance | undefined {
  const jobId = input && typeof input === "object" && "jobId" in input && typeof input.jobId === "string"
    ? input.jobId : undefined;
  if (tool === "artifact.publish.execute" && error instanceof PublishPreflightError) {
    return deliveryGuidance({ jobId, state: "awaiting-final-cut", nextAction: "retry", retryable: true,
      reconciliation: { outcome: "pre-dispatch-rejected" } });
  }
  if (["artifact.publish.execute", "artifact.publish.status", "artifact.publish", "timeline.publish.new-project"].includes(tool)) {
    return deliveryGuidance({ jobId }, typeof code === "string" ? code : undefined);
  }
  if (["artifact.publish.preview", "editor.native.handoff.readiness", "connection.status",
    "headless.rough-cut.preview", "headless.rough-cut.execute"].includes(tool)) {
    const args = input as { publishJobId?: unknown; resume?: { jobId?: unknown }; workflow?: { jobId?: unknown } } | undefined;
    const reference = args?.resume?.jobId ?? args?.workflow?.jobId ?? args?.publishJobId ?? jobId;
    return readinessGuidance(code === "FINAL_CUT_CANONICAL_RECOVERY_REQUIRED" || args?.resume !== undefined || reference !== undefined,
      typeof reference === "string" ? reference : undefined);
  }
}
