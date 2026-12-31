import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { durablePublishJob, type FinalCutProjectPublishJob } from "@framekit/final-cut";
import type { HeadlessRoughCutPublishProof } from "@framekit/headless-application";
import { deliveryProgress, publishProgress } from "./guided-rough-cut.js";
import { revisionValueSchema } from "./revision-schema.js";
import type { McpServerOptions } from "./server.js";
import { deliveryGuidance, readinessGuidance } from "./tools/delivery-guidance.js";

export const resumeSchema = z.object({
  jobId: z.string().trim().min(1),
  sourceTransactionId: z.string().startsWith("headless-rough-cut:"),
  projectId: z.string().min(1),
  sequenceId: z.string().min(1),
  expectedRevision: revisionValueSchema.strict(),
  artifactPath: z.string().min(1),
  artifactDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targetLibraryPath: z.string().min(1),
}).strict().describe("Copy resume from the approved headless artifact.publish.preview. Inspect this exact job without connecting or importing.");

type Resume = z.infer<typeof resumeSchema>;

export function resumeReference(job: Pick<FinalCutProjectPublishJob, "jobId" | "targetLibraryPath">, proof: HeadlessRoughCutPublishProof) {
  return resumeSchema.parse({
    jobId: job.jobId, sourceTransactionId: proof.sourceTransactionId,
    projectId: proof.projectId, sequenceId: proof.sequenceId, expectedRevision: proof.canonicalRevision,
    artifactPath: proof.artifactPath, artifactDigest: proof.artifactDigest, targetLibraryPath: job.targetLibraryPath,
  });
}

export async function inspectRecord(options: McpServerOptions, jobId: string) {
  try {
    const publisher = options.projectPublisher;
    const job = options.inspectPublishRecord ? await options.inspectPublishRecord(jobId)
      : publisher?.loadPublishJob ? await publisher.loadPublishJob(jobId) : publisher?.getPublishJob(jobId);
    return job?.jobId === jobId ? structuredClone(job) : undefined;
  } catch {
    return undefined;
  }
}

// Persisted JSON omits optional undefined properties present in memory.
export function sameStoredJob(left: FinalCutProjectPublishJob | undefined, right: FinalCutProjectPublishJob) {
  return !!left && isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)));
}

export function inspectionOnly(jobId: string) {
  return {
    status: "blocked" as const, currentTargetVerified: false,
    reasons: [{ code: "PUBLISH_EVIDENCE_UNAVAILABLE", message: "Inspect artifact.publish.status and recovery evidence. Keep the reservation and do not repeat import." }],
    deliveryGuidance: deliveryGuidance({ jobId }),
  };
}

/** Ordinary transactions have no headless preview proof. Only the live owner's
 * exact durable record can authorize their separately approved Save step. */
export async function inspectManagedSave(options: McpServerOptions, jobId: string) {
  if (!options.inspectPublishRecord || !options.canonicalRecovery || !options.projectPublisher) return;
  const saved = await inspectRecord(options, jobId);
  if (!saved?.assisted || saved.state !== "verification-pending" || !saved.sourceTransactionId
    || saved.sourceTransactionId.startsWith("headless-rough-cut:") || saved.reconciliation?.sender !== "sender-settled") return;
  const active = options.projectPublisher.getPublishJob(jobId);
  if (active.state !== "awaiting-user" || !active.assistance || !active.handoff.newLibrary
    || !isDeepStrictEqual(active.assistance.destination, active.handoff.newLibrary)
    || !sameStoredJob(durablePublishJob(active), saved)) return;
  const local = await options.projectPublisher.loadPublishJob(jobId);
  if (local.jobId === jobId && "recoveryReservation" in local
    && deliveryGuidance(local).retryScope === "same-job-open-and-verify") return active;
}

export async function inspectResume(options: McpServerOptions, resume: Resume, onPending?: (job: FinalCutProjectPublishJob) => void) {
  const { jobId, sourceTransactionId, artifactPath, artifactDigest, targetLibraryPath } = resume;
  const blocked = inspectionOnly(jobId);
  const job = await inspectRecord(options, jobId);
  if (!job || job.sourceTransactionId !== sourceTransactionId || job.artifactDigest !== artifactDigest
    || job.sourcePath !== artifactPath || job.sourceTarget?.kind !== "artifact" || job.sourceTarget.artifactPath !== artifactPath
    || job.targetLibraryPath !== targetLibraryPath) return blocked;
  try {
    const reviewed = job.handoff?.newLibrary;
    if (reviewed && reviewed.path !== join(await realpath(dirname(targetLibraryPath)), basename(targetLibraryPath))) return blocked;
    const proof = await options.headlessProjects?.verifyPublishableRoughCutTransaction({ sourceTransactionId, artifactPath, artifactDigest });
    if (!proof || !isDeepStrictEqual(resumeReference(job, proof), resume)) return blocked;
    // Proof verification can outlive a concurrent writer. Never act on an earlier snapshot.
    if (!isDeepStrictEqual(job, await inspectRecord(options, jobId))) return blocked;
    if (proof.delivery && (proof.delivery.mode !== "automatic" || proof.delivery.targetLibraryPath !== targetLibraryPath)) return blocked;
    if (job.state === "verified") {
      const progress = publishProgress(job, jobId, proof);
      const target = job.createdTarget!;
      return {
        deliveryProgress: deliveryProgress(job, proof), status: "historical" as const, currentTargetVerified: false, reasons: [],
        receipt: { ...resume, handoffEvidence: "handoffEvidence" in progress ? progress.handoffEvidence : undefined, createdTarget: target, semanticReadback: job.result!.semanticReadback,
          ...(job.assisted === true ? { assisted: true } : {}) },
        deliveryGuidance: deliveryGuidance(job),
      };
    }
    const pendingInspection = {
      ...blocked, deliveryProgress: { ...deliveryProgress(job, proof), state: "blocked" },
      next: { tool: "artifact.publish.status", arguments: { jobId },
        instruction: "Inspect only the existing job. Do not prepare another import or switch routes." },
    };
    if (job.state === "awaiting-confirmation" && job.nextAction === "confirm" && !job.delivery && !job.dispatchError
      && !job.reconciliation && !job.error && !job.result && !job.observedTarget && !job.createdTarget
      && options.canonicalRecovery && options.projectPublisher) {
      await options.canonicalRecovery.assertClear();
      if (!sameStoredJob(options.projectPublisher.getPublishJob(jobId), job)) return pendingInspection;
      return {
        deliveryProgress: deliveryProgress(job, proof), status: "awaiting-confirmation" as const, jobId, currentTargetVerified: false, reasons: [],
        deliveryGuidance: { ...readinessGuidance(false), jobId },
        next: { tool: "editor.native.handoff.readiness", arguments: { operation: "createFreshProject", targetLibraryPath },
          instruction: "Check prerequisites, then obtain explicit approval for this same job. Do not prepare another import." },
      };
    }
    if (job.state !== "verification-pending" || job.reconciliation?.sender === "active-or-interrupted"
      || job.error?.code === "PUBLISH_EVIDENCE_UNAVAILABLE" || !options.canonicalRecovery || !options.projectPublisher) return pendingInspection;
    const active = options.projectPublisher.getPublishJob(jobId);
    if (!sameStoredJob(durablePublishJob(active), job)) return pendingInspection;
    const local = await options.projectPublisher.loadPublishJob(jobId);
    if (active.state === "awaiting-user") {
      if (!job.assisted || !reviewed || !active.assistance || !isDeepStrictEqual(active.assistance.destination, reviewed)
        || job.reconciliation?.sender !== "sender-settled" || local.state !== "awaiting-user"
        || !("recoveryReservation" in local) || deliveryGuidance(local).retryScope !== "same-job-open-and-verify") return pendingInspection;
      onPending?.(active);
      return {
        deliveryProgress: deliveryProgress(active, proof), status: "awaiting-user" as const, currentTargetVerified: false, reasons: [],
        assistance: active.assistance, deliveryGuidance: deliveryGuidance(local),
        next: { tool: "artifact.publish.execute", arguments: { jobId, resume },
          instruction: "After the reviewed Save, obtain separate approval to open and verify. Add confirm, confirmVerification and confirmAssistedSave set to true. Never reopen the XML." },
      };
    }
    if (job.assisted) return pendingInspection;
    if (local.jobId !== jobId || local.state !== job.state || local.sourceTransactionId !== sourceTransactionId
      || local.artifactDigest !== artifactDigest || local.targetLibraryPath !== targetLibraryPath || local.sourcePath !== artifactPath
      || !("recoveryReservation" in local) || deliveryGuidance(local).nextAction !== "confirm-verification") return pendingInspection;
    onPending?.(job);
    return {
      deliveryProgress: deliveryProgress(job, proof), status: "verification-pending" as const, currentTargetVerified: false,
      reasons: [], deliveryGuidance: deliveryGuidance(local),
      next: { tool: "artifact.publish.execute", arguments: { jobId, resume },
        instruction: "Obtain explicit approval for readback only, then add confirm=true and confirmVerification=true." },
    };
  } catch {
    return blocked;
  }
}
