import { isDeepStrictEqual } from "node:util";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { resumeSchema } from "../publish-resume.js";
import type { Gate } from "../workflow-capabilities.js";
import type { DeliveryGuidance } from "./delivery-guidance.js";

// Internal, already evaluated observations. Never accept tool arguments as proof.
// The integration owner supplies the expected scope independently of either snapshot.
const scopeKeys = ["searchV2Fingerprint", "publishV3Fingerprint", "job", "xmlDigest", "manifestDigest",
  "destination", "parent", "event", "project", "builds", "focus", "readback", "epoch"] as const;
type Scope = Record<typeof scopeKeys[number], string>;
type Attempt = Pick<DeliveryGuidance, "jobId" | "dispatchCertainty" | "nextAction" | "retryScope"> & {
  attemptId: string;
  operationId: string;
  phase: "prepared" | "approved" | "preflight" | "rejected-before-dispatch" | "dispatch-claimed"
    | "possibly-dispatched" | "acknowledged" | "verification-pending" | "verified";
  acknowledgment: "not-sent" | "unknown" | "acknowledged";
  verification: "unavailable" | "pending" | "verified";
};
type JobObservation = "matched-active-sequence-failure" | "independently-verified"
  | "missing" | "corrupt" | "conflicting" | "stale-writer" | "missing-ack" | "ambiguous";
const localActions = ["edit", "retrieve", "xmlGeneration"] as const;
type Action = typeof localActions[number] | "inspect" | "request-operator" | "confirm-verification"
  | "dispatch" | "repeat-import" | "release-reservation";

export interface RecoverySnapshot {
  search?: { fingerprint: string; observation: "preboot-no-query" | "unknown" };
  publish?: { fingerprint: string; job: JobObservation };
  local?: Partial<Record<typeof localActions[number], Gate>>;
  build?: "aligned" | "mismatch";
  console?: "locked" | "unlocked";
  scope?: Scope;
  now?: number;
  eligibility?: {
    version: 1;
    eligibility: "eligible" | "simulation-only" | "blocked";
    nativeEligible: boolean;
    expectedScope: Scope;
    enforcement: { epoch: string; from: number; until: number; valid: boolean };
    uncoveredWriters: readonly string[];
    missingEvidence: readonly string[];
  };
  attemptId?: string;
  operationId?: string;
  jobId?: string;
  owner?: "current" | "previous-process";
  attempt?: Attempt;
}

const jobObservations: Record<JobObservation | "identity-unbound", string> = {
  "identity-unbound": "The publish record lacks a distinct identity matching the supplied evidence.",
  "matched-active-sequence-failure": "Saved execute response and matched source indicate ACTIVE_SEQUENCE_UNAVAILABLE before delivery. Historical simulation observed zero document opens. A stale writer could overwrite a later attempt. No overwrite was established here.",
  "independently-verified": "Independent, operation-bound readback verified historical delivery only.",
  missing: "No saved job is available.",
  corrupt: "The saved job cannot be decoded.",
  conflicting: "The job and receipt identities conflict.",
  "stale-writer": "A stale writer could have replaced dispatch evidence.",
  "missing-ack": "The receiver acknowledgment is missing.",
  ambiguous: "The dispatch history is incomplete.",
};

function historicalRecords({ search, publish, scope }: RecoverySnapshot) {
  const retained = { reservation: "retain", clearance: "unavailable", nextAction: "inspect" } as const;
  const distinct = search?.fingerprint !== publish?.fingerprint;
  const searchBound = distinct && present(search?.fingerprint)
    && (!scope || scope.searchV2Fingerprint === search?.fingerprint);
  const publishBound = distinct && present(publish?.fingerprint)
    && (!scope || scope.publishV3Fingerprint === publish?.fingerprint);
  const preboot = searchBound && search?.observation === "preboot-no-query";
  const job = !publishBound ? "identity-unbound"
    : publish && typeof publish.job === "string" && Object.hasOwn(jobObservations, publish.job) ? publish.job : "ambiguous";
  const verified = job === "independently-verified";
  const matched = job === "matched-active-sequence-failure";
  return [
    ...search ? [{
      ...retained, record: "search-v2", kind: "native.searchmedia", version: 2,
      source: preboot ? "reservation-and-boot-chronology" : "reservation",
      observation: preboot
        ? "The reservation predates boot and contains no executable query. Original volatile work cannot survive continuously across boot. Restored requests and prior focus or Return effects remain unknown."
        : "Original search stage and effects are unknown.",
      recordedInvocation: "unknown", historicalOutcome: "unknown",
      missingEvidence: [...searchBound ? [] : ["search-record-identity"],
        "original-request-and-focus-trace", "receiver-terminality", "restored-writer-exclusion", "independent-target-outcome"],
    } as const] : [],
    ...publish ? [{
      ...retained, record: "publish-v3", kind: "native.publish", version: 3,
      source: matched ? "saved-execute-matched-source-and-simulation" : verified ? "independent-readback" : "job-inspection",
      code: job, observation: jobObservations[job],
      recordedInvocation: matched ? "failed-before-document-open" : "unknown",
      historicalOutcome: verified ? "verified" : "ambiguous-dispatch",
      missingEvidence: [...publishBound ? [] : ["publish-record-identity"],
        // Observing the delivered target cannot account for later attempts.
        "authenticated-dispatch-history", ...verified ? [] : ["independent-target-outcome"],
        "receiver-terminality", "legacy-writer-exclusion"],
    } as const] : [],
  ];
}

const conditions = {
  "build-mismatch": "The loaded extension and runtime must report matching builds.",
  "build-unknown": "Obtain independent evidence of loaded build alignment.",
  "console-locked": "The operator must unlock the active console.",
  "console-unknown": "Obtain confirmation of an unlocked active console.",
  "decision-missing": "Obtain a reviewed isolation decision for this exact destination and retained records.",
  "simulation-only": "Only the simulated route was evaluated. Obtain an independently reviewed native decision.",
  "decision-blocked": "The isolation owner must supply a new affirmative decision.",
  "scope-conflict": "Obtain matching job, destination and distinct retained record fingerprints.",
  "epoch-changed": "Obtain a decision bound to the current enforcement epoch.",
  "decision-expired": "Obtain a fresh validity window from the isolation owner.",
  "uncovered-writers": "Independently demonstrate exclusion of queued, restored and legacy writers.",
  "continuous-enforcement": "Demonstrate uninterrupted enforcement through dispatch and verification.",
  "artifact-binding": "Match the exact approved XML and manifest digests to this edit.",
  "destination-binding": "Confirm the approved destination and parent identity under continuous control.",
  "status-first": "Inspect the original saved job and satisfy its resume requirements before requesting readback.",
  "missing-evidence": "Supply the isolation owner's outstanding independent evidence.",
  "attempt-unbound": "Obtain matching saved job and attempt evidence.",
  "ownership-unavailable": "Only the existing owner can confirm same-job verification.",
  "dispatch-unknown": "Wait for a correlated receiver receipt or independent target readback.",
  "pre-dispatch-rejected": "Review the rejected prerequisite and obtain fresh approval through normal gates.",
  "acknowledged": "Wait for the same job to permit verification or supply verified readback.",
} as const;
type Condition = keyof typeof conditions;
const present = (value?: string) => typeof value === "string" && value.trim().length > 0;

function jobConflictsWithScope({ scope, jobId, attempt }: RecoverySnapshot) {
  return !!scope && ((jobId !== undefined && jobId !== scope.job)
    || (!!attempt && attempt.jobId !== scope.job));
}

function isolationBlockers(s: RecoverySnapshot): Condition[] {
  const d = s.eligibility;
  if (!d) return ["decision-missing"];
  const reasons: Condition[] = [];
  const { enforcement, expectedScope } = d;
  if (d.eligibility === "simulation-only") reasons.push("simulation-only");
  if (d.version !== 1 || d.eligibility !== "eligible" || d.nativeEligible !== true || enforcement?.valid !== true) {
    if (d.eligibility !== "simulation-only") reasons.push("decision-blocked");
  }
  if (!s.scope || jobConflictsWithScope(s) || !scopeKeys.every(key => present(s.scope?.[key])) || !isDeepStrictEqual(s.scope, expectedScope)
      || s.scope.searchV2Fingerprint !== s.search?.fingerprint || s.scope.publishV3Fingerprint !== s.publish?.fingerprint
      || s.scope.searchV2Fingerprint === s.scope.publishV3Fingerprint) reasons.push("scope-conflict");
  if (!present(s.scope?.epoch) || enforcement?.epoch !== s.scope?.epoch) reasons.push("epoch-changed");
  if (s.now === undefined || !Number.isSafeInteger(s.now) || !Number.isSafeInteger(enforcement?.from)
      || !Number.isSafeInteger(enforcement?.until) || s.now < enforcement.from || s.now >= enforcement.until) {
    reasons.push("decision-expired");
  }
  if (!Array.isArray(d.uncoveredWriters) || d.uncoveredWriters.length) reasons.push("uncovered-writers");
  if (!Array.isArray(d.missingEvidence)) reasons.push("missing-evidence");
  else for (const key of d.missingEvidence) {
    switch (key) {
      case "continuous-enforcement": reasons.push("continuous-enforcement"); break;
      case "xmlDigest": case "manifestDigest": reasons.push("artifact-binding"); break;
      case "parent": case "destination": reasons.push("destination-binding"); break;
      case "epoch": reasons.push("epoch-changed"); break;
      case "validity": reasons.push("decision-expired"); break;
      default: reasons.push("missing-evidence");
    }
  }
  return [...new Set(reasons)];
}

function inspectAttempt(s: RecoverySnapshot, legacy?: unknown) {
  const a = s.attempt;
  if (!a && s.attemptId === undefined && s.jobId === undefined && s.operationId === undefined) {
    return { outcome: "not-supplied" } as const;
  }
  const conflict = { outcome: "unknown", reason: "attempt-unbound" } as const;
  if (!a || jobConflictsWithScope(s) || !present(s.attemptId) || !present(s.operationId) || !present(s.jobId)
      || a.attemptId !== s.attemptId || a.operationId !== s.operationId || a.jobId !== s.jobId) return conflict;
  if (legacy !== undefined) {
    const g = legacy as Partial<DeliveryGuidance>;
    if (g?.jobId !== a.jobId || g.nextAction !== a.nextAction || g.dispatchCertainty !== a.dispatchCertainty
        || g.retryScope !== a.retryScope || g.verificationRequired !== (a.verification === "pending" || a.dispatchCertainty === "unknown")) return conflict;
  }
  if (a.phase === "verified" && a.dispatchCertainty === "verified" && a.acknowledgment === "acknowledged"
      && a.verification === "verified" && a.nextAction === "none" && a.retryScope === "none") {
    return { outcome: "verified" } as const;
  }
  if (a.retryScope !== "observation-only") return conflict;
  if (a.phase === "rejected-before-dispatch" && a.dispatchCertainty === "not-sent" && a.acknowledgment === "not-sent"
      && a.nextAction === "inspect" && a.verification === "unavailable") {
    return { outcome: "pre-dispatch-rejected", reason: "pre-dispatch-rejected" } as const;
  }
  if (a.phase === "dispatch-claimed" || a.phase === "possibly-dispatched") {
    return { outcome: "dispatch-unknown", reason: "dispatch-unknown" } as const;
  }
  if ((a.phase !== "verification-pending" && a.phase !== "acknowledged") || a.acknowledgment !== "acknowledged"
      || a.dispatchCertainty !== "acknowledged" || a.verification !== "pending") return conflict;
  if (s.owner !== "current") return { outcome: "acknowledged", reason: "ownership-unavailable" } as const;
  if (a.nextAction === "confirm-verification") return { outcome: "acknowledged", verificationOnly: true } as const;
  return { outcome: "acknowledged", reason: "acknowledged" } as const;
}

export function diagnoseRecovery(snapshot: RecoverySnapshot, result?: CallToolResult) {
  const environment: Condition[] = [];
  if (snapshot.build !== "aligned") environment.push(snapshot.build === "mismatch" ? "build-mismatch" : "build-unknown");
  if (snapshot.console !== "unlocked") environment.push(snapshot.console === "locked" ? "console-locked" : "console-unknown");
  const reasons = [...environment, ...isolationBlockers(snapshot)];
  const evidence = inspectAttempt(snapshot, result?._meta?.["framekit/delivery"]);
  const pending = "verificationOnly" in evidence && evidence.verificationOnly;
  const veto = pending && result && !allowsReadback(result, snapshot.jobId);
  const verify = pending && !environment.length && !veto;
  const reason = veto ? "status-first" as const : evidence.reason;
  const attempt = { outcome: evidence.outcome, ...(reason ? { reason } : {}) };
  const availableActions: Action[] = ["inspect"];
  const blockedActions: Action[] = ["dispatch", "repeat-import", "release-reservation"];
  for (const action of localActions) {
    (snapshot.local?.[action] === "ready" ? availableActions : blockedActions).push(action);
  }
  if (reasons.length || attempt.reason) availableActions.push("request-operator");
  (verify ? availableActions : blockedActions).push("confirm-verification");
  return {
    records: historicalRecords(snapshot),
    newOperation: { status: reasons.length ? "blocked" as const : "eligible" as const, reasons },
    attempt, availableActions, blockedActions,
    recommendedNextAction: verify ? "confirm-verification" as const : "inspect" as const,
    guidance: verify ? "Seek approval for same-job readback only." :
      "Inspect saved evidence and retain reservations. Use available local actions. Skip unchanged native checks.",
    recheckWhen: [...reasons, ...attempt.reason ? [attempt.reason] : []].map(code => ({ code, change: conditions[code] })),
  };
}

export type RecoveryDiagnostics = ReturnType<typeof diagnoseRecovery>;

// Existing response channels can veto the supplied decision, never establish it.
// In particular, status may still require the original #1203 resume reference.
function allowsReadback(result: CallToolResult, jobId?: string) {
  if (result.isError || !result._meta?.["framekit/delivery"]) return false;
  const bodies: unknown[] = [];
  if (result.structuredContent) bodies.push(result.structuredContent);
  for (const block of result.content) {
    if (block.type !== "text") return false;
    try { bodies.push(JSON.parse(block.text)); } catch { return false; }
  }
  let reference: unknown;
  return bodies.length > 0 && bodies.every(body => {
    if (!body || typeof body !== "object") return false;
    const outer = body as Record<string, unknown>;
    if (outer.error || outer.code) return false;
    const nested = "nativeHandoffReadiness" in outer;
    if (nested && (outer.state !== "unavailable" || outer.nextAction || outer.next || outer.status)) return false;
    const value = (nested ? outer.nativeHandoffReadiness : outer) as {
      jobId?: unknown; state?: unknown; status?: unknown; nextAction?: unknown; error?: unknown; code?: unknown;
      deliveryGuidance?: unknown; reasons?: unknown;
      next?: { tool?: unknown; arguments?: { jobId?: unknown; resume?: { jobId?: unknown } } };
    };
    if (!value || value.error || value.code || (value.jobId !== undefined && value.jobId !== jobId)
        || (value.nextAction !== undefined && value.nextAction !== "confirm-verification")
        || (value.deliveryGuidance !== undefined && !isDeepStrictEqual(value.deliveryGuidance, result._meta?.["framekit/delivery"]))) return false;
    const args = value.next?.arguments;
    if (value.next !== undefined && (value.next?.tool !== "artifact.publish.execute" || args?.jobId !== jobId
        || (args?.resume !== undefined && args?.resume?.jobId !== jobId))) return false;
    if (args?.resume !== undefined) {
      if (!resumeSchema.safeParse(args.resume).success
          || (reference !== undefined && !isDeepStrictEqual(reference, args.resume))) return false;
      reference = args.resume;
    }
    if (value.status !== undefined) {
      return value.status === "verification-pending" && value.state === undefined && !!value.deliveryGuidance
        && Array.isArray(value.reasons) && !value.reasons.length && args?.resume?.jobId === jobId;
    }
    return !nested && value.jobId === jobId && value.state === "verification-pending" && value.nextAction === "confirm-verification";
  });
}

export function withRecoveryDiagnostics(result: CallToolResult, snapshot: RecoverySnapshot): CallToolResult {
  return { ...result, _meta: { ...result._meta, "framekit/recoveryDiagnostics": diagnoseRecovery(snapshot, result) } };
}

// A saved offline job can be inspected without loading a receiver or
// transferring verification ownership to a new MCP client.
export function passiveDeliveryReport(attempt: NonNullable<RecoverySnapshot["attempt"]>,
  records: Pick<RecoverySnapshot, "search" | "publish">) {
  const { jobId, operationId, attemptId } = attempt;
  const diagnostics = diagnoseRecovery({
    search: records.search, publish: records.publish, attempt, jobId, operationId, attemptId, owner: "previous-process",
  });
  return { attempt, diagnostics, capabilities: { inspect: "ready", nativeDelivery: "blocked" } } as const;
}
