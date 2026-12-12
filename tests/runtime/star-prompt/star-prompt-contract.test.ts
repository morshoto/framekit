import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import {
  STAR_PROMPT_FORBIDDEN_STATE_FIELDS,
  STAR_PROMPT_POLICY,
  STAR_PROMPT_SCHEMA_VERSION,
  evaluateStarPromptEligibility,
  isMeaningfulStarPromptOperation,
  validateStarPromptPolicy,
  validateStarPromptState,
  type StarPromptEvaluationContext,
  type StarPromptPolicy,
  type StarPromptState,
} from "@framekit/runtime";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TIME = "2026-12-01T00:00:00Z";

function isoAfterDays(days: number, offsetMs = 0): string {
  return new Date(Date.parse(BASE_TIME) + days * DAY_MS + offsetMs).toISOString().replace(".000Z", "Z");
}

function validState(overrides: Partial<StarPromptState> = {}): StarPromptState {
  return {
    schemaVersion: STAR_PROMPT_SCHEMA_VERSION,
    firstSuccessAt: BASE_TIME,
    lastSuccessAt: BASE_TIME,
    successfulOperations: 5,
    successfulEditingOperations: 0,
    promptCount: 0,
    lastPromptedAt: null,
    preference: "none",
    lastDismissedAt: null,
    starStatus: {
      status: "unknown",
      checkedAt: null,
      authorizedCheckPermitted: false,
    },
    ...overrides,
  };
}

function validContext(overrides: Partial<StarPromptEvaluationContext> = {}): StarPromptEvaluationContext {
  return {
    now: isoAfterDays(7),
    surface: "cli_interactive_tty",
    afterSuccess: true,
    inApprovalFlow: false,
    env: {},
    ...overrides,
  };
}

function issueCodes(result: ReturnType<typeof validateStarPromptState>): string[] {
  return result.valid ? [] : result.issues.map((issue) => issue.code);
}

test("star prompt policy is versioned, JSON-serializable, and internally valid", () => {
  assert.equal(STAR_PROMPT_SCHEMA_VERSION, 1);
  assert.equal(STAR_PROMPT_POLICY.schemaVersion, STAR_PROMPT_SCHEMA_VERSION);
  assert.deepEqual(JSON.parse(JSON.stringify(STAR_PROMPT_POLICY)), STAR_PROMPT_POLICY);
  assert.deepEqual(validateStarPromptPolicy(STAR_PROMPT_POLICY), []);
});

test("checked-in machine-readable policy JSON matches runtime contract", async () => {
  const raw = await readFile(
    resolve("packages/runtime/src/star-prompt/policy.v1.json"),
    "utf8",
  );
  const parsed = JSON.parse(raw) as StarPromptPolicy;
  assert.deepEqual(validateStarPromptPolicy(parsed), []);
  assert.deepEqual(parsed, STAR_PROMPT_POLICY);
});

test("policy encodes required thresholds, cooldown, safety boundaries, and repository link", () => {
  assert.equal(STAR_PROMPT_POLICY.repositoryUrl, "https://github.com/morshoto/framekit");
  assert.equal(STAR_PROMPT_POLICY.eligibility.minDaysSinceFirstSuccess, 7);
  assert.equal(STAR_PROMPT_POLICY.eligibility.operationThreshold, 20);
  assert.equal(STAR_PROMPT_POLICY.eligibility.minimumSuccessfulOperations, 5);
  assert.equal(STAR_PROMPT_POLICY.presentation.cooldownDays, 30);
  assert.equal(STAR_PROMPT_POLICY.presentation.showOnceUnlessDeferred, true);
  assert.deepEqual(STAR_PROMPT_POLICY.presentation.dismissalControls, [
    "maybe_later",
    "dont_ask_again",
    "already_starred",
  ]);
  assert.equal(STAR_PROMPT_POLICY.safety.promotionalMcpResults, false);
  assert.equal(STAR_PROMPT_POLICY.safety.unsolicitedStdioPrompts, false);
  assert.equal(STAR_PROMPT_POLICY.safety.autoStarring, false);
  assert.equal(STAR_PROMPT_POLICY.safety.credentialDiscovery, false);
  assert.equal(STAR_PROMPT_POLICY.safety.mandatoryAuthentication, false);
  assert.equal(STAR_PROMPT_POLICY.safety.remoteUsageCounters, false);
  assert.equal(STAR_PROMPT_POLICY.safety.offlineEditingAffected, false);
  assert.equal(STAR_PROMPT_POLICY.safety.promptFailureAffectsEditing, false);
  assert.equal(STAR_PROMPT_POLICY.githubStatus.authorizedCheckRequiresExplicitPermission, true);
  assert.ok(STAR_PROMPT_POLICY.githubStatus.maxTimeoutMs > 0 && STAR_PROMPT_POLICY.githubStatus.maxTimeoutMs <= 2000);
  assert.equal(STAR_PROMPT_POLICY.githubStatus.unknownFallback, "allow_local_eligibility");
  assert.equal(STAR_PROMPT_POLICY.storage.stateFileName, "star-prompt-state.json");
  assert.equal(STAR_PROMPT_POLICY.storage.stateDirEnvVar, "FRAMEKIT_STATE_DIR");
  assert.equal(STAR_PROMPT_POLICY.storage.atomicWrite, true);
});

test("eligibility requires minimum 5 operations and either 7 days or 20 operations", () => {
  const belowMinOps = evaluateStarPromptEligibility(
    validState({ successfulOperations: 4 }),
    validContext({ now: isoAfterDays(30) }),
  );
  assert.deepEqual(belowMinOps, { eligible: false, action: "omit", reason: "below-minimum-operations" });

  const justBeforeSevenDays = evaluateStarPromptEligibility(
    validState({ successfulOperations: 5 }),
    validContext({ now: isoAfterDays(7, -1000) }),
  );
  assert.deepEqual(justBeforeSevenDays, { eligible: false, action: "omit", reason: "threshold-not-met" });

  const exactSevenDays = evaluateStarPromptEligibility(
    validState({ successfulOperations: 5 }),
    validContext({ now: isoAfterDays(7) }),
  );
  assert.deepEqual(exactSevenDays, { eligible: true, action: "prompt", reason: "eligible" });

  const nineteenOpsEarly = evaluateStarPromptEligibility(
    validState({ successfulOperations: 25, successfulEditingOperations: 19 }),
    validContext({ now: isoAfterDays(1) }),
  );
  assert.deepEqual(nineteenOpsEarly, { eligible: false, action: "omit", reason: "threshold-not-met" });

  const twentyOpsSameDay = evaluateStarPromptEligibility(
    validState({ successfulOperations: 20, successfulEditingOperations: 20 }),
    validContext({ now: BASE_TIME }),
  );
  assert.deepEqual(twentyOpsSameDay, { eligible: true, action: "prompt", reason: "eligible" });

  const clockSkewBeforeFirstSuccess = evaluateStarPromptEligibility(
    validState({ successfulOperations: 10 }),
    validContext({ now: isoAfterDays(-1) }),
  );
  assert.deepEqual(clockSkewBeforeFirstSuccess, { eligible: false, action: "omit", reason: "invalid-clock" });
});

test("meaningful operation classification counts only succeeded editing workflow completions", () => {
  for (const kind of ["edit_executed", "render_completed", "fcpxml_exported", "analysis_completed"] as const) {
    assert.equal(isMeaningfulStarPromptOperation({ kind, outcome: "succeeded" }), true, kind);
    assert.equal(isMeaningfulStarPromptOperation({ kind, outcome: "failed" }), false, `${kind} failed`);
    assert.equal(isMeaningfulStarPromptOperation({ kind, outcome: "cancelled" }), false, `${kind} cancelled`);
    assert.equal(isMeaningfulStarPromptOperation({ kind, outcome: "uncertain" }), false, `${kind} uncertain`);
  }

  for (const kind of ["read_only", "preview_only", "approval_pending", "connection_check"] as const) {
    assert.equal(isMeaningfulStarPromptOperation({ kind, outcome: "succeeded" }), false, kind);
  }
});

test("dismissal controls enforce one-shot default, 30-day cooldown, and permanent suppression", () => {
  const alreadyShownWithoutDeferral = evaluateStarPromptEligibility(
    validState({ promptCount: 1, lastPromptedAt: isoAfterDays(7), preference: "none" }),
    validContext({ now: isoAfterDays(60) }),
  );
  assert.deepEqual(alreadyShownWithoutDeferral, { eligible: false, action: "omit", reason: "already-shown" });

  const dontAskAgain = evaluateStarPromptEligibility(
    validState({
      promptCount: 1,
      lastPromptedAt: isoAfterDays(7),
      preference: "dont_ask_again",
      lastDismissedAt: isoAfterDays(7),
    }),
    validContext({ now: isoAfterDays(120) }),
  );
  assert.deepEqual(dontAskAgain, { eligible: false, action: "omit", reason: "suppressed-by-preference" });

  const alreadyStarredPref = evaluateStarPromptEligibility(
    validState({
      promptCount: 1,
      lastPromptedAt: isoAfterDays(7),
      preference: "already_starred",
      lastDismissedAt: isoAfterDays(7),
    }),
    validContext({ now: isoAfterDays(120) }),
  );
  assert.deepEqual(alreadyStarredPref, { eligible: false, action: "omit", reason: "suppressed-by-preference" });

  const deferredInsideCooldown = evaluateStarPromptEligibility(
    validState({
      promptCount: 1,
      lastPromptedAt: isoAfterDays(7),
      preference: "maybe_later",
      lastDismissedAt: isoAfterDays(7),
    }),
    validContext({ now: isoAfterDays(37, -1000) }),
  );
  assert.deepEqual(deferredInsideCooldown, { eligible: false, action: "omit", reason: "cooldown-active" });

  const deferredAfterCooldown = evaluateStarPromptEligibility(
    validState({
      promptCount: 1,
      lastPromptedAt: isoAfterDays(7),
      preference: "maybe_later",
      lastDismissedAt: isoAfterDays(7),
    }),
    validContext({ now: isoAfterDays(37) }),
  );
  assert.deepEqual(deferredAfterCooldown, { eligible: true, action: "prompt", reason: "eligible" });
});

test("star status suppresses known starred users and falls back safely on unknown", () => {
  const starred = evaluateStarPromptEligibility(
    validState({
      starStatus: {
        status: "starred",
        checkedAt: isoAfterDays(7),
        authorizedCheckPermitted: true,
      },
    }),
    validContext(),
  );
  assert.deepEqual(starred, { eligible: false, action: "omit", reason: "already-starred" });

  const notStarred = evaluateStarPromptEligibility(
    validState({
      starStatus: {
        status: "not_starred",
        checkedAt: isoAfterDays(7),
        authorizedCheckPermitted: true,
      },
    }),
    validContext(),
  );
  assert.deepEqual(notStarred, { eligible: true, action: "prompt", reason: "eligible" });

  const unknownFallback = evaluateStarPromptEligibility(
    validState({
      starStatus: {
        status: "unknown",
        checkedAt: null,
        authorizedCheckPermitted: false,
      },
    }),
    validContext(),
  );
  assert.deepEqual(unknownFallback, { eligible: true, action: "prompt", reason: "eligible" });
});

test("unsupported surfaces, non-success flows, approval flows, and CI/QA environments omit prompts", () => {
  for (const surface of [
    "mcp_stdio",
    "mcp_tool_result",
    "cli_non_interactive",
    "cli_json",
    "docs_web",
    "final_cut_extension",
    "unknown",
  ] as const) {
    assert.deepEqual(
      evaluateStarPromptEligibility(validState(), validContext({ surface })),
      { eligible: false, action: "omit", reason: "unsupported-surface" },
      surface,
    );
  }

  assert.deepEqual(
    evaluateStarPromptEligibility(validState(), validContext({ afterSuccess: false })),
    { eligible: false, action: "omit", reason: "not-after-success" },
  );

  assert.deepEqual(
    evaluateStarPromptEligibility(validState(), validContext({ inApprovalFlow: true })),
    { eligible: false, action: "omit", reason: "approval-flow" },
  );

  for (const env of [
    { CI: "true" },
    { GITHUB_ACTIONS: "true" },
    { FRAMEKIT_QA: "1" },
    { NODE_ENV: "test" },
    { FRAMEKIT_EDITOR: "fixture" },
    { FRAMEKIT_COMMIT_VALIDATION: "1" },
    { FRAMEKIT_STAR_PROMPT: "off" },
    { FRAMEKIT_NO_STAR_PROMPT: "1" },
  ]) {
    assert.deepEqual(
      evaluateStarPromptEligibility(validState(), validContext({ env })),
      { eligible: false, action: "omit", reason: "suppressed-environment" },
      JSON.stringify(env),
    );
  }
});

test("local state validator accepts valid fixtures and rejects invalid or forbidden data", () => {
  assert.deepEqual(validateStarPromptState(validState()), { valid: true });
  assert.deepEqual(
    validateStarPromptState({
      schemaVersion: 1,
      firstSuccessAt: null,
      lastSuccessAt: null,
      successfulOperations: 0,
      successfulEditingOperations: 0,
      promptCount: 0,
      lastPromptedAt: null,
      preference: "none",
      lastDismissedAt: null,
      starStatus: {
        status: "unknown",
        checkedAt: null,
        authorizedCheckPermitted: false,
      },
    }),
    { valid: true },
  );

  assert.deepEqual(issueCodes(validateStarPromptState({ ...validState(), schemaVersion: 2 })), [
    "unsupported-schema-version",
  ]);
  assert.deepEqual(issueCodes(validateStarPromptState({ ...validState(), successfulOperations: -1 })), [
    "invalid-counter",
  ]);
  assert.deepEqual(issueCodes(validateStarPromptState({ ...validState(), firstSuccessAt: "not-a-date" })), [
    "invalid-timestamp",
  ]);
  assert.deepEqual(issueCodes(validateStarPromptState({ ...validState(), preference: "snooze_forever" })), [
    "invalid-preference",
  ]);
  assert.deepEqual(issueCodes(validateStarPromptState({ ...validState(), unexpectedField: true })), [
    "unknown-field",
  ]);

  for (const forbidden of STAR_PROMPT_FORBIDDEN_STATE_FIELDS) {
    const result = validateStarPromptState({ ...validState(), [forbidden]: "sensitive" });
    assert.equal(result.valid, false, forbidden);
    assert.ok(issueCodes(result).includes("forbidden-field"), forbidden);
  }
});

test("policy validation rejects unsafe or misconfigured policy definitions", () => {
  const unsafe = structuredClone(STAR_PROMPT_POLICY) as {
    schemaVersion: number;
    safety: Record<string, boolean>;
    eligibility: Record<string, number>;
  };
  Object.assign(unsafe, {
    presentation: {
      ...STAR_PROMPT_POLICY.presentation,
      surfaces: {
        ...STAR_PROMPT_POLICY.presentation.surfaces,
        mcp_stdio: { supported: true },
      },
    },
  });
  unsafe.safety.autoStarring = true;
  unsafe.safety.promotionalMcpResults = true;
  unsafe.eligibility.minimumSuccessfulOperations = 0;
  const issues = validateStarPromptPolicy(unsafe);
  assert.ok(issues.some((issue) => issue.code === "unsafe-policy-boundary"));
  assert.ok(issues.some((issue) => issue.code === "invalid-threshold"));
  assert.ok(issues.some((issue) => issue.path === "$.presentation.surfaces.mcp_stdio"));
});

test("expired, future-dated, and unpermitted star checks use the local fallback", () => {
  for (const starStatus of [
    { status: "starred", checkedAt: BASE_TIME, authorizedCheckPermitted: true },
    { status: "starred", checkedAt: isoAfterDays(8), authorizedCheckPermitted: true },
    { status: "starred", checkedAt: isoAfterDays(7), authorizedCheckPermitted: false },
  ] as const) {
    assert.deepEqual(
      evaluateStarPromptEligibility(validState({ starStatus }), validContext()),
      { eligible: true, action: "prompt", reason: "eligible" },
    );
  }
});

test("local state rejects unsafe counts, impossible dates, and inconsistent histories", () => {
  for (const overrides of [
    { successfulOperations: Number.MAX_SAFE_INTEGER + 1 },
    { successfulEditingOperations: 6 },
    { firstSuccessAt: null },
    { firstSuccessAt: "2026-02-30T00:00:00Z" },
    { lastSuccessAt: isoAfterDays(-1) },
    { promptCount: 1 },
    { preference: "maybe_later" },
  ] satisfies Partial<StarPromptState>[]) {
    assert.equal(validateStarPromptState(validState(overrides)).valid, false, JSON.stringify(overrides));
  }
  assert.deepEqual(
    evaluateStarPromptEligibility(
      validState({ successfulOperations: 20, successfulEditingOperations: 20 }),
      validContext({ now: isoAfterDays(-1) }),
    ),
    { eligible: false, action: "omit", reason: "invalid-clock" },
  );
});

test("a later display consumes deferral even if no new choice was recorded", () => {
  const state = validState({
    promptCount: 2,
    lastPromptedAt: isoAfterDays(37),
    preference: "maybe_later",
    lastDismissedAt: isoAfterDays(7),
  });
  assert.deepEqual(
    evaluateStarPromptEligibility(state, validContext({ now: isoAfterDays(90) })),
    { eligible: false, action: "omit", reason: "already-shown" },
  );
});
