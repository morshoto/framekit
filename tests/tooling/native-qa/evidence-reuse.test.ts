import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readQaEvidenceBundle } from "../../../scripts/native-qa/evidence-bundle.js";
import {
  assessQaEvidenceReuse,
  readQaEvidenceReuseAssessment,
  recordQaEvidenceReuseAssessment,
  type QaEvidenceReuseInput,
  type QaPriorEvidenceRecord,
  type QaReuseEvidenceIdentity,
} from "../../../scripts/native-qa/evidence-reuse.js";
import { claimDispatchIntent, createOrInspectRun, type QaRunManifest } from "../../../scripts/native-qa/run-store.js";

const candidateIdentity: QaReuseEvidenceIdentity = {
  candidateCommit: "a".repeat(40),
  candidateTree: "b".repeat(40),
  packageDigest: "1".repeat(64),
  mcpDigest: "2".repeat(64),
  pluginDigest: "3".repeat(64),
  extensionDigest: "4".repeat(64),
  artifactDigest: "5".repeat(64),
  sourceDigest: "6".repeat(64),
  targetDigest: "7".repeat(64),
  runtimeFingerprint: "8".repeat(64),
  semanticFingerprint: "9".repeat(64),
  operation: "rough-cut-publish",
};

const verifiedNativePrior: QaPriorEvidenceRecord = {
  schemaVersion: 1,
  qaRunId: "prior-native-run",
  evidenceClass: "headed-native",
  identity: { ...candidateIdentity },
  authorizationDigest: "c".repeat(64),
  createdTargetId: "event:disposable-01:project:rough-cut-01",
  dispatch: "DISPATCHED",
  readbackStatus: "verified",
  nativeQuiescence: "verified",
};

const runManifest: QaRunManifest = {
  qaRunId: "reuse-check-run",
  candidateCommit: candidateIdentity.candidateCommit,
  candidateTree: candidateIdentity.candidateTree,
  packageDigest: candidateIdentity.packageDigest,
  mcpDigest: candidateIdentity.mcpDigest,
  pluginDigest: candidateIdentity.pluginDigest,
  extensionDigest: candidateIdentity.extensionDigest,
  artifactDigest: candidateIdentity.artifactDigest,
  sourceDigest: candidateIdentity.sourceDigest,
  targetDigest: candidateIdentity.targetDigest,
  operation: "rough-cut-publish",
  authorizationDigest: null,
};

async function makePrivateRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-reuse-"));
  await chmod(root, 0o700);
  return root;
}

test("accepts prior headed-native proof only when all identities, readback, target, and quiescence match", () => {
  const decision = assessQaEvidenceReuse({ candidate: candidateIdentity, prior: verifiedNativePrior });
  assert.deepEqual(decision, {
    decision: "reusable",
    reason: "exact-headed-native-evidence-match",
    invalidatedFields: [],
    nextAction: "reuse-prior-evidence",
    dispatchAllowed: false,
    replayAllowed: false,
  });
});

test("invalidates reuse whenever any artifact, source, target, implementation, runtime, or semantic identity differs", () => {
  const identityKeys = Object.keys(candidateIdentity).filter(key => key !== "operation") as Array<Exclude<keyof QaReuseEvidenceIdentity, "operation">>;
  for (const key of identityKeys) {
    const mutated = { ...candidateIdentity, [key]: key.startsWith("candidate") ? "f".repeat(40) : "e".repeat(64) };
    const decision = assessQaEvidenceReuse({ candidate: mutated, prior: verifiedNativePrior });
    assert.equal(decision.decision, "invalidated");
    assert.equal(decision.reason, "identity-mismatch");
    assert.deepEqual(decision.invalidatedFields, [key]);
    assert.equal(decision.nextAction, "require-separate-authorized-operation");
    assert.equal(decision.dispatchAllowed, false);
    assert.equal(decision.replayAllowed, false);
  }
});

test("rejects headless-only and simulated-receiver evidence as reusable native proof", () => {
  for (const evidenceClass of ["headless-only", "simulated-receiver"] as const) {
    const decision = assessQaEvidenceReuse({
      candidate: candidateIdentity,
      prior: { ...verifiedNativePrior, evidenceClass },
    });
    assert.equal(decision.decision, "invalidated");
    assert.equal(decision.reason, "non-native-evidence-not-reusable");
    assert.equal(decision.nextAction, "require-separate-authorized-operation");
    assert.equal(decision.dispatchAllowed, false);
    assert.equal(decision.replayAllowed, false);
  }
});

test("routes interrupted pending readback with matching identity to verification-only resume without replay", () => {
  const decision = assessQaEvidenceReuse({
    candidate: candidateIdentity,
    prior: { ...verifiedNativePrior, readbackStatus: "pending" },
  });
  assert.deepEqual(decision, {
    decision: "invalidated",
    reason: "readback-pending-verification-only",
    invalidatedFields: [],
    nextAction: "verification-only-resume",
    dispatchAllowed: false,
    replayAllowed: false,
  });
});

test("never replays an uncertain dispatch or unproven native quiescence", () => {
  const uncertain = assessQaEvidenceReuse({
    candidate: candidateIdentity,
    prior: { ...verifiedNativePrior, dispatch: "UNKNOWN_AFTER_DISPATCH" },
  });
  assert.equal(uncertain.decision, "invalidated");
  assert.equal(uncertain.reason, "uncertain-dispatch-retained");
  assert.equal(uncertain.nextAction, "inspect-and-recover-reservation");
  assert.equal(uncertain.dispatchAllowed, false);
  assert.equal(uncertain.replayAllowed, false);

  const unproven = assessQaEvidenceReuse({
    candidate: candidateIdentity,
    prior: { ...verifiedNativePrior, nativeQuiescence: "unproven" },
  });
  assert.equal(unproven.decision, "invalidated");
  assert.equal(unproven.reason, "native-quiescence-unproven");
  assert.equal(unproven.nextAction, "inspect-and-recover-reservation");
  assert.equal(unproven.dispatchAllowed, false);
  assert.equal(unproven.replayAllowed, false);
});

test("invalidates failed or incomplete native proof and rejects path-like target IDs", () => {
  const failed = assessQaEvidenceReuse({
    candidate: candidateIdentity,
    prior: { ...verifiedNativePrior, readbackStatus: "failed" },
  });
  assert.equal(failed.decision, "invalidated");
  assert.equal(failed.reason, "readback-failed");
  assert.equal(failed.nextAction, "require-separate-authorized-operation");

  const missingAuth = assessQaEvidenceReuse({
    candidate: candidateIdentity,
    prior: { ...verifiedNativePrior, authorizationDigest: null },
  });
  assert.equal(missingAuth.decision, "invalidated");
  assert.equal(missingAuth.reason, "incomplete-native-proof");
  assert.equal(missingAuth.nextAction, "require-separate-authorized-operation");

  assert.throws(
    () => assessQaEvidenceReuse({
      candidate: candidateIdentity,
      prior: { ...verifiedNativePrior, createdTargetId: "/var/tmp/disposable/Library.fcpbundle" },
    }),
    /QA_REUSE_INPUT_INVALID/,
  );
});

test("persists sanitized evidence reuse decision idempotently and rejects conflicts or corruption", async () => {
  const root = await makePrivateRoot();
  try {
    await createOrInspectRun(root, runManifest);
    assert.equal(await readQaEvidenceReuseAssessment(root, runManifest.qaRunId), null);

    const input: QaEvidenceReuseInput = { candidate: candidateIdentity, prior: verifiedNativePrior };
    const recorded = await recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, input);
    assert.equal(recorded.decision, "reusable");
    assert.equal(recorded.priorQaRunId, verifiedNativePrior.qaRunId);
    assert.equal(recorded.createdTargetId, verifiedNativePrior.createdTargetId);
    assert.equal(recorded.dispatchAllowed, false);
    assert.equal(recorded.replayAllowed, false);

    // Idempotent repeat returns the exact same record.
    const repeated = await recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, input);
    assert.deepEqual(repeated, recorded);

    // Conflicting assessment for the same run fails closed.
    await assert.rejects(
      recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, {
        candidate: candidateIdentity,
        prior: { ...verifiedNativePrior, readbackStatus: "pending" },
      }),
      /QA_REUSE_EVIDENCE_CONFLICT/,
    );

    // Mismatched candidate identity against run manifest fails closed.
    await assert.rejects(
      recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, {
        candidate: { ...candidateIdentity, artifactDigest: "f".repeat(64) },
        prior: verifiedNativePrior,
      }),
      /QA_RUN_IDENTITY_MISMATCH/,
    );

    // Corrupting the persisted file fails closed on read.
    await writeFile(join(root, runManifest.qaRunId, "evidence-reuse.json"), "{corrupt");
    await assert.rejects(readQaEvidenceReuseAssessment(root, runManifest.qaRunId), /QA_REUSE_EVIDENCE_CORRUPT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("current run with uncertain dispatch cannot record a reusable decision and symlink records fail closed", async () => {
  const root = await makePrivateRoot();
  try {
    const authorizedManifest = { ...runManifest, authorizationDigest: "d".repeat(64) };
    await createOrInspectRun(root, authorizedManifest);
    await claimDispatchIntent(root, authorizedManifest, "pub-job-uncertain-1");

    const recorded = await recordQaEvidenceReuseAssessment(root, authorizedManifest.qaRunId, {
      candidate: candidateIdentity,
      prior: verifiedNativePrior,
    });
    assert.equal(recorded.decision, "invalidated");
    assert.equal(recorded.reason, "current-run-dispatch-uncertain");
    assert.equal(recorded.nextAction, "inspect-and-recover-reservation");
    assert.equal(recorded.dispatchAllowed, false);
    assert.equal(recorded.replayAllowed, false);

    const symlinkManifest = { ...runManifest, qaRunId: "reuse-symlink-run", artifactDigest: "d".repeat(64) };
    await createOrInspectRun(root, symlinkManifest);
    await symlink("/etc/hosts", join(root, symlinkManifest.qaRunId, "evidence-reuse.json"));
    await assert.rejects(readQaEvidenceReuseAssessment(root, symlinkManifest.qaRunId), /QA_RUN_UNSAFE_PATH/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("later uncertain dispatch on the same run invalidates a previously recorded reusable assessment on read", async () => {
  const root = await makePrivateRoot();
  try {
    const authorizedManifest = { ...runManifest, qaRunId: "reuse-later-uncertain", authorizationDigest: "e".repeat(64) };
    await createOrInspectRun(root, authorizedManifest);
    const initial = await recordQaEvidenceReuseAssessment(root, authorizedManifest.qaRunId, {
      candidate: candidateIdentity,
      prior: verifiedNativePrior,
    });
    assert.equal(initial.decision, "reusable");

    await claimDispatchIntent(root, authorizedManifest, "pub-job-uncertain-2");
    const reread = await readQaEvidenceReuseAssessment(root, authorizedManifest.qaRunId);
    assert.equal(reread?.decision, "invalidated");
    assert.equal(reread?.reason, "current-run-dispatch-uncertain");
    assert.equal(reread?.nextAction, "inspect-and-recover-reservation");
    assert.equal(reread?.dispatchAllowed, false);
    assert.equal(reread?.replayAllowed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence bundle and CLI expose persisted evidence reuse assessment without authorizing dispatch", async () => {
  const root = await makePrivateRoot();
  try {
    await createOrInspectRun(root, runManifest);
    const inputPath = join(root, "reuse-input.json");
    await writeFile(inputPath, JSON.stringify({ candidate: candidateIdentity, prior: verifiedNativePrior }), { mode: 0o600 });

    const assessCli = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/native-qa/cli.ts", "assess-evidence-reuse", root, runManifest.qaRunId, inputPath],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.equal(assessCli.status, 0, assessCli.stderr);
    const assessed = JSON.parse(assessCli.stdout) as { decision: string; reason: string; dispatchAllowed: boolean; replayAllowed: boolean };
    assert.equal(assessed.decision, "reusable");
    assert.equal(assessed.reason, "exact-headed-native-evidence-match");
    assert.equal(assessed.dispatchAllowed, false);
    assert.equal(assessed.replayAllowed, false);

    const readCli = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/native-qa/cli.ts", "evidence-reuse", root, runManifest.qaRunId],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.equal(readCli.status, 0, readCli.stderr);
    assert.deepEqual(JSON.parse(readCli.stdout), assessed);

    const bundle = await readQaEvidenceBundle(root, runManifest.qaRunId);
    assert.equal(bundle.verdict, "BLOCKED");
    assert.equal(bundle.dispatchAllowed, false);
    assert.equal(bundle.evidenceReuse?.decision, "reusable");
    assert.equal(bundle.evidenceReuse?.priorQaRunId, verifiedNativePrior.qaRunId);
    assert.equal(bundle.evidenceReuseError, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("idempotent reuse recording ignores candidate property order while rejecting changed values", async () => {
  const root = await makePrivateRoot();
  try {
    await createOrInspectRun(root, runManifest);
    const recorded = await recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, {
      candidate: candidateIdentity,
      prior: verifiedNativePrior,
    });

    const reorderedCandidate: QaReuseEvidenceIdentity = {
      operation: candidateIdentity.operation,
      semanticFingerprint: candidateIdentity.semanticFingerprint,
      runtimeFingerprint: candidateIdentity.runtimeFingerprint,
      targetDigest: candidateIdentity.targetDigest,
      sourceDigest: candidateIdentity.sourceDigest,
      artifactDigest: candidateIdentity.artifactDigest,
      extensionDigest: candidateIdentity.extensionDigest,
      pluginDigest: candidateIdentity.pluginDigest,
      mcpDigest: candidateIdentity.mcpDigest,
      packageDigest: candidateIdentity.packageDigest,
      candidateTree: candidateIdentity.candidateTree,
      candidateCommit: candidateIdentity.candidateCommit,
    };

    const repeated = await recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, {
      candidate: reorderedCandidate,
      prior: verifiedNativePrior,
    });
    assert.deepEqual(repeated, recorded);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects contradictory persisted reuse decisions on read", async () => {
  const root = await makePrivateRoot();
  try {
    await createOrInspectRun(root, runManifest);
    const valid = await recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, {
      candidate: candidateIdentity,
      prior: verifiedNativePrior,
    });

    const contradictoryMutations: Array<Record<string, unknown>> = [
      { ...valid, readbackStatus: "pending" },
      { ...valid, priorEvidenceClass: "headless-only" },
      { ...valid, priorAuthorizationDigest: null },
      { ...valid, createdTargetId: null },
      { ...valid, invalidatedFields: ["artifactDigest"] },
      { ...valid, reason: "readback-pending-verification-only" },
      { ...valid, nextAction: "verification-only-resume" },
      { ...valid, decision: "invalidated", reason: "exact-headed-native-evidence-match" },
      { ...valid, decision: "invalidated", nextAction: "reuse-prior-evidence" },
    ];

    for (const tampered of contradictoryMutations) {
      await writeFile(join(root, runManifest.qaRunId, "evidence-reuse.json"), `${JSON.stringify(tampered)}\n`);
      await assert.rejects(
        readQaEvidenceReuseAssessment(root, runManifest.qaRunId),
        /QA_REUSE_EVIDENCE_CORRUPT/,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("later uncertain dispatch overrides persisted verification-only assessment on read and keeps recording idempotent", async () => {
  const root = await makePrivateRoot();
  try {
    const authorizedManifest = { ...runManifest, qaRunId: "reuse-pending-later-uncertain", authorizationDigest: "f".repeat(64) };
    await createOrInspectRun(root, authorizedManifest);
    const pendingInput: QaEvidenceReuseInput = {
      candidate: candidateIdentity,
      prior: { ...verifiedNativePrior, readbackStatus: "pending" },
    };
    const initial = await recordQaEvidenceReuseAssessment(root, authorizedManifest.qaRunId, pendingInput);
    assert.equal(initial.decision, "invalidated");
    assert.equal(initial.reason, "readback-pending-verification-only");
    assert.equal(initial.nextAction, "verification-only-resume");

    await claimDispatchIntent(root, authorizedManifest, "pub-job-uncertain-3");

    const reread = await readQaEvidenceReuseAssessment(root, authorizedManifest.qaRunId);
    assert.equal(reread?.decision, "invalidated");
    assert.equal(reread?.reason, "current-run-dispatch-uncertain");
    assert.equal(reread?.nextAction, "inspect-and-recover-reservation");
    assert.equal(reread?.dispatchAllowed, false);
    assert.equal(reread?.replayAllowed, false);

    // Repeating the same assessment after uncertain dispatch remains idempotent rather than conflicting.
    const repeated = await recordQaEvidenceReuseAssessment(root, authorizedManifest.qaRunId, pendingInput);
    assert.deepEqual(repeated, reread);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence bundle isolates corrupt or unsafe reuse record without hiding remaining evidence or confusing it with absence", async () => {
  const root = await makePrivateRoot();
  try {
    await createOrInspectRun(root, runManifest);
    const absentBundle = await readQaEvidenceBundle(root, runManifest.qaRunId);
    assert.equal(absentBundle.evidenceReuse, null);
    assert.equal(absentBundle.evidenceReuseError, null);

    await writeFile(join(root, runManifest.qaRunId, "evidence-reuse.json"), "{corrupt");
    const corruptBundle = await readQaEvidenceBundle(root, runManifest.qaRunId);
    assert.equal(corruptBundle.run.manifest.qaRunId, runManifest.qaRunId);
    assert.equal(corruptBundle.verdict, "BLOCKED");
    assert.equal(corruptBundle.dispatchAllowed, false);
    assert.equal(corruptBundle.evidenceReuse, null);
    assert.equal(corruptBundle.evidenceReuseError, "QA_REUSE_EVIDENCE_CORRUPT");

    const symlinkManifest = { ...runManifest, qaRunId: "bundle-reuse-symlink", artifactDigest: "c".repeat(64) };
    await createOrInspectRun(root, symlinkManifest);
    await symlink("/etc/hosts", join(root, symlinkManifest.qaRunId, "evidence-reuse.json"));
    const unsafeBundle = await readQaEvidenceBundle(root, symlinkManifest.qaRunId);
    assert.equal(unsafeBundle.run.manifest.qaRunId, symlinkManifest.qaRunId);
    assert.equal(unsafeBundle.evidenceReuse, null);
    assert.equal(unsafeBundle.evidenceReuseError, "QA_RUN_UNSAFE_PATH");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an undispatched run cannot cite itself as verified prior proof", async t => {
  const root = await makePrivateRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  await createOrInspectRun(root, runManifest);
  await assert.rejects(recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, {
    candidate: candidateIdentity, prior: { ...verifiedNativePrior, qaRunId: runManifest.qaRunId },
  }), /QA_REUSE_INPUT_INVALID/);
  assert.equal(await readQaEvidenceReuseAssessment(root, runManifest.qaRunId), null);
});

test("different prior inputs yielding the same invalidation are conflicting evidence", async t => {
  const root = await makePrivateRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  await createOrInspectRun(root, runManifest);
  const prior = { ...verifiedNativePrior, identity: { ...candidateIdentity, sourceDigest: "a".repeat(64) } };
  const record = (changes: Partial<QaPriorEvidenceRecord>) => recordQaEvidenceReuseAssessment(root,
    runManifest.qaRunId, { candidate: candidateIdentity, prior: { ...prior, ...changes } });
  const initial = await record({});
  assert.deepEqual(initial.invalidatedFields, ["sourceDigest"]);
  await assert.rejects(record({ identity: { ...prior.identity, sourceDigest: "b".repeat(64) } }), /QA_REUSE_EVIDENCE_CONFLICT/);
  await assert.rejects(record({ dispatch: "NOT_DISPATCHED" }), /QA_REUSE_EVIDENCE_CONFLICT/);
  assert.deepEqual(await record({}), initial);
});

test("readback recomputes verification-only eligibility and rejects incomplete historical records", async t => {
  const root = await makePrivateRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  await createOrInspectRun(root, runManifest);
  const value = await recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, {
    candidate: candidateIdentity, prior: { ...verifiedNativePrior, readbackStatus: "pending" },
  });
  for (const change of [{ priorQaRunId: runManifest.qaRunId }, { schemaVersion: 1 },
    { priorDispatch: "NOT_DISPATCHED" }, { priorNativeQuiescence: "unproven" },
    { priorIdentity: { ...candidateIdentity, sourceDigest: "a".repeat(64) } }, { readbackStatus: "failed" }]) {
    await writeFile(join(root, runManifest.qaRunId, "evidence-reuse.json"), JSON.stringify({ ...value, ...change }));
    await assert.rejects(readQaEvidenceReuseAssessment(root, runManifest.qaRunId), /QA_REUSE_EVIDENCE_CORRUPT/);
  }
});

test("external proof cannot shadow a local run, even after the assessment was recorded", async t => {
  const root = await makePrivateRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  await createOrInspectRun(root, runManifest);
  const input = { candidate: candidateIdentity, prior: verifiedNativePrior };
  await recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, input);
  await createOrInspectRun(root, { ...runManifest, qaRunId: verifiedNativePrior.qaRunId, sourceDigest: "d".repeat(64) });
  await assert.rejects(readQaEvidenceReuseAssessment(root, runManifest.qaRunId), /QA_REUSE_EVIDENCE_CORRUPT/);
  await assert.rejects(recordQaEvidenceReuseAssessment(root, runManifest.qaRunId, input), /QA_REUSE_INPUT_INVALID/);
});
