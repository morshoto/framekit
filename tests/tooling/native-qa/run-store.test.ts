import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentVideoRuntime } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { FinalCutProjectPublisher } from "@framekit/final-cut";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";
import { bindQaAuthorization, claimDispatchIntent, createOrInspectRun, inspectRun, markDispatchUncertain } from "../../../scripts/native-qa/run-store.js";
import { runPublishStages } from "../../support/native-qa-publish-stages.mjs";
import { readQaEvidence, resumeHeadlessQaRun, startQaRun } from "../../../scripts/native-qa/supervisor.js";
import { publishQaRecord } from "../../../scripts/native-qa/atomic-record.js";
import { readQaArtifactEvidence, verifyQaArtifact } from "../../../scripts/native-qa/artifact-evidence.js";
import { inspectQaPublisher, inspectQaPublisherFromStore } from "../../../scripts/native-qa/publisher-inspection.js";
import { readPersistedFinalCutPublishJobStatus } from "../../../scripts/native-qa/publisher-store-status.js";
import { verifyQaPublisherFixture, readQaPublisherFixtureEvidence } from "../../../scripts/native-qa/publisher-fixture-evidence.js";
import { verifyQaPublisherSources, readQaPublisherSourceEvidence } from "../../../scripts/native-qa/publisher-source-evidence.js";
import { recordQaPublisherStage, readQaPublisherStages } from "../../../scripts/native-qa/publisher-stages.js";
import { publisherTargetDigest } from "../../../scripts/native-qa/publisher-supervision.js";
import { resumeSupervisedQaPublisherVerification, runSupervisedQaPublisher } from "../../support/native-qa-publisher-harness.js";
import { readQaEvidenceBundle } from "../../../scripts/native-qa/evidence-bundle.js";
import { readQaPublisherObservation, startQaPublisherObservation } from "../../../scripts/native-qa/publisher-observation.js";
import { ScriptedNativeReceiver } from "../../support/simulated-native-receiver.js";

import { publisherTarget, manifest, cleanGitEnvironment, createQaPublisherFixture } from "./run-store-fixtures.js";

test("simulation read observes a result published during inspection consistently", async () => {
  const { performQaPublisherSimulation, readQaPublisherSimulation } = await import("../../../scripts/native-qa/publisher-simulation.js");
  const root = await mkdtemp(join(tmpdir(), "framekit-simulation-read-race-"));
  const originalLstat = fs.promises.lstat;
  try {
    const fixture = await createQaPublisherFixture(root, false);
    const spec = { artifactPath: fixture.artifact, target: publisherTarget, mode: "pending" as const };
    await createOrInspectRun(root, fixture.bound, "publisher-simulation-v1");
    const digest = createHash("sha256").update(JSON.stringify({ artifactPath: spec.artifactPath,
      targetDigest: publisherTargetDigest(spec.target), mode: spec.mode })).digest("hex");
    await publishQaRecord(join(root, fixture.bound.qaRunId, "simulation-request.json"), `${JSON.stringify({ schemaVersion: 1, digest })}\n`);
    let interleaved = false;
    fs.promises.lstat = (async (...args: Parameters<typeof originalLstat>) => {
      if (!interleaved && String(args[0]).endsWith("/simulation-result.json")) {
        interleaved = true;
        await performQaPublisherSimulation(root, fixture.bound.qaRunId, spec);
      }
      return originalLstat(...args);
    }) as typeof originalLstat;
    syncBuiltinESMExports();
    const result = await readQaPublisherSimulation(root, fixture.bound.qaRunId);
    assert.equal(interleaved, true);
    assert.equal(result.status, "verification-pending");
    assert.equal(result.dispatchAllowed, false);
  } finally {
    fs.promises.lstat = originalLstat;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("detached publisher simulation survives client exit without redispatch", async () => {
  const { performQaPublisherSimulation, readQaPublisherSimulation } = await import("../../../scripts/native-qa/publisher-simulation.js");
  for (const mode of ["pending", "accepted-response-lost", "intent-before-dispatch"] as const) {
    const root = await mkdtemp(join(tmpdir(), "framekit-detached-publisher-simulation-"));
    try {
      const fixture = await createQaPublisherFixture(root, false);
      const manifestPath = join(root, "manifest.json");
      const specPath = join(root, "spec.json");
      const spec = { artifactPath: fixture.artifact, target: publisherTarget, mode };
      await writeFile(manifestPath, JSON.stringify(fixture.bound));
      await writeFile(specPath, JSON.stringify(spec));
      const cli = ["--import", "tsx", "scripts/native-qa/cli.ts"];
      const start = spawnSync(process.execPath, [...cli, "start-publisher-simulation", root, manifestPath, specPath], { encoding: "utf8", timeout: 10000 });
      assert.equal(start.status, 0, start.stderr);
      assert.equal(JSON.parse(start.stdout).scheduled, true);
      let result: Awaited<ReturnType<typeof readQaPublisherSimulation>> | undefined;
      for (let i = 0; i < 200; i++) {
        result = await readQaPublisherSimulation(root, fixture.bound.qaRunId);
        if (result.status !== "pending-or-interrupted") break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(result?.status, mode === "pending" ? "verification-pending" : "dispatch-outcome-unknown");
      assert.equal(result?.scope, "simulated-receiver");
      assert.equal(result?.verdict, "BLOCKED");
      assert.equal(result?.dispatchAllowed, false);
      const reopened = spawnSync(process.execPath, [...cli, "publisher-simulation", root, fixture.bound.qaRunId], { encoding: "utf8", timeout: 10000 });
      assert.equal(reopened.status, 0, reopened.stderr);
      assert.deepEqual(JSON.parse(reopened.stdout), result);
      const run = await inspectRun(root, fixture.bound.qaRunId);
      assert.equal(run.headlessProfile, "publisher-simulation-v1");
      assert.equal(run.dispatch, "UNKNOWN_AFTER_DISPATCH");
      const bundle = await readQaEvidenceBundle(root, fixture.bound.qaRunId);
      assert.deepEqual(bundle.publisherSimulation, result);
      assert.doesNotMatch(JSON.stringify(bundle), /clip-a\.mp4|source\.mov/);
      const stages = await readQaPublisherStages(root, fixture.bound.qaRunId);
      assert.deepEqual(stages.stages.map(stage => stage.stage), mode === "pending" ? ["prepared", "dispatched"] : ["prepared"]);
      const duplicate = spawnSync(process.execPath, [...cli, "start-publisher-simulation", root, manifestPath, specPath], { encoding: "utf8", timeout: 10000 });
      assert.equal(duplicate.status, 0, duplicate.stderr);
      assert.equal(JSON.parse(duplicate.stdout).scheduled, false);
      await performQaPublisherSimulation(root, fixture.bound.qaRunId, spec);
      await writeFile(specPath, JSON.stringify({ ...spec, mode: mode === "pending" ? "accepted-response-lost" : "pending" }));
      const changed = spawnSync(process.execPath, [...cli, "start-publisher-simulation", root, manifestPath, specPath], { encoding: "utf8", timeout: 10000 });
      assert.notEqual(changed.status, 0);
      assert.match(changed.stderr, /QA_SIMULATION_IDENTITY_MISMATCH/);
      assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages, stages.stages);
      await assert.rejects(resumeHeadlessQaRun(root, fixture.bound.qaRunId, fixture.artifact, { publisherFixture: true }), /QA_WORKER_PROFILE_MISMATCH/);
      await writeFile(join(root, fixture.bound.qaRunId, "simulation-result.json"), "{}");
      await assert.rejects(readQaPublisherSimulation(root, fixture.bound.qaRunId), /QA_SIMULATION_RESULT_CORRUPT/);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("detached simulation blocks changed source before dispatch", async () => {
  const { startQaPublisherSimulation, readQaPublisherSimulation } = await import("../../../scripts/native-qa/publisher-simulation.js");
  const root = await mkdtemp(join(tmpdir(), "framekit-simulation-source-drift-"));
  try {
    const fixture = await createQaPublisherFixture(root, false);
    await writeFile(fixture.entries[0]!.source, "changed after approval");
    const spec = { artifactPath: fixture.artifact, target: publisherTarget, mode: "pending" as const };
    const preload = join(root, "preload.cjs");
    const marker = join(root, "preload-ran");
    await writeFile(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
    const oldNodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--require=${preload}`;
    try { assert.equal((await startQaPublisherSimulation(root, fixture.bound, spec)).scheduled, true); }
    finally {
      if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = oldNodeOptions;
    }
    let result: Awaited<ReturnType<typeof readQaPublisherSimulation>> | undefined;
    for (let i = 0; i < 200; i++) {
      result = await readQaPublisherSimulation(root, fixture.bound.qaRunId);
      if (result.status !== "pending-or-interrupted") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(result?.status, "preflight-blocked");
    assert.equal((await inspectRun(root, fixture.bound.qaRunId)).dispatch, "NOT_DISPATCHED");
    await assert.rejects(lstat(marker), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages, []);
    assert.equal((await startQaPublisherSimulation(root, fixture.bound, spec)).scheduled, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("detached simulation ignores a configured native receiver socket", async () => {
  const { startQaPublisherSimulation, readQaPublisherSimulation } = await import("../../../scripts/native-qa/publisher-simulation.js");
  const root = await mkdtemp(join(tmpdir(), "fk-sim-socket-"));
  const socket = join(root, "receiver.sock");
  let connections = 0;
  let injectedCalls = 0;
  const server = createServer((connection) => { connections++; connection.destroy(); });
  const previous = { socket: process.env.FRAMEKIT_FINAL_CUT_SOCKET, editor: process.env.FRAMEKIT_EDITOR,
    writes: process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES, auto: process.env.FRAMEKIT_AUTO_CONNECT };
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    const fixture = await createQaPublisherFixture(root, false);
    process.env.FRAMEKIT_FINAL_CUT_SOCKET = socket;
    process.env.FRAMEKIT_EDITOR = "final-cut-live";
    process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES = "1";
    process.env.FRAMEKIT_AUTO_CONNECT = "1";
    const spec = { artifactPath: fixture.artifact, target: publisherTarget, mode: "pending" as const };
    const injectedPublisher = async () => { injectedCalls++; throw new Error("unexpected publisher"); };
    const injectedNoopGate = async () => { injectedCalls++; };
    const started = await Reflect.apply(startQaPublisherSimulation, undefined, [root, fixture.bound, spec, injectedPublisher, injectedNoopGate]);
    assert.equal(started.scheduled, true);
    let result: Awaited<ReturnType<typeof readQaPublisherSimulation>> | undefined;
    for (let i = 0; i < 200; i++) {
      result = await readQaPublisherSimulation(root, fixture.bound.qaRunId);
      if (result.status !== "pending-or-interrupted") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(result?.status, "verification-pending");
    assert.equal(result?.dispatchAllowed, false);
    assert.equal(connections, 0);
    assert.equal(injectedCalls, 0);
  } finally {
    for (const [key, value] of Object.entries({ FRAMEKIT_FINAL_CUT_SOCKET: previous.socket, FRAMEKIT_EDITOR: previous.editor,
      FRAMEKIT_FINAL_CUT_NATIVE_WRITES: previous.writes, FRAMEKIT_AUTO_CONNECT: previous.auto })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("detached headless worker rejects inherited Node preloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-headless-preload-"));
  const preload = join(root, "preload.cjs"); const marker = join(root, "preload-ran");
  const oldNodeOptions = process.env.NODE_OPTIONS;
  try {
    await writeFile(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
    process.env.NODE_OPTIONS = `--require=${preload}`;
    try { await startQaRun(root, { ...manifest, authorizationDigest: null }); }
    finally {
      if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = oldNodeOptions;
    }
    let result;
    for (let i = 0; i < 100; i++) {
      result = await readQaEvidence(root, manifest.qaRunId);
      if (result.result !== "pending-or-interrupted") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(result?.result, "candidate-mismatch");
    assert.equal(result.dispatch, "NOT_DISPATCHED");
    await assert.rejects(lstat(marker), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  } finally {
    if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldNodeOptions;
    await rm(root, { recursive: true, force: true });
  }
});

test("detached publisher observation rejects inherited Node preloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-observer-preload-"));
  const preload = join(root, "preload.cjs"); const marker = join(root, "preload-ran");
  const oldNodeOptions = process.env.NODE_OPTIONS;
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-fixture");
    await writeFile(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
    process.env.NODE_OPTIONS = `--require=${preload}`;
    try { await startQaPublisherObservation(root, manifest.qaRunId, "status-0", join(root, "missing-store")); }
    finally {
      if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = oldNodeOptions;
    }
    let result;
    for (let i = 0; i < 100; i++) {
      result = await readQaPublisherObservation(root, manifest.qaRunId, "status-0");
      if (result.status === "recorded") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(result?.status, "recorded");
    assert.equal(result.dispatchAllowed, false);
    await assert.rejects(lstat(marker), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  } finally {
    if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldNodeOptions;
    await rm(root, { recursive: true, force: true });
  }
});

test("headless QA exposes no caller-controlled publisher or verification seam", async () => {
  const production = await import("../../../scripts/native-qa/publisher-supervision.js");
  assert.deepEqual(Object.keys(production).sort(), ["publisherTargetDigest", "readQaPublisherVerificationClaim", "runSupervisedQaPublisherSimulation"]);
});

test("test-only harness rejects publisher callbacks for simulation runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-simulation-native-route-"));
  try {
    const fixture = await createQaPublisherFixture(root, false);
    await createOrInspectRun(root, fixture.bound, "publisher-simulation-v1");
    let calls = 0;
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: publisherTarget.libraryPath, artifactDigest: fixture.bound.artifactDigest };
    await assert.rejects(runSupervisedQaPublisher(root, fixture.bound, input, async () => { calls++; throw new Error("unexpected publisher"); }, async () => {}, publisherTarget), /QA_WORKER_PROFILE_MISMATCH/);
    await assert.rejects(resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, publisherTarget, async () => {}, async () => { calls++; throw new Error("unexpected verifier"); }), /QA_WORKER_PROFILE_MISMATCH/);
    assert.equal(calls, 0);
    assert.equal((await inspectRun(root, fixture.bound.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the fixed fake publisher cannot consume a non-simulation run", async () => {
  const { runSupervisedQaPublisherSimulation } = await import("../../../scripts/native-qa/publisher-supervision.js");
  const root = await mkdtemp(join(tmpdir(), "framekit-real-run-simulation-route-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    await assert.rejects(runSupervisedQaPublisherSimulation(root, fixture.bound, fixture.artifact, publisherTarget, "pending"), /QA_WORKER_PROFILE_MISMATCH/);
    assert.equal((await inspectRun(root, fixture.bound.qaRunId)).dispatch, "NOT_DISPATCHED");
    assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent simulation clients create at most one worker", async () => {
  const { startQaPublisherSimulation, readQaPublisherSimulation } = await import("../../../scripts/native-qa/publisher-simulation.js");
  const root = await mkdtemp(join(tmpdir(), "framekit-simulation-start-race-"));
  try {
    const fixture = await createQaPublisherFixture(root, false);
    const spec = { artifactPath: fixture.artifact, target: publisherTarget, mode: "pending" as const };
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => startQaPublisherSimulation(root, fixture.bound, spec)));
    assert.equal(attempts.filter(item => item.status === "fulfilled" && item.value.scheduled).length, 1);
    assert.ok(attempts.filter(item => item.status === "rejected").every(item => /QA_RUN_NOT_FOUND_OR_INCOMPLETE|QA_RUN_CORRUPT|QA_SIMULATION_REQUEST_CORRUPT/.test(String(item.reason))));
    let result: Awaited<ReturnType<typeof readQaPublisherSimulation>> | undefined;
    for (let i = 0; i < 200; i++) {
      result = await readQaPublisherSimulation(root, fixture.bound.qaRunId);
      if (result.status !== "pending-or-interrupted") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(result?.status, "verification-pending");
    assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages.map(stage => stage.stage), ["prepared", "dispatched"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("supervised verification resumes once without another publish dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-verify-resume-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const jobId = "publish-job-123";
    await recordQaPublisherStage(root, fixture.bound.qaRunId, "prepared", { jobId, state: "awaiting-confirmation", artifactDigest: fixture.bound.artifactDigest });
    await claimDispatchIntent(root, fixture.bound, jobId);
    await recordQaPublisherStage(root, fixture.bound.qaRunId, "dispatched", { jobId, state: "verification-pending", nextAction: "confirm-verification", delivery: { status: "dispatched" }, recoveryReservation: { retained: true } });
    let verifies = 0;
    const verify = async (id: string) => {
      verifies++;
      assert.equal(id, jobId);
      return { jobId, state: "verified", result: { verified: true, sourceMediaIntegrity: { unchanged: true, digests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } }, recoveryReservation: { retained: true } };
    };
    await assert.rejects(resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, { ...publisherTarget, projectId: "wrong" }, async () => {}, verify), /QA_RUN_TARGET_MISMATCH/);
    assert.equal(verifies, 0);
    const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () => resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, publisherTarget, async () => {}, verify)));
    assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
    assert.equal(verifies, 1);
    assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages.map(stage => stage.stage), ["prepared", "dispatched", "verification-recovery-required"]);
    assert.equal((await readQaEvidenceBundle(root, fixture.bound.qaRunId)).publisherVerification?.status, "observation-recorded");
    assert.equal((await inspectRun(root, fixture.bound.qaRunId)).dispatch, "UNKNOWN_AFTER_DISPATCH");
    await assert.rejects(resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, publisherTarget, async () => {}, verify));
    assert.equal(verifies, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("verification response loss retains the claim and cannot trigger another readback", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-verify-loss-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const jobId = "publish-job-123";
    await recordQaPublisherStage(root, fixture.bound.qaRunId, "prepared", { jobId, state: "awaiting-confirmation", artifactDigest: fixture.bound.artifactDigest });
    await claimDispatchIntent(root, fixture.bound, jobId);
    await recordQaPublisherStage(root, fixture.bound.qaRunId, "dispatched", { jobId, state: "verification-pending", nextAction: "confirm-verification", delivery: { status: "dispatched" } });
    let verifies = 0;
    const verify = async () => { verifies++; throw new Error("lost verification response"); };
    await assert.rejects(resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, publisherTarget, async () => { throw new Error("not ready"); }, verify), /not ready/);
    assert.equal(verifies, 0);
    await assert.rejects(resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, publisherTarget, async () => {}, verify), /lost verification response/);
    await assert.rejects(resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, publisherTarget, async () => {}, verify), /QA_VERIFICATION_ALREADY_CLAIMED/);
    assert.equal(verifies, 1);
    assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages.map(stage => stage.stage), ["prepared", "dispatched"]);
    assert.equal((await inspectRun(root, fixture.bound.qaRunId)).verdict, "BLOCKED");
    const bundle = await readQaEvidenceBundle(root, fixture.bound.qaRunId);
    assert.equal(bundle.publisherVerification?.status, "claimed-outcome-unknown");
    assert.equal(bundle.publisherVerification?.dispatchAllowed, false);
    await writeFile(join(root, fixture.bound.qaRunId, "verification-attempt.json"), "{}");
    await assert.rejects(readQaEvidenceBundle(root, fixture.bound.qaRunId), /QA_VERIFICATION_CLAIM_CORRUPT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("late simulated receiver acceptance does not trigger a second publisher dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-late-receiver-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const manifest = fixture.bound;
    const receiver = new ScriptedNativeReceiver([{ kind: "lose-response" }]);
    const identity = { operationId: "job-123", targetId: "fixture-target", sourceDigest: manifest.sourceDigest, desiredDigest: manifest.artifactDigest, revisionId: "revision-1" };
    const call = async (name: string) => {
      if (name === "artifact.publish.preview") return { jobId: identity.operationId, state: "awaiting-confirmation", artifactDigest: manifest.artifactDigest, targetLibraryPath: "/fixture/library", sourceProof: { sourceMediaDigests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } };
      receiver.recordPublisherCall();
      await receiver.dispatch(identity);
      throw new Error("simulated lost response");
    };
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: "/fixture/library", artifactDigest: manifest.artifactDigest };
    await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async () => {}, publisherTarget), /PUBLISH_DISPATCH_UNCERTAIN/);
    const restarted = ScriptedNativeReceiver.restore(JSON.parse(JSON.stringify(receiver.snapshot())));
    restarted.reply(identity.operationId, "accepted");
    assert.equal(restarted.inspect(identity.operationId)?.state, "accepted");
    await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async () => {}, publisherTarget), /QA_DISPATCH_ALREADY_CLAIMED/);
    assert.equal(receiver.publisherCalls(), 1);
    assert.equal(restarted.trace().filter(event => event.kind === "dispatch").length, 1);
    const status = await inspectRun(root, manifest.qaRunId);
    assert.equal(status.dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.equal(status.verdict, "BLOCKED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher refuses each changed or missing run identity before contacting receiver", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-identity-fields-"));
  try {
    await createOrInspectRun(root, manifest);
    const fields = ["candidateCommit", "candidateTree", "packageDigest", "mcpDigest", "pluginDigest", "extensionDigest", "targetDigest", "artifactDigest", "sourceDigest", "authorizationDigest"] as const;
    const input = { artifactPath: "/fixture/artifact", transactionId: "fixture", targetLibraryPath: "/fixture/library", artifactDigest: manifest.artifactDigest };
    let calls = 0;
    const call = async () => { calls++; throw new Error("unexpected publisher call"); };
    for (const field of fields) {
      const original = manifest[field];
      const changed = { ...manifest, [field]: (original[0] === "f" ? "e" : "f") + original.slice(1) };
      await assert.rejects(runSupervisedQaPublisher(root, changed, input, call, async () => {}, publisherTarget), /QA_RUN_IDENTITY_MISMATCH/, field);
      const missing = { ...manifest } as Partial<typeof manifest>;
      delete missing[field];
      await assert.rejects(runSupervisedQaPublisher(root, missing as typeof manifest, input, call, async () => {}, publisherTarget), /QA_RUN_IDENTITY_MISMATCH/, field);
    }
    assert.equal(calls, 0);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher rejects a changed target before preview or dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-target-binding-"));
  try {
    await createOrInspectRun(root, manifest);
    let calls = 0;
    const call = async () => { calls++; throw new Error("unexpected publisher call"); };
    const input = { artifactPath: "/fixture/artifact", transactionId: "fixture", targetLibraryPath: publisherTarget.libraryPath, artifactDigest: manifest.artifactDigest };
    for (const field of ["libraryPath", "projectId", "sequenceId", "revisionId"] as const) {
      await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async () => {}, { ...publisherTarget, [field]: `${publisherTarget[field]}-changed` }), /QA_RUN_TARGET_MISMATCH/);
    }
    await assert.rejects(runSupervisedQaPublisher(root, manifest, { ...input, targetLibraryPath: "/fixture/other" }, call, async () => {}, publisherTarget), /QA_RUN_TARGET_MISMATCH/);
    await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async () => {}, publisherTarget), /QA_PUBLISH_EXECUTION_REQUIRED/);
    assert.equal(calls, 0);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher snapshots the requested target before asynchronous checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-target-snapshot-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const manifest = fixture.bound;
    const target = { ...publisherTarget };
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: target.libraryPath, artifactDigest: manifest.artifactDigest };
    const call = async () => { throw new Error("preview reached"); };
    const running = runSupervisedQaPublisher(root, manifest, input, call, async () => {}, target);
    target.projectId = "changed-after-start";
    await assert.rejects(running, /preview reached/);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("readiness gate receives the immutable approved target", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-ready-target-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const manifest = fixture.bound;
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: publisherTarget.libraryPath, artifactDigest: manifest.artifactDigest };
    const call = async (name: string) => {
      if (name === "artifact.publish.preview") return { jobId: "job-123", state: "awaiting-confirmation", artifactDigest: manifest.artifactDigest, targetLibraryPath: publisherTarget.libraryPath, sourceProof: { sourceMediaDigests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } };
      throw new Error("stop after dispatch");
    };
    let seen: unknown;
    await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async (_jobId, target) => {
      seen = target;
      assert.deepEqual(target, publisherTarget);
      assert.equal(Object.isFrozen(target), true);
      throw new Error("stop before dispatch");
    }, publisherTarget), /stop before dispatch/);
    assert.deepEqual(seen, publisherTarget);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("evidence entry point returns persisted publisher observations without native proof", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-bundle-"));
  try {
    await createOrInspectRun(root, manifest);
    await recordQaPublisherStage(root, manifest.qaRunId, "prepared", { jobId: "job-123", state: "awaiting-confirmation", artifactDigest: manifest.artifactDigest });
    await claimDispatchIntent(root, manifest, "job-123");
    const bundle = await readQaEvidenceBundle(root, manifest.qaRunId);
    assert.equal(bundle.dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.equal(bundle.verdict, "BLOCKED");
    assert.equal(bundle.nativeQuiescence, "unproven");
    assert.equal(bundle.publisherStages.stages[0]?.jobId, "job-123");
    assert.equal(bundle.headless.result, "pending-or-interrupted");
    const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "evidence-bundle", root, manifest.qaRunId], { encoding: "utf8", timeout: 10000 });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), bundle);
    await writeFile(join(root, manifest.qaRunId, "publisher-stage-1.json"), "invalid");
    await assert.rejects(readQaEvidenceBundle(root, manifest.qaRunId), /QA_STAGE_CORRUPT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("supervised publisher retains uncertain intent after a lost receiver response", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-supervised-publish-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const manifest = fixture.bound;
    let dispatches = 0;
    const call = async (name: string) => {
      if (name === "artifact.publish.preview") return { jobId: "job-123", state: "awaiting-confirmation", artifactDigest: manifest.artifactDigest, targetLibraryPath: "/fixture/library", sourceProof: { sourceMediaDigests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } };
      dispatches++;
      throw new Error("simulated lost response");
    };
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: "/fixture/library", artifactDigest: manifest.artifactDigest };
    await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async () => {}, publisherTarget), /PUBLISH_DISPATCH_UNCERTAIN/);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.deepEqual((await readQaPublisherStages(root, manifest.qaRunId)).stages.map(value => value.stage), ["prepared"]);
    await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async () => {}, publisherTarget), /QA_DISPATCH_ALREADY_CLAIMED/);
    assert.equal(dispatches, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("supervised publisher never dispatches when readiness fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-supervised-gate-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const manifest = fixture.bound;
    let executions = 0;
    const call = async (name: string) => {
      if (name === "artifact.publish.preview") return { jobId: "job-123", state: "awaiting-confirmation", artifactDigest: manifest.artifactDigest, targetLibraryPath: "/fixture/library", sourceProof: { sourceMediaDigests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } };
      executions++; throw new Error("unexpected dispatch");
    };
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: "/fixture/library", artifactDigest: manifest.artifactDigest };
    await assert.rejects(runSupervisedQaPublisher(root, manifest, input, call, async () => { throw new Error("not ready"); }, publisherTarget), /not ready/);
    assert.equal(executions, 0);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("supervised publish stops after dispatch for separate verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-supervised-separate-verification-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const jobId = "job-123";
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const call = async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "artifact.publish.preview") return { jobId, state: "awaiting-confirmation", artifactDigest: fixture.bound.artifactDigest,
        targetLibraryPath: publisherTarget.libraryPath, sourceProof: { sourceMediaDigests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } };
      if (name === "artifact.publish.execute" && args.confirmVerification !== true) return { jobId, state: "verification-pending", nextAction: "confirm-verification", delivery: { status: "dispatched" } };
      throw new Error("verification must not run in the dispatch phase");
    };
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: publisherTarget.libraryPath, artifactDigest: fixture.bound.artifactDigest };
    const result = await runSupervisedQaPublisher(root, fixture.bound, input, call, async () => {}, publisherTarget) as { state: string };
    assert.equal(result.state, "verification-pending");
    assert.equal(calls.filter(item => item.name === "artifact.publish.execute").length, 1);
    assert.equal(calls.some(item => item.args.confirmVerification === true), false);
    assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages.map(item => item.stage), ["prepared", "dispatched"]);
    assert.equal((await inspectRun(root, fixture.bound.qaRunId)).dispatch, "UNKNOWN_AFTER_DISPATCH");
    let verifications = 0;
    const resumed = await resumeSupervisedQaPublisherVerification(root, fixture.bound, fixture.artifact, publisherTarget, async () => {}, async (id) => {
      verifications++;
      return { jobId: id, state: "verified", result: { verified: true, sourceMediaIntegrity: { unchanged: true,
        digests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } }, recoveryReservation: { retained: true } };
    });
    assert.equal(verifications, 1);
    assert.equal(resumed.verdict, "BLOCKED");
    assert.equal(resumed.nativeQuiescence, "unproven");
    assert.deepEqual((await readQaPublisherStages(root, fixture.bound.qaRunId)).stages.map(item => item.stage), ["prepared", "dispatched", "verification-recovery-required"]);
    await assert.rejects(runSupervisedQaPublisher(root, fixture.bound, input, call, async () => {}, publisherTarget), /QA_DISPATCH_ALREADY_CLAIMED/);
    assert.equal(calls.filter(item => item.name === "artifact.publish.execute").length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent supervised publisher attempts dispatch at most once", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-supervised-race-"));
  try {
    const fixture = await createQaPublisherFixture(root);
    const manifest = fixture.bound;
    let executions = 0;
    const call = async (name: string) => {
      if (name === "artifact.publish.preview") return { jobId: "job-123", state: "awaiting-confirmation", artifactDigest: manifest.artifactDigest, targetLibraryPath: "/fixture/library", sourceProof: { sourceMediaDigests: fixture.entries.map(({ source, sha256 }) => ({ source, sha256 })) } };
      executions++; throw new Error("simulated lost response");
    };
    const input = { artifactPath: fixture.artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: "/fixture/library", artifactDigest: manifest.artifactDigest };
    const outcomes = await Promise.allSettled(Array.from({ length: 6 }, () => runSupervisedQaPublisher(root, manifest, input, call, async () => {}, publisherTarget)));
    assert.ok(outcomes.every(outcome => outcome.status === "rejected"));
    assert.equal(executions, 1);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "UNKNOWN_AFTER_DISPATCH");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("oversized QA records fail closed without weakening uncertain dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-oversized-"));
  try {
    await createOrInspectRun(root, manifest);
    const directory = join(root, manifest.qaRunId);
    const runPath = join(directory, "run.json");
    const original = await readFile(runPath, "utf8");
    await writeFile(runPath, original + " ".repeat(128 * 1024));
    await assert.rejects(inspectRun(root, manifest.qaRunId), /QA_RUN_CORRUPT/);
    await writeFile(runPath, original);
    await writeFile(join(directory, "headless-started"), JSON.stringify({ schemaVersion: 1, startedAt: "2026-01-01T00:00:00.000Z" }) + " ".repeat(128 * 1024));
    await assert.rejects(readQaEvidence(root, manifest.qaRunId), /QA_EVIDENCE_CORRUPT/);
    await writeFile(join(directory, "dispatch-uncertain"), JSON.stringify({ publishJobId: "job-1" }) + " ".repeat(128 * 1024));
    const uncertain = await inspectRun(root, manifest.qaRunId);
    assert.equal(uncertain.dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.equal(uncertain.publishJobId, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("oversized start manifest is rejected before a run is created", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-input-"));
  const input = join(root, "manifest.json");
  try {
    await writeFile(input, JSON.stringify(manifest) + " ".repeat(128 * 1024));
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "start", root, input], { encoding: "utf8", timeout: 10000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /QA_RECORD_INVALID/);
    await assert.rejects(lstat(join(root, manifest.qaRunId)), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher source evidence binds four file identities and bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-source-evidence-"));
  try {
    const { bound, artifact, entries, sources } = await createQaPublisherFixture(root);
    const evidence = await verifyQaPublisherSources(root, bound.qaRunId, artifact);
    assert.equal(evidence.sourceDigest, bound.sourceDigest);
    assert.equal(evidence.result, "matched"); assert.equal(evidence.scope, "snapshot-only");
    assert.equal(evidence.dispatchAllowed, false); assert.equal(evidence.nativeQuiescence, "unproven");
    assert.equal(JSON.stringify(evidence).includes(sources), false);
    assert.deepEqual(await readQaPublisherSourceEvidence(root, bound.qaRunId), evidence);
    const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "publisher-source-evidence", root, bound.qaRunId], { encoding: "utf8", timeout: 10000 });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), evidence);
    const verifyCli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "verify-publisher-sources", root, bound.qaRunId, artifact], { encoding: "utf8", timeout: 10000 });
    assert.equal(verifyCli.status, 0, verifyCli.stderr);
    assert.deepEqual(JSON.parse(verifyCli.stdout), evidence);
    let executions = 0;
    const input = { artifactPath: artifact, headlessExecutionId: "fixture-execution", targetLibraryPath: publisherTarget.libraryPath, artifactDigest: bound.artifactDigest };
    const badProof = async () => ({ jobId: "job-123", state: "awaiting-confirmation", artifactDigest: bound.artifactDigest,
      targetLibraryPath: publisherTarget.libraryPath, sourceProof: { sourceMediaDigests: entries.map(({ source, sha256 }, index) => ({ source, sha256: index === 0 ? "f".repeat(64) : sha256 })) } });
    await assert.rejects(runSupervisedQaPublisher(root, bound, input, badProof, async () => {}, publisherTarget), /QA_PUBLISH_SOURCE_MISMATCH/);
    assert.equal((await inspectRun(root, bound.qaRunId)).dispatch, "NOT_DISPATCHED");
    const call = async (name: string) => {
      if (name === "artifact.publish.preview") return { jobId: "job-123", state: "awaiting-confirmation", artifactDigest: bound.artifactDigest,
        targetLibraryPath: publisherTarget.libraryPath, sourceProof: { sourceMediaDigests: entries.map(({ source, sha256 }) => ({ source, sha256 })) } };
      executions++; throw new Error("unexpected dispatch");
    };
    await assert.rejects(runSupervisedQaPublisher(root, bound, input, call, async () => {
      await writeFile(entries[0]!.source, "replaced bytes");
    }, publisherTarget), /QA_SOURCE_DIGEST_MISMATCH/);
    assert.equal(executions, 0);
    assert.equal((await inspectRun(root, bound.qaRunId)).dispatch, "NOT_DISPATCHED");
    await assert.rejects(verifyQaPublisherSources(root, bound.qaRunId, artifact), /QA_SOURCE_DIGEST_MISMATCH/);
    await rm(entries[0]!.source);
    await assert.rejects(verifyQaPublisherSources(root, bound.qaRunId, artifact), /QA_SOURCE_UNSAFE/);
    await symlink(entries[1]!.source, entries[0]!.source);
    await assert.rejects(verifyQaPublisherSources(root, bound.qaRunId, artifact), /QA_SOURCE_UNSAFE/);
    await rm(entries[0]!.source);
    const { open } = await import("node:fs/promises");
    const oversized = await open(entries[0]!.source, "wx");
    try { await oversized.truncate(512 * 1024 * 1024 + 1); } finally { await oversized.close(); }
    await assert.rejects(verifyQaPublisherSources(root, bound.qaRunId, artifact), /QA_SOURCE_UNSAFE/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("headless profile is bound to the original run across clients", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-profile-"));
  try {
    const fixture = { ...manifest, authorizationDigest: null };
    const first = await createOrInspectRun(root, fixture, "publisher-e2e-v1");
    assert.equal(first.run.headlessProfile, "publisher-e2e-v1");
    const duplicate = await createOrInspectRun(root, { ...fixture, qaRunId: "other-client" }, "publisher-e2e-v1");
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.run.manifest.qaRunId, fixture.qaRunId);
    await assert.rejects(createOrInspectRun(root, fixture, "generic"), /QA_WORKER_PROFILE_MISMATCH/);
    await assert.rejects(createOrInspectRun(root, { ...fixture, qaRunId: "other-client" }, "generic"), /QA_WORKER_PROFILE_MISMATCH/);
    await assert.rejects(resumeHeadlessQaRun(root, fixture.qaRunId), /QA_WORKER_PROFILE_MISMATCH/);
    assert.equal((await inspectRun(root, fixture.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent profile claims cannot create different runs for the same job", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-profile-race-"));
  try {
    const base = { ...manifest, authorizationDigest: null };
    const results = await Promise.allSettled([
      createOrInspectRun(root, { ...base, qaRunId: "generic-run" }, "generic"),
      createOrInspectRun(root, { ...base, qaRunId: "fixture-run" }, "publisher-e2e-v1"),
    ]);
    const winner = results.find(result => result.status === "fulfilled" && result.value.created);
    assert.ok(winner && winner.status === "fulfilled");
    assert.equal(results.filter(result => result.status === "fulfilled" && result.value.created).length, 1);
    const other = winner.value.run.headlessProfile === "generic" ? "publisher-e2e-v1" : "generic";
    await assert.rejects(createOrInspectRun(root, { ...base, qaRunId: "retry-client" }, other), /QA_WORKER_PROFILE_MISMATCH/);
    assert.equal(winner.value.run.dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("legacy generic runs cannot be resumed as publisher fixtures", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-legacy-profile-"));
  try {
    const legacy = { ...manifest, authorizationDigest: null };
    await createOrInspectRun(root, legacy);
    await assert.rejects(createOrInspectRun(root, legacy, "publisher-e2e-v1"), /QA_WORKER_PROFILE_MISMATCH/);
    await assert.rejects(resumeHeadlessQaRun(root, legacy.qaRunId, join(root, "fixture.fcpxml"), { publisherFixture: true }), /QA_WORKER_PROFILE_MISMATCH/);
    assert.equal((await inspectRun(root, legacy.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("worker rejects input that changes the recorded profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-worker-profile-"));
  try {
    const bound = { ...manifest, authorizationDigest: null };
    await createOrInspectRun(root, bound, "publisher-e2e-v1");
    const worker = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/worker.ts", root, bound.qaRunId], { input: "{}", encoding: "utf8", timeout: 10000 });
    assert.notEqual(worker.status, 0);
    assert.match(worker.stderr, /QA_WORKER_PROFILE_MISMATCH/);
    await assert.rejects(lstat(join(root, bound.qaRunId, "headless-started")), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher fixture worker requires an explicit artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-fixture-worker-"));
  try {
    const input = join(root, "manifest.json");
    await writeFile(input, JSON.stringify({ ...manifest, authorizationDigest: null }));
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "start-publisher-fixture", root, input], { encoding: "utf8", timeout: 10000 });
    assert.notEqual(result.status, 0);
    await assert.rejects(inspectRun(root, manifest.qaRunId), /QA_RUN_NOT_FOUND_OR_INCOMPLETE/);
    const artifact = join(root, "fixture.fcpxml"); await writeFile(artifact, "fixture");
    const start = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "start-publisher-fixture", root, input, artifact], { encoding: "utf8", timeout: 10000 });
    assert.equal(start.status, 0, start.stderr);
    let evidence;
    for (let i = 0; i < 100; i++) {
      evidence = await readQaEvidence(root, manifest.qaRunId);
      if (evidence.result !== "pending-or-interrupted") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(evidence?.result, "candidate-mismatch");
    assert.equal(await readQaPublisherFixtureEvidence(root, manifest.qaRunId), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher fixture evidence binds the artifact bytes and expected edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-fixture-evidence-"));
  const artifacts = await mkdtemp(join(tmpdir(), "framekit-qa-fixture-artifacts-"));
  const xml = `<?xml version="1.0" encoding="UTF-8"?><fcpxml version="1.11"><resources>
  <format id="f" frameDuration="1/24s" width="1280" height="720"/>
  <asset id="a" name="clip-a.mp4" src="file:///fixture/clip-a.mp4" duration="24s" hasVideo="1" format="f"/>
  <asset id="b" name="clip-b.mp4" src="file:///fixture/clip-b.mp4" duration="15s" hasVideo="1" format="f"/>
  <asset id="c" name="clip-c.mp4" src="file:///fixture/clip-c.mp4" duration="14s" hasVideo="1" format="f"/>
  <asset id="m" name="generated-music.wav" src="file:///fixture/generated-music.wav" duration="30s" hasAudio="1"/>
  <effect id="t" name="Basic Title" uid="basic"/></resources><library><event><project uid="p" name="Fixture"><sequence format="f" duration="30s"><spine>
  <asset-clip ref="b" offset="0s" start="5s" duration="8s"><title ref="t" lane="1" offset="5s" duration="6s"><text>FrameKit MVP Test</text></title><asset-clip ref="m" lane="1" audioRole="music" offset="5s" start="0s" duration="30s"><adjust-volume amount="-12dB"/></asset-clip></asset-clip>
  <asset-clip ref="a" offset="8s" start="10s" duration="12s"/><asset-clip ref="c" offset="20s" start="2s" duration="10s"/>
  </spine></sequence></project></event></library></fcpxml>`;
  try {
    const path = join(artifacts, "fixture.fcpxml");
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    await writeFile(path, xml);
    const bound = { ...manifest, artifactDigest: digest(xml) };
    await createOrInspectRun(root, bound);
    const evidence = await verifyQaPublisherFixture(root, bound.qaRunId, path);
    assert.equal(evidence.result, "matched");
    assert.equal(evidence.artifactDigest, bound.artifactDigest);
    assert.equal(evidence.dispatchAllowed, false);
    assert.equal(evidence.nativeQuiescence, "unproven");
    assert.equal(JSON.stringify(evidence).includes(artifacts), false);
    assert.deepEqual(await readQaPublisherFixtureEvidence(root, bound.qaRunId), evidence);
    const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "publisher-fixture-evidence", root, bound.qaRunId], { encoding: "utf8", timeout: 10000 });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), evidence);
    const verifyCli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "verify-publisher-fixture", root, bound.qaRunId, path], { encoding: "utf8", timeout: 10000 });
    assert.equal(verifyCli.status, 0, verifyCli.stderr);
    assert.deepEqual(JSON.parse(verifyCli.stdout), evidence);
    await writeFile(path, xml.replace('start="5s" duration="8s"', 'start="4s" duration="8s"'));
    await assert.rejects(verifyQaPublisherFixture(root, bound.qaRunId, path), /QA_ARTIFACT_DIGEST_MISMATCH/);
    const altered = await readFile(path, "utf8");
    const changed = { ...manifest, qaRunId: "qa-fixture-changed", artifactDigest: digest(altered), authorizationDigest: "9".repeat(64) };
    await createOrInspectRun(root, changed);
    await assert.rejects(verifyQaPublisherFixture(root, changed.qaRunId, path), /QA_PUBLISH_FIXTURE_MISMATCH/);
    assert.equal(await readQaPublisherFixtureEvidence(root, changed.qaRunId), null);
    const linked = join(artifacts, "linked.fcpxml"); await symlink(path, linked);
    await assert.rejects(verifyQaPublisherFixture(root, changed.qaRunId, linked), /QA_ARTIFACT_UNSAFE/);
    await writeFile(join(root, bound.qaRunId, "publisher-fixture-evidence.json"), "{");
    await assert.rejects(readQaPublisherFixtureEvidence(root, bound.qaRunId), /QA_EVIDENCE_CORRUPT/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(artifacts, { recursive: true, force: true }); }
});

