import { createHash } from "node:crypto";
import type { WorkflowOperation } from "../domain/editing.js";
import type { EditorPort } from "../domain/ports.js";
import type { ContextRevision } from "../domain/primitives.js";
import type { ProjectSnapshot } from "../domain/project.js";
import type { ProjectService } from "../application/project-service.js";
import { sameRevision } from "../context/revision.js";
import { canonicalSnapshotDigest } from "../timeline/snapshot-digest.js";

// This guard only serializes callers sharing one adapter instance. Native providers
// still own durable cross-process exclusion, receiver completion and recovery.
const writes = new WeakMap<EditorPort, "active" | "uncertain">();

export async function withEditorWrite<T>(adapter: EditorPort, work: () => Promise<T>): Promise<T> {
  if (writes.get(adapter) === "uncertain") throw new Error("RECOVERY_REQUIRED: prior write or restoration is unresolved");
  if (writes.has(adapter)) throw new Error("WRITE_IN_PROGRESS: another editor mutation is pending verification");
  writes.set(adapter, "active");
  try {
    return await work();
  } finally {
    if (writes.get(adapter) === "active") writes.delete(adapter);
  }
}

export function recoveryRequired(adapter: EditorPort, cause: unknown): Error {
  writes.set(adapter, "uncertain");
  return new Error(`RECOVERY_REQUIRED: ${String(cause)}`, { cause });
}

export function committedRevision(value: ContextRevision | void, before: ContextRevision): ContextRevision {
  if (!value || typeof value.id !== "string" || !value.id.trim() || !Number.isSafeInteger(value.sequence)
    || value.sequence < 0 || typeof value.timestamp !== "string" || !value.timestamp.trim()
    || sameRevision(value, before)) throw new Error("READ_AFTER_WRITE_FAILED: missing or stale commit receipt");
  return structuredClone(value);
}

/** Keep analysis caches out of the baseline but bind the observed source bytes and media types. */
export function transactionDigest(snapshot: ProjectSnapshot): string {
  const sources = snapshot.media.map(({ mediaId, sourceDigest, mediaKind, duration }) => ({ mediaId, sourceDigest, mediaKind, duration }));
  return createHash("sha256").update(canonicalSnapshotDigest(snapshot)).update(JSON.stringify(sources)).digest("hex");
}

export async function restoreAndVerify(
  adapter: EditorPort, project: ProjectService, before: ProjectSnapshot, expectedRevision: ContextRevision,
): Promise<ProjectSnapshot> {
  try {
    await adapter.restore(structuredClone(before), structuredClone(expectedRevision));
    const actual = await project.inspectProject();
    if (transactionDigest(before) !== transactionDigest(actual)) {
      throw new Error("ROLLBACK_FAILED: restored canonical digest does not match pre-edit state");
    }
    return actual;
  } catch (cause) {
    throw recoveryRequired(adapter, cause);
  }
}

/** A changed snapshot alone cannot prove that this transaction owns a write or that dispatch is terminal. */
export async function compensateFailedDispatch(
  adapter: EditorPort, project: ProjectService, before: ProjectSnapshot, operations: WorkflowOperation[],
  dispatchRevision: ContextRevision, failure: unknown, code: string,
): Promise<never> {
  try {
    const observed = await project.inspectProject();
    if (observed.projectId !== before.projectId || observed.timeline.id !== before.timeline.id
      || sameRevision(observed.revision, before.revision) || !sameRevision(dispatchRevision, before.revision)
      || await adapter.ownsFailedTransaction?.(structuredClone(operations), dispatchRevision, structuredClone(observed)) !== true) {
      throw new Error("dispatch outcome or ownership is unknown");
    }
    await restoreAndVerify(adapter, project, before, observed.revision);
  } catch (cause) {
    throw recoveryRequired(adapter, new Error(`${code}: ${String(failure)}; ${String(cause)}`, { cause }));
  }
  throw new Error(`${code}: ${String(failure)}; transaction was rolled back`, { cause: failure });
}
