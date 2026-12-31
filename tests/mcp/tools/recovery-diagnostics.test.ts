import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { deliveryGuidance, withDelivery } from "../../../apps/mcp-server/src/tools/delivery-guidance.js";
import { diagnoseRecovery, withRecoveryDiagnostics, type RecoverySnapshot } from "../../../apps/mcp-server/src/tools/recovery-diagnostics.js";

const search = { fingerprint: "private-search", observation: "preboot-no-query" } as const;
const publish = { fingerprint: "private-publish", job: "matched-active-sequence-failure" } as const;
const scope = { destination: "private-target", epoch: "private-epoch", searchV2Fingerprint: search.fingerprint,
  publishV3Fingerprint: publish.fingerprint, job: "private-job", xmlDigest: "xml", manifestDigest: "manifest",
  parent: "parent", event: "event", project: "project", builds: "builds", focus: "focus", readback: "readback" };
const eligibility = { version: 1, expectedScope: scope, eligibility: "eligible", nativeEligible: true,
  enforcement: { from: 5, until: 20, epoch: scope.epoch, valid: true }, uncoveredWriters: [], missingEvidence: [] } as const;
const both = { search, publish, scope, now: 10,
  build: "aligned", console: "unlocked", local: { edit: "ready", retrieve: "ready", xmlGeneration: "ready" } } as const;
const diagnose = (changes: Partial<RecoverySnapshot> = {}) => diagnoseRecovery({ ...both, ...changes });

test("each historical case keeps its own provenance, uncertainty and retention", () => {
  const [a, b] = diagnose().records;
  assert.deepEqual(diagnose({ publish: undefined }).records, [a]);
  assert.deepEqual(diagnose({ search: undefined }).records, [b]);
  assert.equal(a.kind, "native.searchmedia");
  assert.equal(a.recordedInvocation, "unknown");
  assert.match(JSON.stringify(a), /restored/i);
  assert.equal(b.recordedInvocation, "failed-before-document-open");
  assert.equal(b.historicalOutcome, "ambiguous-dispatch");
  assert.match(JSON.stringify(b), /zero document opens/i);
  assert.match(JSON.stringify(b), /stale writer/i);
  for (const record of [a,b]) {
    assert.equal(record.reservation, "retain");
    assert.equal(record.clearance, "unavailable");
    assert.ok(record.missingEvidence.length);
  }
  assert.equal(diagnose().newOperation.status, "blocked");
  assert.deepEqual(diagnose().availableActions, ["inspect", "edit", "retrieve", "xmlGeneration", "request-operator"]);
});

test("incomplete, conflicting or overwritten evidence cannot establish a historical verdict", () => {
  for (const job of ["missing", "corrupt", "conflicting", "stale-writer", "missing-ack", "ambiguous"] as const) {
    const result = diagnose({ publish: { ...publish, job } });
    assert.equal(result.records[1].recordedInvocation, "unknown");
    assert.equal(result.records[1].historicalOutcome, "ambiguous-dispatch");
    assert.ok(result.records[1].missingEvidence.length);
    assert.equal(result.recommendedNextAction, "inspect");
  }
  const verified = diagnose({ publish: { ...publish, job: "independently-verified" } });
  assert.equal(verified.records[1].historicalOutcome, "verified");
  assert.ok(verified.records[1].missingEvidence.includes("authenticated-dispatch-history"));
  assert.ok(!verified.records[1].missingEvidence.includes("independent-target-outcome"));
  assert.equal(verified.records[1].reservation, "retain");
  assert.equal(verified.newOperation.status, "blocked");
  assert.equal(diagnoseRecovery({}).availableActions.includes("edit"), false);
});

test("only reports the supplied scoped decision, never recommends dispatch", () => {
  const result = diagnose({ eligibility });
  assert.equal(result.newOperation.status, "eligible");
  assert.deepEqual(result.records, diagnose().records);
  assert.ok(result.blockedActions.includes("dispatch"));
  for (const changes of [
    { now: 20 }, { scope: { ...scope, epoch: "changed" } }, { scope: { ...scope, destination: "other" } }, { search: undefined },
    { eligibility: { ...eligibility, expectedScope: { ...scope, publishV3Fingerprint: "wrong" } } }, { eligibility: { ...eligibility, uncoveredWriters: ["private"] } },
    { eligibility: { ...eligibility, missingEvidence: ["private"] } }, { eligibility: { ...eligibility, eligibility: "blocked" } },
    { build: "mismatch" }, { console: "locked" }, { scope: undefined }, { now: 4 },
    { eligibility: { ...eligibility, eligibility: "simulation-only", nativeEligible: false } },
  ] as const) {
    const blocked = diagnose({ eligibility, ...changes });
    assert.equal(blocked.newOperation.status, "blocked");
    assert.ok(blocked.recheckWhen.length);
    assert.deepEqual(blocked, diagnose({ eligibility, ...changes }));
    assert.doesNotMatch(JSON.stringify(blocked), /retry|restart|second Mac/i);
  }
});

const pending = deliveryGuidance({ jobId: "private-job", state: "verification-pending",
  delivery: { status: "dispatched" }, nextAction: "confirm-verification" });
const attempt = { ...pending, attemptId: "private-attempt", operationId: "private-operation",
  phase: "verification-pending", verification: "pending", acknowledgment: "acknowledged" } as const;
const expected = { attemptId: attempt.attemptId, operationId: attempt.operationId, jobId: pending.jobId, owner: "current" } as const;

test("status first: same-job verification needs current ownership and matching evidence", () => {
  const result = diagnose({ ...expected, attempt });
  assert.equal(result.recommendedNextAction, "confirm-verification");
  for (const changes of [
    { attempt: undefined }, { attemptId: "different" }, { jobId: "other" }, { build: "mismatch" }, { console: "locked" },
    { owner: "previous-process" }, { operationId: "other" },
    { attempt: { ...attempt, acknowledgment: "unknown" } },
  ] as const) {
    const blocked = diagnose({ ...expected, attempt, ...changes });
    assert.ok(blocked.blockedActions.includes("confirm-verification"));
    assert.equal(blocked.recommendedNextAction, "inspect");
  }
  const rejected = { ...attempt, phase: "rejected-before-dispatch", dispatchCertainty: "not-sent",
    acknowledgment: "not-sent", verification: "unavailable", nextAction: "inspect" } as const;
  assert.equal(diagnose({ ...expected, attempt: rejected }).attempt.outcome, "pre-dispatch-rejected");
  const lost = { ...rejected, phase: "possibly-dispatched", dispatchCertainty: "unknown", acknowledgment: "unknown" } as const;
  assert.equal(diagnose({ ...expected, attempt: lost }).attempt.outcome, "dispatch-unknown");
});

test("agent metadata is additive, redacted and passive across repeated observations", async t => {
  const dir = await mkdtemp(join(tmpdir(), "diagnostic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = ["reservation", "job", "receipt"].map(name => join(dir, name));
  const bytes = Buffer.from(JSON.stringify({ ...both, ...expected, attempt, query: "secret-query", token: "secret-token",
    path: join(dir, "private-media.mov"), media: "personal.mov" }));
  for (const path of paths) await writeFile(path, bytes);
  const input = JSON.parse((await readFile(paths[1])).toString());
  const legacy = withDelivery({ content: [{ type: "text", text: "saved" }], _meta: { other: true },
    structuredContent: { code: "FINAL_CUT_CANONICAL_RECOVERY_REQUIRED", nextAction: "inspect",
      workflow: { import: { status: "blocked" } } } }, deliveryGuidance({}));
  const before = structuredClone(legacy);
  const counters = ["connect", "activate", "discover", "dispatch", "write", "takeOwnership", "release"].map(key => {
    const fn = t.mock.fn(() => assert.fail(key));
    Object.defineProperty(input, key, { get: fn, enumerable: true });
    return fn;
  });
  const response = withRecoveryDiagnostics(legacy, input);
  assert.deepEqual(response, withRecoveryDiagnostics(legacy, input));
  assert.deepEqual(legacy, before);
  assert.deepEqual(CallToolResultSchema.parse(response), response);
  const { ["framekit/recoveryDiagnostics"]: report, ...rest } = response._meta!;
  assert.deepEqual({ ...response, _meta: rest }, before);
  assert.deepEqual(report, diagnoseRecovery(input, legacy));
  assert.equal((report as ReturnType<typeof diagnoseRecovery>).recommendedNextAction, "inspect");
  assert.doesNotMatch(JSON.stringify(report), /private|secret|Users|personal|\.mov/);
  for (const fn of counters) assert.equal(fn.mock.callCount(), 0);
  for (const path of paths) assert.deepEqual(await readFile(path), bytes);
});

const reference = {
  jobId: expected.jobId, sourceTransactionId: "headless-rough-cut:private-transaction",
  projectId: "private-project", sequenceId: "private-sequence",
  expectedRevision: { id: "private-revision", sequence: 1, timestamp: "2026-01-01T00:00:00Z" },
  artifactPath: "/fixtures/private-edit.fcpxml", artifactDigest: "a".repeat(64), targetLibraryPath: "/fixtures/private-edit.fcpbundle",
};

test("readback requires one complete resume reference across response channels", () => {
  const snapshot = { ...both, ...expected, attempt };
  const readiness = (resume: unknown) => ({
    status: "verification-pending", currentTargetVerified: false, reasons: [], deliveryGuidance: pending,
    next: { tool: "artifact.publish.execute", arguments: { jobId: expected.jobId, resume } },
  });
  const report = (resume: unknown, other: unknown) => diagnoseRecovery(snapshot, withDelivery({
    content: [{ type: "text", text: JSON.stringify(readiness(resume)) }],
    structuredContent: { state: "unavailable", nativeHandoffReadiness: readiness(other) },
  }, pending));
  assert.equal(report(reference, structuredClone(reference)).recommendedNextAction, "confirm-verification");
  for (const [left, right] of [
    [reference, { ...reference, targetLibraryPath: "/fixtures/private-other.fcpbundle" }],
    [{ ...reference, artifactDigest: "b".repeat(64) }, reference],
    [reference, { ...reference, expectedRevision: { ...reference.expectedRevision, sequence: 2 } }],
    [{ jobId: expected.jobId }, { jobId: expected.jobId }],
  ]) {
    const result = report(left, right);
    assert.equal(result.recommendedNextAction, "inspect");
    assert.equal(result.attempt.reason, "status-first");
    assert.ok(result.blockedActions.includes("confirm-verification"));
    assert.deepEqual(result.records, diagnose().records);
    assert.doesNotMatch(JSON.stringify(result), /private|fcpbundle/);
  }
});

test("legacy status, errors and environment veto contradictory verification advice", () => {
  const snapshot = { ...both, ...expected, attempt };
  const status = { jobId: expected.jobId, state: "verification-pending", nextAction: "confirm-verification" };
  const text = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];
  const ok = withDelivery({ content: text(status) }, pending);
  const inspect = { ...status, nextAction: "inspect" };
  const report = (result: typeof ok) => withRecoveryDiagnostics(result, snapshot)._meta!["framekit/recoveryDiagnostics"] as ReturnType<typeof diagnoseRecovery>;
  assert.equal(report(ok).recommendedNextAction, "confirm-verification");
  const args = { jobId: expected.jobId, resume: reference };
  const next = { tool: "artifact.publish.execute", arguments: args };
  const resume = { status: "verification-pending", currentTargetVerified: false, reasons: [], deliveryGuidance: pending, next };
  for (const value of [resume, { state: "unavailable", nativeHandoffReadiness: resume },
    { ...status, next: { ...next, arguments: { jobId: expected.jobId } } }]) {
    assert.equal(report({ ...ok, content: text(value) }).recommendedNextAction, "confirm-verification");
  }
  for (const result of [
    { ...ok, content: text({ ...resume, deliveryGuidance: { ...pending, nextAction: "inspect" } }) },
    { ...ok, content: text({ ...resume, next: { ...next, arguments: { ...args, resume: { jobId: "other" } } } }) },
    { content: text(inspect) }, { content: text(status), structuredContent: inspect },
    { ...ok, content: text({ ...status, next: { tool: "editor.native.handoff.readiness" } }) },
    { ...ok, isError: true }, { ...ok, structuredContent: inspect }, { ...ok, content: text(inspect) },
    { ...ok, content: text({ ...status, error: { code: "PUBLISH_EVIDENCE_UNAVAILABLE" } }) },
  ]) assert.equal(report(result).recommendedNextAction, "inspect");
  for (const changes of [{ build: "mismatch" }, { console: "locked" }] as const) {
    assert.doesNotMatch(JSON.stringify(diagnose({ ...snapshot, ...changes })), /"verificationOnly":true/);
  }
});

test("historical claims require distinct, nonempty record identities matching any supplied scope", () => {
  const verified = { ...publish, job: "independently-verified" } as const;
  for (const fingerprint of ["", "  ", search.fingerprint, "other-private-record"]) {
    const result = diagnose({ publish: { ...verified, fingerprint }, eligibility });
    assert.equal(result.records[1].historicalOutcome, "ambiguous-dispatch");
    assert.equal(result.records[1].recordedInvocation, "unknown");
    assert.equal(result.newOperation.status, "blocked");
    assert.equal(JSON.stringify(result).includes("private"), false);
  }
  const mismatch = diagnose({ search: { ...search, fingerprint: "other" }, publish: verified });
  assert.equal(mismatch.records[0].source, "reservation");
  assert.equal(mismatch.records[1].historicalOutcome, "verified");
  const collision = diagnoseRecovery({ search, publish: { ...publish, fingerprint: search.fingerprint } });
  assert.equal(collision.records[0].source, "reservation");
  assert.equal(collision.records[1].recordedInvocation, "unknown");
  assert.deepEqual(diagnoseRecovery({ publish: verified }).records, [mismatch.records[1]]);
});

test("a different job cannot borrow scoped eligibility or readback", () => {
  const other = "private-other-job";
  for (const changes of [
    { jobId: other, attempt: { ...attempt, jobId: other } },
    { jobId: other, attempt },
    { jobId: expected.jobId, attempt: { ...attempt, jobId: other } },
  ]) {
    const result = diagnose({ ...expected, eligibility, ...changes });
    assert.equal(result.newOperation.status, "blocked");
    assert.ok(result.newOperation.reasons.includes("scope-conflict"));
    assert.equal(result.attempt.reason, "attempt-unbound");
    assert.equal(result.recommendedNextAction, "inspect");
    assert.deepEqual(result.records, diagnose().records);
    assert.doesNotMatch(JSON.stringify(result), /private-/);
  }
  const matched = diagnose({ ...expected, eligibility, attempt });
  assert.equal(matched.newOperation.status, "eligible");
  assert.equal(matched.recommendedNextAction, "confirm-verification");
});
