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
  schemaVersion: 1;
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
const validReasons = new Set<QaEvidenceReuseReason>([
  "exact-headed-native-evidence-match",
  "uncertain-dispatch-retained",
  "current-run-dispatch-uncertain",
  "native-quiescence-unproven",
  "non-native-evidence-not-reusable",
  "identity-mismatch",
  "incomplete-native-proof",
  "readback-failed",
  "readback-pending-verification-only",
]);
const validNextActions = new Set<QaEvidenceReuseNextAction>([
  "reuse-prior-evidence",
  "verification-only-resume",
  "require-separate-authorized-operation",
  "inspect-and-recover-reservation",
]);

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

function validatePersistedRecord(value: unknown, manifest: QaRunManifest): QaEvidenceReuseRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  const item = value as Record<string, unknown>;
  const expectedKeys = [
    "candidateIdentity", "createdTargetId", "decision", "dispatchAllowed",
    "invalidatedFields", "nextAction", "priorAuthorizationDigest", "priorEvidenceClass",
    "priorQaRunId", "qaRunId", "readbackStatus", "reason", "replayAllowed", "schemaVersion", "scope",
  ].join(",");
  if (Object.keys(item).sort().join(",") !== expectedKeys || item.schemaVersion !== 1) {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  if (item.qaRunId !== manifest.qaRunId) throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  if (typeof item.priorQaRunId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.priorQaRunId)) {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  if (!validEvidenceClasses.has(item.priorEvidenceClass as QaEvidenceClass)) throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  if (item.priorAuthorizationDigest !== null && !isHex(item.priorAuthorizationDigest, 64)) {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  if (item.createdTargetId !== null && (typeof item.createdTargetId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(item.createdTargetId))) {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  if (!validReadbacks.has(item.readbackStatus as QaReadbackStatus)) throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  validateIdentity(item.candidateIdentity, "QA_REUSE_EVIDENCE_CORRUPT");
  const candidate = item.candidateIdentity as QaReuseEvidenceIdentity;
  if (manifestSharedFields.some(key => candidate[key] !== manifest[key])) throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  if (item.decision !== "reusable" && item.decision !== "invalidated") throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  if (!validReasons.has(item.reason as QaEvidenceReuseReason)) throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  if (!validNextActions.has(item.nextAction as QaEvidenceReuseNextAction)) throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  if (!Array.isArray(item.invalidatedFields) || item.invalidatedFields.some(field => !identityComparisonFields.includes(field as QaReuseIdentityKey))) {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  if (item.scope !== "evidence-reuse-assessment" || item.dispatchAllowed !== false || item.replayAllowed !== false) {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  if (item.decision === "reusable") {
    if (
      item.priorEvidenceClass !== "headed-native"
      || item.readbackStatus !== "verified"
      || item.priorAuthorizationDigest === null
      || item.createdTargetId === null
      || (item.invalidatedFields as QaReuseIdentityKey[]).length > 0
      || item.reason !== "exact-headed-native-evidence-match"
      || item.nextAction !== "reuse-prior-evidence"
    ) {
      throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
    }
  } else if (item.reason === "exact-headed-native-evidence-match" || item.nextAction === "reuse-prior-evidence") {
    throw new Error("QA_REUSE_EVIDENCE_CORRUPT");
  }
  return {
    ...(item as unknown as QaEvidenceReuseRecord),
    candidateIdentity: canonicalizeIdentity(candidate),
  };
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
  const evaluated = assessQaEvidenceReuse(bound);
  const decision: QaEvidenceReuseDecision = run.dispatch === "UNKNOWN_AFTER_DISPATCH"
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
    schemaVersion: 1,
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
  const path = join(root, qaRunId, "evidence-reuse.json");
  try {
    await publishQaRecord(path, `${JSON.stringify(record)}\n`);
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readQaEvidenceReuseAssessment(root, qaRunId);
    if (existing && JSON.stringify(existing) === JSON.stringify(record)) return existing;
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
  if (run.dispatch === "UNKNOWN_AFTER_DISPATCH") {
    return {
      ...record,
      decision: "invalidated",
      reason: "current-run-dispatch-uncertain",
      nextAction: "inspect-and-recover-reservation",
      dispatchAllowed: false,
      replayAllowed: false,
    };
  }
  return record;
}
