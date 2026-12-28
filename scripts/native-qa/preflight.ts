export interface QaBuildIdentity {
  candidateCommit: string;
  candidateTree: string;
  packageDigest: string;
  mcpDigest: string;
  pluginDigest: string;
  extensionDigest: string;
}
export interface QaPreflightObservation {
  headlessPassed: boolean;
  expected: QaBuildIdentity;
  observed: QaBuildIdentity;
  console: "unlocked" | "locked" | "unknown";
  finalCut: "frontmost" | "not-frontmost" | "unknown";
  recovery: "clear" | "required" | "unavailable";
}
export type QaPreflightResult = {
  state: "BLOCKED" | "WAITING" | "AWAITING_AUTHORIZATION";
  nextAction: "resolve-headless-failure" | "resolve-identity-mismatch" | "resolve-recovery" | "inspect-readiness" | "unlock-console" | "make-final-cut-frontmost" | "authorize-exact-operation";
  mismatchedIdentities?: Array<keyof QaBuildIdentity>;
  dispatchAllowed: false;
  evidence: "preflight-only";
};
export type QaPreflightResumeResult = QaPreflightResult & {
  previousState: QaPreflightResult["state"];
  previousNextAction: QaPreflightResult["nextAction"];
  conditionChanged: boolean;
  resumed: boolean;
};
const keys: Array<keyof QaBuildIdentity> = ["candidateCommit", "candidateTree", "packageDigest", "mcpDigest", "pluginDigest", "extensionDigest"];
const validStates = new Set<QaPreflightResult["state"]>(["BLOCKED", "WAITING", "AWAITING_AUTHORIZATION"]);
const validActions = new Set<QaPreflightResult["nextAction"]>([
  "resolve-headless-failure", "resolve-identity-mismatch", "resolve-recovery",
  "inspect-readiness", "unlock-console", "make-final-cut-frontmost", "authorize-exact-operation",
]);
function validIdentity(value: QaBuildIdentity | undefined): boolean {
  return !!value && keys.every(key => typeof value[key] === "string" && (key.startsWith("candidate") ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/).test(value[key]));
}
function result(state: QaPreflightResult["state"], nextAction: QaPreflightResult["nextAction"]): QaPreflightResult {
  return { state, nextAction, dispatchAllowed: false, evidence: "preflight-only" };
}

/** Assess supplied observations only. This does not observe Final Cut or authorize dispatch. */
export function assessQaPreflight(observation: QaPreflightObservation): QaPreflightResult {
  if (observation.headlessPassed !== true) return result("BLOCKED", "resolve-headless-failure");
  if (!validIdentity(observation.expected) || !validIdentity(observation.observed)) return result("BLOCKED", "resolve-identity-mismatch");
  const mismatchedIdentities = keys.filter(key => observation.expected[key] !== observation.observed[key]);
  if (mismatchedIdentities.length) return { ...result("BLOCKED", "resolve-identity-mismatch"), mismatchedIdentities };
  if (observation.recovery !== "clear") return result("BLOCKED", "resolve-recovery");
  if (observation.console === "unknown" || observation.finalCut === "unknown") return result("BLOCKED", "inspect-readiness");
  if (observation.console === "locked") return result("WAITING", "unlock-console");
  if (observation.finalCut === "not-frontmost") return result("WAITING", "make-final-cut-frontmost");
  if (observation.console !== "unlocked" || observation.finalCut !== "frontmost") return result("BLOCKED", "inspect-readiness");
  return result("AWAITING_AUTHORIZATION", "authorize-exact-operation");
}

const validIdentityKeys = new Set<keyof QaBuildIdentity>(keys);
function validMismatchedIdentities(value: unknown): value is Array<keyof QaBuildIdentity> | undefined {
  return value === undefined || (Array.isArray(value) && value.every(entry => typeof entry === "string" && validIdentityKeys.has(entry as keyof QaBuildIdentity)));
}

/** Re-evaluate a waiting or blocked preflight only after the named condition changes; never authorizes dispatch. */
export function assessQaPreflightResume(previous: QaPreflightResult, nextObservation: QaPreflightObservation): QaPreflightResumeResult {
  if (!previous || typeof previous !== "object" || !validStates.has(previous.state)
    || !validActions.has(previous.nextAction) || previous.dispatchAllowed !== false
    || previous.evidence !== "preflight-only" || !validMismatchedIdentities(previous.mismatchedIdentities)) {
    return {
      ...result("BLOCKED", "inspect-readiness"),
      previousState: "BLOCKED",
      previousNextAction: "inspect-readiness",
      conditionChanged: false,
      resumed: false,
    };
  }
  const current = assessQaPreflight(nextObservation);
  const previousMismatch = previous.mismatchedIdentities ?? [];
  const currentMismatch = current.mismatchedIdentities ?? [];
  const conditionChanged = previous.state !== current.state
    || previous.nextAction !== current.nextAction
    || previousMismatch.length !== currentMismatch.length
    || previousMismatch.some((key, index) => currentMismatch[index] !== key);
  const resumed = previous.state !== "AWAITING_AUTHORIZATION" && current.state === "AWAITING_AUTHORIZATION";
  return {
    ...current,
    previousState: previous.state,
    previousNextAction: previous.nextAction,
    conditionChanged,
    resumed,
  };
}
