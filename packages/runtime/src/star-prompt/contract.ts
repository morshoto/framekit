import { isDeepStrictEqual } from "node:util";

export const STAR_PROMPT_SCHEMA_VERSION = 1 as const;

export type StarPromptPreference = "none" | "maybe_later" | "dont_ask_again" | "already_starred";
export type StarPromptDismissalControl = Exclude<StarPromptPreference, "none">;
export type StarPromptGitHubStatus = "starred" | "not_starred" | "unknown";

export type StarPromptSurface =
  | "cli_interactive_tty"
  | "cli_non_interactive"
  | "cli_json"
  | "mcp_stdio"
  | "mcp_tool_result"
  | "docs_web"
  | "final_cut_extension"
  | "unknown";

export type StarPromptMeaningfulOperationKind =
  | "edit_executed"
  | "render_completed"
  | "fcpxml_exported"
  | "analysis_completed";

export type StarPromptExcludedOperationKind =
  | "read_only"
  | "preview_only"
  | "approval_pending"
  | "connection_check";

export type StarPromptOperationKind =
  | StarPromptMeaningfulOperationKind
  | StarPromptExcludedOperationKind;

export type StarPromptOperationOutcome = "succeeded" | "failed" | "cancelled" | "uncertain";

export interface StarPromptOperationEvent {
  readonly kind: StarPromptOperationKind;
  readonly outcome: StarPromptOperationOutcome;
}

export interface StarPromptSurfacePolicy {
  readonly supported: boolean;
  readonly rationale: string;
}

export interface StarPromptPolicy {
  readonly schemaVersion: typeof STAR_PROMPT_SCHEMA_VERSION;
  readonly repositoryUrl: string;
  readonly promptCopy: string;
  readonly eligibility: {
    readonly minDaysSinceFirstSuccess: number;
    readonly operationThreshold: number;
    readonly minimumSuccessfulOperations: number;
    readonly meaningfulOperations: readonly StarPromptMeaningfulOperationKind[];
    readonly excludedOperations: readonly StarPromptExcludedOperationKind[];
  };
  readonly presentation: {
    readonly afterSuccessOnly: true;
    readonly showOnceUnlessDeferred: true;
    readonly cooldownDays: number;
    readonly dismissalControls: readonly StarPromptDismissalControl[];
    readonly surfaces: Readonly<Record<StarPromptSurface, StarPromptSurfacePolicy>>;
  };
  readonly storage: {
    readonly stateDirEnvVar: "FRAMEKIT_STATE_DIR";
    readonly defaultRelativeDir: ".framekit";
    readonly stateFileName: "star-prompt-state.json";
    readonly lockFileName: "star-prompt-state.lock";
    readonly atomicWrite: true;
    readonly lockRetryMs: number;
    readonly maxLockWaitMs: number;
    readonly staleLockMs: number;
  };
  readonly githubStatus: {
    readonly states: readonly StarPromptGitHubStatus[];
    readonly defaultStatus: "unknown";
    readonly authorizedCheckRequiresExplicitPermission: true;
    readonly cacheTtlDays: number;
    readonly maxTimeoutMs: number;
    readonly endpoint: string;
    readonly unknownFallback: "allow_local_eligibility";
  };
  readonly suppressionEnvVars: {
    readonly ciIndicators: readonly string[];
    readonly qaIndicators: readonly string[];
    readonly optOutVars: readonly string[];
  };
  readonly safety: {
    readonly promotionalMcpResults: false;
    readonly unsolicitedStdioPrompts: false;
    readonly autoStarring: false;
    readonly credentialDiscovery: false;
    readonly mandatoryAuthentication: false;
    readonly remoteUsageCounters: false;
    readonly offlineEditingAffected: false;
    readonly promptFailureAffectsEditing: false;
    readonly telemetryExported: false;
  };
  readonly forbiddenStateFields: readonly string[];
}

export interface StarPromptCachedGitHubStatus {
  readonly status: StarPromptGitHubStatus;
  readonly checkedAt: string | null;
  readonly authorizedCheckPermitted: boolean;
}

export interface StarPromptState {
  readonly schemaVersion: typeof STAR_PROMPT_SCHEMA_VERSION;
  readonly firstSuccessAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly successfulOperations: number;
  readonly successfulEditingOperations: number;
  readonly promptCount: number;
  readonly lastPromptedAt: string | null;
  readonly preference: StarPromptPreference;
  readonly lastDismissedAt: string | null;
  readonly starStatus: StarPromptCachedGitHubStatus;
}

export interface StarPromptEvaluationContext {
  readonly now: string;
  readonly surface: StarPromptSurface;
  readonly afterSuccess: boolean;
  readonly inApprovalFlow?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type StarPromptEligibilityReason =
  | "eligible"
  | "invalid-state"
  | "invalid-clock"
  | "suppressed-environment"
  | "approval-flow"
  | "not-after-success"
  | "unsupported-surface"
  | "already-starred"
  | "suppressed-by-preference"
  | "already-shown"
  | "cooldown-active"
  | "below-minimum-operations"
  | "threshold-not-met";

export type StarPromptEligibilityDecision =
  | { readonly eligible: true; readonly action: "prompt"; readonly reason: "eligible" }
  | {
      readonly eligible: false;
      readonly action: "omit";
      readonly reason: Exclude<StarPromptEligibilityReason, "eligible">;
    };

export interface StarPromptValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export type StarPromptValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly issues: readonly StarPromptValidationIssue[] };

export const STAR_PROMPT_FORBIDDEN_STATE_FIELDS: readonly string[] = Object.freeze([
  "userId",
  "username",
  "userEmail",
  "githubLogin",
  "githubToken",
  "token",
  "accessToken",
  "credential",
  "authorization",
  "deviceId",
  "hostName",
  "hostId",
  "sessionId",
  "projectId",
  "projectName",
  "libraryName",
  "sequenceId",
  "mediaPath",
  "filePath",
  "prompt",
  "ip",
]);

const FORBIDDEN_STATE_FIELD_SET = new Set(STAR_PROMPT_FORBIDDEN_STATE_FIELDS);

const ALLOWED_STATE_FIELDS = new Set([
  "schemaVersion",
  "firstSuccessAt",
  "lastSuccessAt",
  "successfulOperations",
  "successfulEditingOperations",
  "promptCount",
  "lastPromptedAt",
  "preference",
  "lastDismissedAt",
  "starStatus",
]);

const ALLOWED_STAR_STATUS_FIELDS = new Set([
  "status",
  "checkedAt",
  "authorizedCheckPermitted",
]);

const ALLOWED_PREFERENCES = new Set<string>([
  "none",
  "maybe_later",
  "dont_ask_again",
  "already_starred",
]);

const ALLOWED_GITHUB_STATUSES = new Set<string>([
  "starred",
  "not_starred",
  "unknown",
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
  }
  return value;
}

export const STAR_PROMPT_POLICY: StarPromptPolicy = deepFreeze({
  schemaVersion: STAR_PROMPT_SCHEMA_VERSION,
  repositoryUrl: "https://github.com/morshoto/framekit",
  promptCopy:
    "Enjoying Framekit? If it has helped your editing workflow, consider giving it a star on GitHub.",
  eligibility: {
    minDaysSinceFirstSuccess: 7,
    operationThreshold: 20,
    minimumSuccessfulOperations: 5,
    meaningfulOperations: [
      "edit_executed",
      "render_completed",
      "fcpxml_exported",
      "analysis_completed",
    ],
    excludedOperations: [
      "read_only",
      "preview_only",
      "approval_pending",
      "connection_check",
    ],
  },
  presentation: {
    afterSuccessOnly: true,
    showOnceUnlessDeferred: true,
    cooldownDays: 30,
    dismissalControls: ["maybe_later", "dont_ask_again", "already_starred"],
    surfaces: {
      cli_interactive_tty: {
        supported: true,
        rationale:
          "Interactive human TTY CLI commands (excluding --json and framekit mcp stdio) can present a voluntary one-line support note and accept local dismissal preferences without altering MCP protocol output.",
      },
      cli_non_interactive: {
        supported: false,
        rationale: "Non-interactive or piped CLI output must remain machine-parseable and clean.",
      },
      cli_json: {
        supported: false,
        rationale: "Structured JSON CLI output must never include promotional text.",
      },
      mcp_stdio: {
        supported: false,
        rationale: "MCP stdio transports JSON-RPC frames and must never receive unsolicited prompts.",
      },
      mcp_tool_result: {
        supported: false,
        rationale: "MCP tool results must preserve strict tool contracts with zero promotional instructions.",
      },
      docs_web: {
        supported: false,
        rationale: "Docs web uses the static GitHubStarCta (#974) and does not read local runtime usage state.",
      },
      final_cut_extension: {
        supported: false,
        rationale: "Native Final Cut Pro extension UI is deferred to avoid interrupting native editing or bridge handoff.",
      },
      unknown: {
        supported: false,
        rationale: "Unsupported or unrecognized surfaces omit prompts by default.",
      },
    },
  },
  storage: {
    stateDirEnvVar: "FRAMEKIT_STATE_DIR",
    defaultRelativeDir: ".framekit",
    stateFileName: "star-prompt-state.json",
    lockFileName: "star-prompt-state.lock",
    atomicWrite: true,
    lockRetryMs: 25,
    maxLockWaitMs: 250,
    staleLockMs: 30_000,
  },
  githubStatus: {
    states: ["starred", "not_starred", "unknown"],
    defaultStatus: "unknown",
    authorizedCheckRequiresExplicitPermission: true,
    cacheTtlDays: 7,
    maxTimeoutMs: 2000,
    endpoint: "https://api.github.com/user/starred/morshoto/framekit",
    unknownFallback: "allow_local_eligibility",
  },
  suppressionEnvVars: {
    ciIndicators: ["CI", "GITHUB_ACTIONS", "BUILDKITE", "JENKINS_URL", "CIRCLECI"],
    qaIndicators: ["FRAMEKIT_QA", "FRAMEKIT_COMMIT_VALIDATION", "NODE_ENV", "FRAMEKIT_EDITOR"],
    optOutVars: ["FRAMEKIT_STAR_PROMPT", "FRAMEKIT_NO_STAR_PROMPT"],
  },
  safety: {
    promotionalMcpResults: false,
    unsolicitedStdioPrompts: false,
    autoStarring: false,
    credentialDiscovery: false,
    mandatoryAuthentication: false,
    remoteUsageCounters: false,
    offlineEditingAffected: false,
    promptFailureAffectsEditing: false,
    telemetryExported: false,
  },
  forbiddenStateFields: STAR_PROMPT_FORBIDDEN_STATE_FIELDS,
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isMeaningfulStarPromptOperation(operation: StarPromptOperationEvent): boolean {
  return operation.outcome === "succeeded" &&
    STAR_PROMPT_POLICY.eligibility.meaningfulOperations.some((kind) => kind === operation.kind);
}

export function validateStarPromptPolicy(policy: unknown): readonly StarPromptValidationIssue[] {
  if (!isPlainObject(policy)) {
    return [{ code: "invalid-policy", path: "$", message: "policy must be an object" }];
  }

  const issues: StarPromptValidationIssue[] = [];
  const eligibility = policy.eligibility;
  if (!isPlainObject(eligibility) ||
      !isNonNegativeInteger(eligibility.minimumSuccessfulOperations) ||
      eligibility.minimumSuccessfulOperations < 5 ||
      !isNonNegativeInteger(eligibility.minDaysSinceFirstSuccess) ||
      eligibility.minDaysSinceFirstSuccess < 7 ||
      !isNonNegativeInteger(eligibility.operationThreshold) ||
      eligibility.operationThreshold < Math.max(20, eligibility.minimumSuccessfulOperations)) {
    issues.push({ code: "invalid-threshold", path: "$.eligibility", message: "eligibility thresholds are too low" });
  }

  const presentation = policy.presentation;
  const surfaces = isPlainObject(presentation) ? presentation.surfaces : undefined;
  if (isPlainObject(surfaces)) {
    for (const [surface, entry] of Object.entries(surfaces)) {
      if (surface !== "cli_interactive_tty" && isPlainObject(entry) && entry.supported === true) {
        issues.push({
          code: "unsafe-policy-boundary",
          path: `$.presentation.surfaces.${surface}`,
          message: "this surface cannot show usage prompts",
        });
      }
    }
  }

  for (const [field, value] of Object.entries(STAR_PROMPT_POLICY)) {
    if (!isDeepStrictEqual(policy[field], value)) {
      issues.push({
        code: field === "eligibility" ? "invalid-policy" : "unsafe-policy-boundary",
        path: `$.${field}`,
        message: "field differs from the approved v1 policy",
      });
    }
  }

  return issues;
}

export function validateStarPromptState(state: unknown): StarPromptValidationResult {
  if (!isPlainObject(state)) {
    return {
      valid: false,
      issues: [{ code: "invalid-state", path: "$", message: "state must be an object" }],
    };
  }

  const issues: StarPromptValidationIssue[] = [];

  for (const key of Object.keys(state)) {
    if (FORBIDDEN_STATE_FIELD_SET.has(key)) {
      issues.push({
        code: "forbidden-field",
        path: `$.${key}`,
        message: `prohibited privacy/identity field '${key}' is not allowed in star prompt state`,
      });
    } else if (!ALLOWED_STATE_FIELDS.has(key)) {
      issues.push({
        code: "unknown-field",
        path: `$.${key}`,
        message: `unknown field '${key}' is not allowed in star prompt state`,
      });
    }
  }

  if (state.schemaVersion !== STAR_PROMPT_SCHEMA_VERSION) {
    issues.push({
      code: "unsupported-schema-version",
      path: "$.schemaVersion",
      message: `schemaVersion must be ${STAR_PROMPT_SCHEMA_VERSION}`,
    });
  }

  for (const field of ["firstSuccessAt", "lastSuccessAt", "lastPromptedAt", "lastDismissedAt"] as const) {
    const value = state[field];
    if (value !== null && !isValidIsoUtcTimestamp(value)) {
      issues.push({
        code: "invalid-timestamp",
        path: `$.${field}`,
        message: `${field} must be null or an ISO-8601 UTC timestamp`,
      });
    }
  }

  for (const field of ["successfulOperations", "successfulEditingOperations", "promptCount"] as const) {
    if (!isNonNegativeInteger(state[field])) {
      issues.push({
        code: "invalid-counter",
        path: `$.${field}`,
        message: `${field} must be a non-negative integer`,
      });
    }
  }

  if (typeof state.preference !== "string" || !ALLOWED_PREFERENCES.has(state.preference)) {
    issues.push({
      code: "invalid-preference",
      path: "$.preference",
      message: "preference must be one of none, maybe_later, dont_ask_again, already_starred",
    });
  }

  const starStatus = state.starStatus;
  if (!isPlainObject(starStatus)) {
    issues.push({
      code: "invalid-star-status",
      path: "$.starStatus",
      message: "starStatus must be an object",
    });
  } else {
    for (const key of Object.keys(starStatus)) {
      if (FORBIDDEN_STATE_FIELD_SET.has(key)) {
        issues.push({
          code: "forbidden-field",
          path: `$.starStatus.${key}`,
          message: `prohibited field '${key}' is not allowed in starStatus`,
        });
      } else if (!ALLOWED_STAR_STATUS_FIELDS.has(key)) {
        issues.push({
          code: "unknown-field",
          path: `$.starStatus.${key}`,
          message: `unknown field '${key}' is not allowed in starStatus`,
        });
      }
    }
    if (typeof starStatus.status !== "string" || !ALLOWED_GITHUB_STATUSES.has(starStatus.status)) {
      issues.push({
        code: "invalid-star-status",
        path: "$.starStatus.status",
        message: "starStatus.status must be starred, not_starred, or unknown",
      });
    }
    if (starStatus.checkedAt !== null && !isValidIsoUtcTimestamp(starStatus.checkedAt)) {
      issues.push({
        code: "invalid-timestamp",
        path: "$.starStatus.checkedAt",
        message: "starStatus.checkedAt must be null or an ISO-8601 UTC timestamp",
      });
    }
    if (typeof starStatus.authorizedCheckPermitted !== "boolean") {
      issues.push({
        code: "invalid-star-status",
        path: "$.starStatus.authorizedCheckPermitted",
        message: "starStatus.authorizedCheckPermitted must be a boolean",
      });
    }
  }

  if (issues.length > 0) return { valid: false, issues };

  const history = state as unknown as StarPromptState;
  const { firstSuccessAt, lastSuccessAt, successfulOperations, successfulEditingOperations } = history;
  const { lastPromptedAt, lastDismissedAt, promptCount, preference } = history;
  if (
    successfulEditingOperations > successfulOperations ||
    (successfulOperations === 0) !== (firstSuccessAt === null) ||
    (firstSuccessAt === null) !== (lastSuccessAt === null) ||
    (firstSuccessAt !== null && lastSuccessAt !== null && Date.parse(firstSuccessAt) > Date.parse(lastSuccessAt))
  ) {
    issues.push({ code: "invalid-history", path: "$.successfulOperations", message: "inconsistent success history" });
  }
  if (
    (promptCount === 0) !== (lastPromptedAt === null) ||
    (preference === "maybe_later" && (lastDismissedAt === null || lastPromptedAt === null))
  ) {
    issues.push({ code: "invalid-history", path: "$.preference", message: "inconsistent prompt history" });
  }
  return issues.length === 0 ? { valid: true } : { valid: false, issues };
}

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "off";
}

function isSuppressedEnvironment(
  env: Readonly<Record<string, string | undefined>> | undefined,
  policy: StarPromptPolicy,
): boolean {
  if (!env) return false;
  for (const key of policy.suppressionEnvVars.ciIndicators) {
    if (isTruthyFlag(env[key])) return true;
  }
  if (isTruthyFlag(env.FRAMEKIT_QA) || isTruthyFlag(env.FRAMEKIT_COMMIT_VALIDATION)) return true;
  if (env.NODE_ENV?.trim().toLowerCase() === "test") return true;
  if (env.FRAMEKIT_EDITOR?.trim().toLowerCase() === "fixture") return true;
  const mode = env.FRAMEKIT_STAR_PROMPT?.trim().toLowerCase();
  if (mode === "off" || mode === "0" || mode === "false" || mode === "disabled") return true;
  if (isTruthyFlag(env.FRAMEKIT_NO_STAR_PROMPT)) return true;
  return false;
}

export function getStarPromptContextOmission(context: StarPromptEvaluationContext):
  "invalid-clock" | "suppressed-environment" | "approval-flow" | "not-after-success" | "unsupported-surface" | undefined {
  if (!isValidIsoUtcTimestamp(context.now)) return "invalid-clock";
  if (isSuppressedEnvironment(context.env, STAR_PROMPT_POLICY)) return "suppressed-environment";
  if (context.inApprovalFlow) return "approval-flow";
  if (!context.afterSuccess) return "not-after-success";
  if (STAR_PROMPT_POLICY.presentation.surfaces[context.surface]?.supported !== true) return "unsupported-surface";
  return undefined;
}

export function isFreshStarPromptStatus(checkedAt: string | null, now: string): boolean {
  if (!isValidIsoUtcTimestamp(checkedAt)) return false;
  const age = Date.parse(now) - Date.parse(checkedAt);
  return age >= 0 && age < STAR_PROMPT_POLICY.githubStatus.cacheTtlDays * DAY_MS;
}

export function evaluateStarPromptEligibility(
  state: StarPromptState,
  context: StarPromptEvaluationContext,
): StarPromptEligibilityDecision {
  if (!validateStarPromptState(state).valid) {
    return { eligible: false, action: "omit", reason: "invalid-state" };
  }

  const omitted = getStarPromptContextOmission(context);
  if (omitted) return { eligible: false, action: "omit", reason: omitted };

  const nowMs = Date.parse(context.now);
  if (state.lastSuccessAt !== null && nowMs < Date.parse(state.lastSuccessAt)) {
    return { eligible: false, action: "omit", reason: "invalid-clock" };
  }

  const policy = STAR_PROMPT_POLICY;
  if (
    state.starStatus.authorizedCheckPermitted &&
    state.starStatus.status === "starred" &&
    isFreshStarPromptStatus(state.starStatus.checkedAt, context.now)
  ) {
    return { eligible: false, action: "omit", reason: "already-starred" };
  }

  if (state.preference === "dont_ask_again" || state.preference === "already_starred") {
    return { eligible: false, action: "omit", reason: "suppressed-by-preference" };
  }

  if (state.preference === "maybe_later" && state.lastDismissedAt && state.lastPromptedAt) {
    const dismissedAt = Date.parse(state.lastDismissedAt);
    if (dismissedAt < Date.parse(state.lastPromptedAt)) {
      return { eligible: false, action: "omit", reason: "already-shown" };
    }
    const elapsedMs = nowMs - dismissedAt;
    if (elapsedMs < policy.presentation.cooldownDays * DAY_MS) {
      return { eligible: false, action: "omit", reason: "cooldown-active" };
    }
  } else if (state.promptCount > 0 || state.lastPromptedAt !== null) {
    return { eligible: false, action: "omit", reason: "already-shown" };
  }

  if (state.successfulOperations < policy.eligibility.minimumSuccessfulOperations) {
    return { eligible: false, action: "omit", reason: "below-minimum-operations" };
  }

  const meetsOperationThreshold = state.successfulEditingOperations >= policy.eligibility.operationThreshold;
  const meetsAgeThreshold =
    state.firstSuccessAt !== null &&
    nowMs - Date.parse(state.firstSuccessAt) >= policy.eligibility.minDaysSinceFirstSuccess * DAY_MS;

  if (!meetsOperationThreshold && !meetsAgeThreshold) {
    return { eligible: false, action: "omit", reason: "threshold-not-met" };
  }

  return { eligible: true, action: "prompt", reason: "eligible" };
}
