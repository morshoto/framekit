import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { publishQaRecord } from "./atomic-record.js";
import { readQaRecord } from "./read-record.js";
import { inspectRun, type QaRunManifest } from "./run-store.js";

export interface QaReuseEvidenceIdentity {
  candidateCommit: string;
  candidateTree: string;
  packageDigest: string;
  mcpDigest: string;
  pluginDigest: string;
  extensionDigest: string;
  artifactDigest: string;
  sourceDigest: string;
  targetDigest: string;
  runtimeFingerprint: string;
  semanticFingerprint: string;
  operation: "rough-cut-publish";
}

export type QaEvidenceClass = "headed-native" | "headless-only" | "simulated-receiver";
export type QaPriorDispatchState = "NOT_DISPATCHED" | "UNKNOWN_AFTER_DISPATCH" | "DISPATCHED";
export type QaReadbackStatus = "verified" | "pending" | "failed" | "none";
export type QaNativeQuiescence = "verified" | "unproven";

export interface QaPriorEvidenceRecord {
  schemaVersion: 1;
  qaRunId: string;
  evidenceClass: QaEvidenceClass;
  identity: QaReuseEvidenceIdentity;
  authorizationDigest: string | null;
  createdTargetId: string | null;
  dispatch: QaPriorDispatchState;
  readbackStatus: QaReadbackStatus;
  nativeQuiescence: QaNativeQuiescence;
}

export interface QaEvidenceReuseInput {
  candidate: QaReuseEvidenceIdentity;
  prior: QaPriorEvidenceRecord;
}

export type QaReuseIdentityKey = Exclude<keyof QaReuseEvidenceIdentity, "operation">;

export type QaEvidenceReuseReason =
  | "exact-headed-native-evidence-match"
  | "uncertain-dispatch-retained"
  | "current-run-dispatch-uncertain"
  | "native-quiescence-unproven"
  | "non-native-evidence-not-reusable"
  | "identity-mismatch"
  | "incomplete-native-proof"
  | "readback-failed"
  | "readback-pending-verification-only";

export type QaEvidenceReuseNextAction =
  | "reuse-prior-evidence"
  | "verification-only-resume"
  | "require-separate-authorized-operation"
  | "inspect-and-recover-reservation";

export interface QaEvidenceReuseDecision {
  decision: "reusable" | "invalidated";
  reason: QaEvidenceReuseReason;
  invalidatedFields: QaReuseIdentityKey[];
  nextAction: QaEvidenceReuseNextAction;
  dispatchAllowed: false;
  replayAllowed: false;
}

export interface QaEvidenceReuseRecord extends QaEvidenceReuseDecision {
  schemaVersion: 2;
  priorIdentity: QaReuseEvidenceIdentity;
  priorDispatch: QaPriorDispatchState;
  priorNativeQuiescence: QaNativeQuiescence;
  currentDispatch: "NOT_DISPATCHED" | "UNKNOWN_AFTER_DISPATCH";
  qaRunId: string;
  priorQaRunId: string;
  priorEvidenceClass: QaEvidenceClass;
  priorAuthorizationDigest: string | null;
  createdTargetId: string | null;
  readbackStatus: QaReadbackStatus;
  candidateIdentity: QaReuseEvidenceIdentity;
  scope: "evidence-reuse-assessment";
}

const commitFields = ["candidateCommit", "candidateTree"] as const;
const digestFields = [
  "packageDigest", "mcpDigest", "pluginDigest", "extensionDigest",
  "artifactDigest", "sourceDigest", "targetDigest",
  "runtimeFingerprint", "semanticFingerprint",
] as const;
const identityComparisonFields: readonly QaReuseIdentityKey[] = [...commitFields, ...digestFields];
const identityFields = [...identityComparisonFields, "operation"] as const;
const manifestSharedFields: ReadonlyArray<keyof QaRunManifest & keyof QaReuseEvidenceIdentity> = [
  "candidateCommit", "candidateTree", "packageDigest", "mcpDigest",
  "pluginDigest", "extensionDigest", "artifactDigest", "sourceDigest",
  "targetDigest", "operation",
];
const validEvidenceClasses = new Set<QaEvidenceClass>(["headed-native", "headless-only", "simulated-receiver"]);
const validDispatches = new Set<QaPriorDispatchState>(["NOT_DISPATCHED", "UNKNOWN_AFTER_DISPATCH", "DISPATCHED"]);
const validReadbacks = new Set<QaReadbackStatus>(["verified", "pending", "failed", "none"]);
const validQuiescence = new Set<QaNativeQuiescence>(["verified", "unproven"]);
function isHex(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
}

function canonicalizeIdentity(identity: QaReuseEvidenceIdentity): QaReuseEvidenceIdentity {
  return {
    candidateCommit: identity.candidateCommit,
    candidateTree: identity.candidateTree,
    packageDigest: identity.packageDigest,
    mcpDigest: identity.mcpDigest,
    pluginDigest: identity.pluginDigest,
    extensionDigest: identity.extensionDigest,
    artifactDigest: identity.artifactDigest,
    sourceDigest: identity.sourceDigest,
    targetDigest: identity.targetDigest,
    runtimeFingerprint: identity.runtimeFingerprint,
    semanticFingerprint: identity.semanticFingerprint,
    operation: identity.operation,
  };
}

function validateIdentity(value: unknown, errorCode: string): asserts value is QaReuseEvidenceIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(errorCode);
  const item = value as Record<string, unknown>;
  if (Object.keys(item).length !== identityFields.length || identityFields.some(key => !(key in item))) {
    throw new Error(errorCode);
  }
  if (commitFields.some(key => !isHex(item[key], 40))) throw new Error(errorCode);
  if (digestFields.some(key => !isHex(item[key], 64))) throw new Error(errorCode);
  if (item.operation !== "rough-cut-publish") throw new Error(errorCode);
}

function validatePriorRecord(value: unknown): asserts value is QaPriorEvidenceRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("QA_REUSE_INPUT_INVALID");
  const item = value as Record<string, unknown>;
  const expectedKeys = "authorizationDigest,createdTargetId,dispatch,evidenceClass,identity,nativeQuiescence,qaRunId,readbackStatus,schemaVersion";
  if (Object.keys(item).sort().join(",") !== expectedKeys || item.schemaVersion !== 1) {
    throw new Error("QA_REUSE_INPUT_INVALID");
  }
  if (typeof item.qaRunId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.qaRunId)) {
    throw new Error("QA_REUSE_INPUT_INVALID");
  }
  if (!validEvidenceClasses.has(item.evidenceClass as QaEvidenceClass)) throw new Error("QA_REUSE_INPUT_INVALID");
  validateIdentity(item.identity, "QA_REUSE_INPUT_INVALID");
  if (item.authorizationDigest !== null && !isHex(item.authorizationDigest, 64)) throw new Error("QA_REUSE_INPUT_INVALID");
  if (item.createdTargetId !== null && (typeof item.createdTargetId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(item.createdTargetId))) {
    throw new Error("QA_REUSE_INPUT_INVALID");
  }
  if (!validDispatches.has(item.dispatch as QaPriorDispatchState)) throw new Error("QA_REUSE_INPUT_INVALID");
  if (!validReadbacks.has(item.readbackStatus as QaReadbackStatus)) throw new Error("QA_REUSE_INPUT_INVALID");
  if (!validQuiescence.has(item.nativeQuiescence as QaNativeQuiescence)) throw new Error("QA_REUSE_INPUT_INVALID");
}

function validateInput(value: unknown): asserts value is QaEvidenceReuseInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("QA_REUSE_INPUT_INVALID");
  const item = value as Record<string, unknown>;
  if (Object.keys(item).sort().join(",") !== "candidate,prior") throw new Error("QA_REUSE_INPUT_INVALID");
  validateIdentity(item.candidate, "QA_REUSE_INPUT_INVALID");
  validatePriorRecord(item.prior);
}

/** Assess whether prior evidence can be reused; never authorizes or replays a native operation. */
export function assessQaEvidenceReuse(input: QaEvidenceReuseInput): QaEvidenceReuseDecision {
  validateInput(input);
  const invalidatedFields = identityComparisonFields.filter(key => input.candidate[key] !== input.prior.identity[key]);
  const make = (
    decision: "reusable" | "invalidated",
    reason: QaEvidenceReuseReason,
    nextAction: QaEvidenceReuseNextAction,
  ): QaEvidenceReuseDecision => ({
    decision,
    reason,
    invalidatedFields,
    nextAction,
    dispatchAllowed: false,
    replayAllowed: false,
  });

  if (input.prior.dispatch === "UNKNOWN_AFTER_DISPATCH") {
    return make("invalidated", "uncertain-dispatch-retained", "inspect-and-recover-reservation");
  }
  if (input.prior.nativeQuiescence !== "verified") {
    return make("invalidated", "native-quiescence-unproven", "inspect-and-recover-reservation");
  }
  if (input.prior.evidenceClass !== "headed-native") {
    return make("invalidated", "non-native-evidence-not-reusable", "require-separate-authorized-operation");
  }
  if (invalidatedFields.length > 0) {
    return make("invalidated", "identity-mismatch", "require-separate-authorized-operation");
  }
  if (input.prior.dispatch !== "DISPATCHED" || input.prior.authorizationDigest === null || input.prior.createdTargetId === null) {
    return make("invalidated", "incomplete-native-proof", "require-separate-authorized-operation");
  }
  if (input.prior.readbackStatus === "failed") {
    return make("invalidated", "readback-failed", "require-separate-authorized-operation");
  }
  if (input.prior.readbackStatus === "none") {
    return make("invalidated", "incomplete-native-proof", "require-separate-authorized-operation");
  }
  if (input.prior.readbackStatus === "pending") {
    return make("invalidated", "readback-pending-verification-only", "verification-only-resume");
  }
  return make("reusable", "exact-headed-native-evidence-match", "reuse-prior-evidence");
}

function buildRecord(
  qaRunId: string,
  bound: QaEvidenceReuseInput,
  currentDispatch: QaEvidenceReuseRecord["currentDispatch"],
): QaEvidenceReuseRecord {
  if (qaRunId === bound.prior.qaRunId) throw new Error("QA_REUSE_INPUT_INVALID");
  const evaluated = assessQaEvidenceReuse(bound);
  const decision: QaEvidenceReuseDecision = currentDispatch === "UNKNOWN_AFTER_DISPATCH"
    ? {
        decision: "invalidated",
        reason: "current-run-dispatch-uncertain",
        invalidatedFields: evaluated.invalidatedFields,
        nextAction: "inspect-and-recover-reservation",
        dispatchAllowed: false,
        replayAllowed: false,
      }
    : evaluated;

  const record: QaEvidenceReuseRecord = {
    schemaVersion: 2,
    currentDispatch,
    priorIdentity: canonicalizeIdentity(bound.prior.identity),
    priorDispatch: bound.prior.dispatch,
    priorNativeQuiescence: bound.prior.nativeQuiescence,
    qaRunId,
    priorQaRunId: bound.prior.qaRunId,
    priorEvidenceClass: bound.prior.evidenceClass,
    priorAuthorizationDigest: bound.prior.authorizationDigest,
    createdTargetId: bound.prior.createdTargetId,
    readbackStatus: bound.prior.readbackStatus,
    candidateIdentity: canonicalizeIdentity(bound.candidate),
    ...decision,
    scope: "evidence-reuse-assessment",
  };
  return record;
}

// Recompute the decision from the complete, sanitized observation. Version 1
// omitted prior identity and dispatch facts, so it cannot establish equivalence.
function validatePersistedRecord(value: unknown, manifest: QaRunManifest): QaEvidenceReuseRecord {
  try {
    const item = value as QaEvidenceReuseRecord;
    if (item.currentDispatch !== "NOT_DISPATCHED" && item.currentDispatch !== "UNKNOWN_AFTER_DISPATCH") {
      throw new Error();
    }
    const input = {
      candidate: item.candidateIdentity,
      prior: {
        schemaVersion: 1 as const,
        qaRunId: item.priorQaRunId,
        evidenceClass: item.priorEvidenceClass,
        authorizationDigest: item.priorAuthorizationDigest,
        createdTargetId: item.createdTargetId,
        identity: item.priorIdentity,
        dispatch: item.priorDispatch,
        nativeQuiescence: item.priorNativeQuiescence,
        readbackStatus: item.readbackStatus,
      },
    };
    const expected = buildRecord(manifest.qaRunId, input, item.currentDispatch);
    if (!isDeepStrictEqual(value, expected)
      || manifestSharedFields.some(key => input.candidate[key] !== manifest[key])) throw new Error();
    return expected;
  } catch {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
}

// The local runner can only record NOT_DISPATCHED or UNKNOWN_AFTER_DISPATCH.
// A supplied external observation must never override a local run with that ID.
async function requireExternalPrior(root: string, id: string, code: string): Promise<void> {
  try {
    await lstat(join(root, id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  throw new Error(code);
}

/** Persist one sanitized evidence-reuse assessment for a QA run; never authorizes or replays dispatch. */
export async function recordQaEvidenceReuseAssessment(
  root: string,
  qaRunId: string,
  input: QaEvidenceReuseInput,
): Promise<QaEvidenceReuseRecord> {
  const bound = structuredClone(input);
  validateInput(bound);
  const run = await inspectRun(root, qaRunId);
  if (manifestSharedFields.some(key => bound.candidate[key] !== run.manifest[key])) {
    throw new Error("QA_RUN_IDENTITY_MISMATCH");
  }
  const record = buildRecord(qaRunId, bound, run.dispatch);
  await requireExternalPrior(root, record.priorQaRunId, "QA_REUSE_INPUT_INVALID");
  const path = join(root, qaRunId, "evidence-reuse.json");
  try {
    await publishQaRecord(path, `${JSON.stringify(record)}\n`);
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readQaEvidenceReuseAssessment(root, qaRunId);
    if (existing && isDeepStrictEqual(existing, record)) return existing;
    throw new Error("QA_REUSE_EVIDENCE_CONFLICT");
  }
}

/** Read one persisted evidence-reuse assessment for a QA run. */
export async function readQaEvidenceReuseAssessment(root: string, qaRunId: string): Promise<QaEvidenceReuseRecord | null> {
  const run = await inspectRun(root, qaRunId);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readQaRecord(join(root, qaRunId, "evidence-reuse.json")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof Error && error.message === "QA_RUN_UNSAFE_PATH") throw error;
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  const record = validatePersistedRecord(parsed, run.manifest);
  await requireExternalPrior(root, record.priorQaRunId, "QA_REUSE_EVIDENCE_CORRUPT");
  if (record.currentDispatch === "UNKNOWN_AFTER_DISPATCH" && run.dispatch !== record.currentDispatch) {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  if (run.dispatch === "UNKNOWN_AFTER_DISPATCH") {
    return {
      ...record,
      currentDispatch: run.dispatch,
      decision: "invalidated",
      reason: "current-run-dispatch-uncertain",
      nextAction: "inspect-and-recover-reservation",
      dispatchAllowed: false,
      replayAllowed: false,
    };
  }
  return record;
}
