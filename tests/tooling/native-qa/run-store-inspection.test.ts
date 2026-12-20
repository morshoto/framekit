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

test("simulated receiver acceptance survives a publisher process crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-acceptance-crash-"));
  const fixture = await createQaPublisherFixture(root);
  const script = `import { createOrInspectRun } from "./scripts/native-qa/run-store.ts";
    import { runSupervisedQaPublisher } from "./tests/support/native-qa-publisher-harness.ts";
    let text = ""; process.stdin.setEncoding("utf8"); for await (const chunk of process.stdin) text += chunk;
    const { manifest, artifact, entries } = JSON.parse(text); const root = process.argv[1]; await createOrInspectRun(root, manifest);
    const call = async name => {
      if (name === "artifact.publish.preview") return {jobId:"publish-job-fixture", state:"awaiting-confirmation", artifactDigest:manifest.artifactDigest, targetLibraryPath:"/fixture/library", sourceProof: { sourceMediaDigests: entries.map(({source,sha256}) => ({source,sha256})) }};
      process.send({accepted:true}); await new Promise(() => {});
    };
    await runSupervisedQaPublisher(root, manifest, {artifactPath:artifact, headlessExecutionId:"fixture-execution", targetLibraryPath:"/fixture/library", artifactDigest:manifest.artifactDigest}, call, async () => {}, { libraryPath:"/fixture/library", projectId:"fixture-project", sequenceId:"fixture-sequence", revisionId:"fixture-revision" });`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, root], { stdio: ["pipe", "ignore", "pipe", "ipc"] });
  try {
    assert.ok(child.stdin);
    child.stdin.end(JSON.stringify({ manifest: fixture.bound, artifact: fixture.artifact, entries: fixture.entries }));
    const message = await Promise.race([
      once(child, "message").then(([value]) => value),
      once(child, "exit").then(() => { throw new Error("simulated receiver process exited before acceptance"); }),
      new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("simulated receiver acceptance timed out")), 10000); timer.unref(); }),
    ]);
    assert.deepEqual(message, { accepted: true });
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    const observed = await inspectRun(root, fixture.bound.qaRunId);
    assert.equal(observed.dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.equal(observed.publishJobId, "publish-job-fixture");
    assert.equal(observed.verdict, "BLOCKED");
    const stagesAfterCrash = await readQaPublisherStages(root, fixture.bound.qaRunId);
    assert.deepEqual(stagesAfterCrash.stages.map((item) => item.stage), ["prepared"]);
    assert.equal(stagesAfterCrash.dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.equal((await createOrInspectRun(root, fixture.bound)).created, false);
    await assert.rejects(claimDispatchIntent(root, fixture.bound, "publish-job-fixture"), /QA_DISPATCH_ALREADY_CLAIMED/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("client loss before dispatch preserves a resumable headless run", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-before-dispatch-"));
  const unapproved = { ...manifest, authorizationDigest: null };
  const script = `import { createOrInspectRun } from "./scripts/native-qa/run-store.ts";
    let text = ""; process.stdin.setEncoding("utf8"); for await (const chunk of process.stdin) text += chunk;
    await createOrInspectRun(process.argv[1], JSON.parse(text)); process.send({recorded:true}); await new Promise(() => {});`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, root], { stdio: ["pipe", "ignore", "pipe", "ipc"] });
  try {
    assert.ok(child.stdin);
    child.stdin.end(JSON.stringify(unapproved));
    const message = await Promise.race([
      once(child, "message").then(([value]) => value),
      once(child, "exit").then(() => { throw new Error("client exited before recording the run"); }),
      new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("client recording timed out")), 10000); timer.unref(); }),
    ]);
    assert.deepEqual(message, { recorded: true });
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    assert.equal((await inspectRun(root, unapproved.qaRunId)).dispatch, "NOT_DISPATCHED");
    assert.equal((await createOrInspectRun(root, unapproved)).created, false);
    assert.equal((await resumeHeadlessQaRun(root, unapproved.qaRunId)).scheduled, true);
    let evidence;
    for (let i = 0; i < 100; i++) {
      evidence = await readQaEvidence(root, unapproved.qaRunId);
      if (evidence.result !== "pending-or-interrupted") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(evidence?.result, "candidate-mismatch");
    assert.equal(evidence?.dispatch, "NOT_DISPATCHED");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});


test("artifact verification records a sanitized digest snapshot without authorization", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-artifact-"));
  try {
    const path = join(root, "fixture.fcpxml");
    const contents = "<fcpxml>fixture</fcpxml>\n";
    await writeFile(path, contents);
    const unapproved = { ...manifest, authorizationDigest: null, artifactDigest: createHash("sha256").update(contents).digest("hex") };
    await createOrInspectRun(root, unapproved);
    const evidence = await verifyQaArtifact(root, unapproved.qaRunId, path);
    assert.equal(evidence.result, "digest-matched");
    assert.equal(evidence.tier, "artifact");
    assert.equal(evidence.scope, "snapshot-only");
    assert.equal(evidence.artifactDigest, unapproved.artifactDigest);
    assert.equal(evidence.dispatchAllowed, false);
    assert.equal(JSON.stringify(evidence).includes(path), false);
    assert.deepEqual(await readQaArtifactEvidence(root, unapproved.qaRunId), evidence);
    assert.deepEqual(await verifyQaArtifact(root, unapproved.qaRunId, path), evidence);
    await writeFile(path, "changed artifact");
    await assert.rejects(verifyQaArtifact(root, unapproved.qaRunId, path), /QA_ARTIFACT_DIGEST_MISMATCH/);
    assert.deepEqual(await readQaArtifactEvidence(root, unapproved.qaRunId), evidence);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("artifact mismatch and symlinks never create matching evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-artifact-invalid-"));
  try {
    const path = join(root, "fixture.fcpxml");
    const link = join(root, "fixture-link.fcpxml");
    await writeFile(path, "unapproved");
    await symlink(path, link);
    const unapproved = { ...manifest, authorizationDigest: null };
    await createOrInspectRun(root, unapproved);
    await assert.rejects(verifyQaArtifact(root, unapproved.qaRunId, path), /QA_ARTIFACT_DIGEST_MISMATCH/);
    await assert.rejects(verifyQaArtifact(root, unapproved.qaRunId, link), /QA_ARTIFACT_UNSAFE/);
    assert.equal(await readQaArtifactEvidence(root, unapproved.qaRunId), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("CLI verifies and retrieves artifact evidence without exposing its path", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-artifact-cli-"));
  try {
    const path = join(root, "fixture.fcpxml");
    const contents = "<fcpxml/>\n";
    await writeFile(path, contents);
    const unapproved = { ...manifest, authorizationDigest: null, artifactDigest: createHash("sha256").update(contents).digest("hex") };
    await createOrInspectRun(root, unapproved);
    const cli = ["--import", "tsx", "scripts/native-qa/cli.ts"];
    const verified = spawnSync(process.execPath, [...cli, "verify-artifact", root, unapproved.qaRunId, path], { encoding: "utf8", timeout: 10000 });
    assert.equal(verified.status, 0, verified.stderr);
    const record = JSON.parse(verified.stdout);
    assert.equal(record.result, "digest-matched");
    assert.equal(record.scope, "snapshot-only");
    assert.equal(record.dispatchAllowed, false);
    assert.equal(verified.stdout.includes(path), false);
    const read = spawnSync(process.execPath, [...cli, "artifact-evidence", root, unapproved.qaRunId], { encoding: "utf8", timeout: 10000 });
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(JSON.parse(read.stdout), record);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("corrupt artifact evidence cannot be reused or silently overwritten", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-artifact-corrupt-"));
  try {
    const path = join(root, "fixture.fcpxml");
    const contents = "<fcpxml/>\n";
    await writeFile(path, contents);
    const unapproved = { ...manifest, authorizationDigest: null, artifactDigest: createHash("sha256").update(contents).digest("hex") };
    await createOrInspectRun(root, unapproved);
    await verifyQaArtifact(root, unapproved.qaRunId, path);
    const evidencePath = join(root, unapproved.qaRunId, "artifact-evidence.json");
    await writeFile(evidencePath, "{");
    await assert.rejects(readQaArtifactEvidence(root, unapproved.qaRunId), /QA_EVIDENCE_CORRUPT/);
    await assert.rejects(verifyQaArtifact(root, unapproved.qaRunId, path), /QA_EVIDENCE_CORRUPT/);
    assert.equal(await readFile(evidencePath, "utf8"), "{");
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("artifact verification rejects a named pipe without waiting for a writer", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-artifact-fifo-"));
  try {
    const path = join(root, "artifact-pipe");
    execFileSync("mkfifo", [path]);
    const unapproved = { ...manifest, authorizationDigest: null };
    await createOrInspectRun(root, unapproved);
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "verify-artifact", root, unapproved.qaRunId, path], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.error, undefined, "verification timed out opening a named pipe");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /QA_ARTIFACT_UNSAFE/);
    assert.equal(await readQaArtifactEvidence(root, unapproved.qaRunId), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("detached headless input keeps artifact paths out of output and records", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-worker-artifact-"));
  const manifestPath = join(root, "manifest.json");
  const artifactPath = join(root, "fixture.fcpxml");
  const cli = ["--import", "tsx", "scripts/native-qa/cli.ts"];
  try {
    await writeFile(artifactPath, "<fcpxml/>\n");
    await writeFile(manifestPath, JSON.stringify({ ...manifest, authorizationDigest: null }));
    const started = spawnSync(process.execPath, [...cli, "start", root, manifestPath, artifactPath], { encoding: "utf8", timeout: 10000 });
    assert.equal(started.status, 0, started.stderr);
    assert.equal(started.stdout.includes(artifactPath), false);
    let evidence;
    for (let i = 0; i < 100; i++) {
      evidence = await readQaEvidence(root, manifest.qaRunId);
      if (evidence.result !== "pending-or-interrupted") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(evidence?.result, "candidate-mismatch");
    assert.equal(await readQaArtifactEvidence(root, manifest.qaRunId), null);
    const files = await readdir(join(root, manifest.qaRunId));
    for (const name of files) assert.equal((await readFile(join(root, manifest.qaRunId, name), "utf8")).includes(artifactPath), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("invalid worker artifact input is rejected before creating a run", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-invalid-worker-input-"));
  try {
    const unapproved = { ...manifest, authorizationDigest: null };
    await assert.rejects(startQaRun(root, unapproved, "relative.fcpxml"), /QA_ARTIFACT_UNSAFE/);
    await assert.rejects(lstat(join(root, unapproved.qaRunId)), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("oversized encoded worker input is rejected before recording a run", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-worker-input-limit-"));
  try {
    const unapproved = { ...manifest, authorizationDigest: null };
    const path = "/" + "\u0001".repeat(3000);
    await assert.rejects(startQaRun(root, unapproved, path), /QA_ARTIFACT_UNSAFE/);
    await assert.rejects(lstat(join(root, unapproved.qaRunId)), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("publisher inspection reads only status and sanitizes private fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-publish-inspect-"));
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-1");
    const calls: Array<{ name: string; args: unknown }> = [];
    const observed = await inspectQaPublisher(root, manifest.qaRunId, async (name, args) => {
      calls.push({ name, args });
      return { jobId: "publish-job-1", state: "verification-pending", artifactDigest: manifest.artifactDigest, nextAction: "confirm-verification", sourcePath: "sensitive-value", result: { verified: true } };
    });
    assert.deepEqual(calls, [{ name: "artifact.publish.status", args: { jobId: "publish-job-1" } }]);
    assert.equal(observed.dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.equal(observed.verdict, "BLOCKED");
    assert.ok("observedState" in observed);
    assert.equal(observed.observedState, "verification-pending");
    assert.equal(observed.nextAction, "inspect-recovery");
    assert.equal(observed.nativeQuiescence, "unproven");
    assert.equal(observed.dispatchAllowed, false);
    assert.equal(JSON.stringify(observed).includes("sensitive-value"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher status never makes verified or failed observations replayable", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-publish-status-"));
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-1");
    for (const state of ["awaiting-confirmation", "awaiting-final-cut", "verified", "failed"]) {
      const result = await inspectQaPublisher(root, manifest.qaRunId, async () => ({ jobId: "publish-job-1", state, artifactDigest: manifest.artifactDigest }));
      assert.equal(result.dispatch, "UNKNOWN_AFTER_DISPATCH");
      assert.equal(result.verdict, "BLOCKED");
      assert.equal(result.nextAction, "inspect-recovery");
      assert.equal(result.nativeQuiescence, "unproven");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher inspection rejects mismatched identity and handles unavailable status", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-publish-unavailable-"));
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-1");
    await assert.rejects(inspectQaPublisher(root, manifest.qaRunId, async () => ({ jobId: "other-job", state: "verified", artifactDigest: manifest.artifactDigest })), /QA_PUBLISH_STATUS_IDENTITY_MISMATCH/);
    const unavailable = await inspectQaPublisher(root, manifest.qaRunId, async () => { throw new Error("sensitive-value"); });
    assert.equal(unavailable.nextAction, "status-unavailable");
    assert.equal(unavailable.verdict, "BLOCKED");
    assert.equal(JSON.stringify(unavailable).includes("sensitive-value"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher inspection never queries without a recorded job ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-publish-no-job-"));
  try {
    await createOrInspectRun(root, manifest);
    let calls = 0;
    const call = async () => { calls++; return {}; };
    assert.equal((await inspectQaPublisher(root, manifest.qaRunId, call)).nextAction, "inspect-run");
    await markDispatchUncertain(root, manifest);
    assert.equal((await inspectQaPublisher(root, manifest.qaRunId, call)).nextAction, "job-id-unavailable");
    assert.equal(calls, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher status inspection rejects run identity changes during the call", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-status-race-"));
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-1");
    let release!: (value: unknown) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = inspectQaPublisher(root, manifest.qaRunId, async () => {
      entered();
      return await new Promise(resolve => { release = resolve; });
    });
    await started;
    await writeFile(join(root, manifest.qaRunId, "run.json"), JSON.stringify({ schemaVersion: 1, manifest: { ...manifest, sourceDigest: "a".repeat(64) }, dispatch: "NOT_DISPATCHED", verdict: "BLOCKED" }));
    release({ jobId: "publish-job-1", state: "verified", artifactDigest: manifest.artifactDigest });
    await assert.rejects(pending, /QA_PUBLISH_STATUS_IDENTITY_MISMATCH/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher status inspection has a bounded wait", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-status-timeout-"));
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-1");
    let signal: AbortSignal | undefined;
    let guard: ReturnType<typeof setTimeout> | undefined;
    let result;
    try {
      result = await Promise.race([
        inspectQaPublisher(root, manifest.qaRunId, async (_name, _args, options) => { signal = options.signal; return await new Promise(() => {}); }, { timeoutMs: 20 }),
        new Promise<never>((_, reject) => { guard = setTimeout(() => reject(new Error("status inspection did not time out")), 5000); }),
      ]);
    } finally { if (guard) clearTimeout(guard); }
    assert.equal(signal?.aborted, true);
    assert.equal(result.nextAction, "status-unavailable");
    assert.equal(result.verdict, "BLOCKED");
    assert.equal(result.dispatchAllowed, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("publisher inspection uses the production MCP status tool without executing", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-status-mcp-"));
  const calls: string[] = [];
  const publisher = {
    loadPublishJob: async (jobId: string) => { calls.push(`status:${jobId}`); return { jobId, state: "verification-pending", artifactDigest: manifest.artifactDigest, sourcePath: "sensitive-value" }; },
    executePublishJob: async () => { calls.push("execute"); throw new Error("unexpected execution"); },
    isAvailable: () => false,
  };
  const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId: "fixture-project", projectName: "Fixture", timelineId: "fixture-sequence", timelineName: "Main", clips: [], media: [] }));
  const server = createMcpServer(runtime, { projectPublisher: publisher as never, sessionDirectory: join(root, "sessions") });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "qa-status-fixture", version: "1" });
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-1");
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const observed = await inspectQaPublisher(root, manifest.qaRunId, async (name, args, options) => {
      const response = await client.callTool({ name, arguments: args }, undefined, { signal: options.signal });
      assert.equal(response.isError ?? false, false);
      assert.ok(Array.isArray(response.content));
      const first = response.content[0] as { type?: string; text?: unknown } | undefined;
      assert.ok(first && first.type === "text" && typeof first.text === "string");
      return JSON.parse(first.text);
    });
    assert.ok("observedState" in observed);
    assert.equal(observed.observedState, "verification-pending");
    assert.equal(observed.verdict, "BLOCKED");
    assert.equal(observed.nativeQuiescence, "unproven");
    assert.equal(observed.dispatchAllowed, false);
    assert.equal(JSON.stringify(observed).includes("sensitive-value"), false);
    assert.deepEqual(calls, ["status:publish-job-1"]);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});


test("status-only reader prioritizes a pending modern record over verified legacy data", async () => {
  const store = await mkdtemp(join(tmpdir(), "framekit-qa-status-priority-"));
  try {
    const jobId = "publish-job-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const artifactDigest = "a".repeat(64);
    const target = { kind: "editor.project", projectId: "p", sequenceId: "s" };
    const legacy = { jobId, artifactDigest, state: "verified", createdTarget: target, result: { verified: true, createdTarget: target } };
    const current = { version: 1, job: { jobId, artifactDigest, state: "verification-pending", handoff: {} }, runtime: {} };
    const modernPath = join(store, `${jobId}.json`);
    await writeFile(modernPath, JSON.stringify(current));
    await writeFile(join(store, `${createHash("sha256").update(jobId).digest("hex")}.json`), JSON.stringify(legacy));
    assert.deepEqual(await readPersistedFinalCutPublishJobStatus(store, jobId), { jobId, artifactDigest, state: "verification-pending" });
    await writeFile(modernPath, JSON.stringify({ ...current, job: { ...current.job, artifactDigest: [artifactDigest] } }));
    await assert.rejects(readPersistedFinalCutPublishJobStatus(store, jobId), /PUBLISH_JOB_STORE_INVALID/);
    await writeFile(modernPath, "{corrupt");
    await assert.rejects(readPersistedFinalCutPublishJobStatus(store, jobId));
    await rm(modernPath);
    assert.deepEqual(await readPersistedFinalCutPublishJobStatus(store, jobId), { jobId, artifactDigest, state: "verified" });
  } finally { await rm(store, { recursive: true, force: true }); }
});

test("publisher inspection reads a persisted fixture without changing its store", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-store-status-"));
  const store = await mkdtemp(join(tmpdir(), "framekit-qa-publisher-store-"));
  try {
    const sourcePath = join(store, "fixture.fcpxml");
    const source = '<fcpxml version="1.11"><library><event><project uid="fixture-project" name="Fixture"><sequence uid="fixture-sequence" name="Main" /></project></event></library></fcpxml>';
    await writeFile(sourcePath, source);
    const publisher = new FinalCutProjectPublisher({ enabled: false, sourcePath, publishJobsDirectory: store });
    const job = await publisher.preparePublish({ sourceTransactionId: "fixture-transaction", artifactPath: sourcePath, artifactDigest: createHash("sha256").update(source).digest("hex") });
    const bound = { ...manifest, artifactDigest: job.artifactDigest };
    await createOrInspectRun(root, bound);
    await claimDispatchIntent(root, bound, job.jobId);
    const jobPath = join(store, `${job.jobId}.json`);
    const before = await readFile(jobPath, "utf8");
    const beforeMode = (await lstat(store)).mode;
    const observed = await inspectQaPublisherFromStore(root, bound.qaRunId, store);
    assert.ok("observedState" in observed);
    assert.equal(observed.observedState, "awaiting-confirmation");
    assert.equal(observed.verdict, "BLOCKED");
    assert.equal(observed.nativeQuiescence, "unproven");
    assert.equal(observed.dispatchAllowed, false);
    assert.equal(JSON.stringify(observed).includes(sourcePath), false);
    const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "inspect-publisher-store", root, bound.qaRunId, store], { encoding: "utf8", timeout: 10000 });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), observed);
    assert.equal(cli.stdout.includes(store), false);
    assert.equal(await readFile(jobPath, "utf8"), before);
    assert.equal((await lstat(store)).mode, beforeMode);
  } finally { await rm(root, { recursive: true, force: true }); await rm(store, { recursive: true, force: true }); }
});

test("detached publisher observation survives its client and never redispatches", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-observation-"));
  const store = await mkdtemp(join(tmpdir(), "framekit-qa-private-status-"));
  try {
    const sourcePath = join(store, "fixture.fcpxml");
    const source = '<fcpxml version="1.11"><library><event><project uid="fixture-project" name="Fixture"><sequence uid="fixture-sequence" name="Main" /></project></event></library></fcpxml>';
    await writeFile(sourcePath, source);
    const publisher = new FinalCutProjectPublisher({ enabled: false, sourcePath, publishJobsDirectory: store });
    const job = await publisher.preparePublish({ sourceTransactionId: "fixture-transaction", artifactPath: sourcePath, artifactDigest: createHash("sha256").update(source).digest("hex") });
    const bound = { ...manifest, artifactDigest: job.artifactDigest };
    await createOrInspectRun(root, bound); await claimDispatchIntent(root, bound, job.jobId);
    const jobPath = join(store, `${job.jobId}.json`);
    // Hold the real detached worker at startup until this test has observed CLI exit.
    // Large files cannot establish ordering when the parent is descheduled.
    const release = join(root, "client-exited");
    const barrier = join(root, "observation-barrier.mjs");
    const preload = join(root, "delay-observation.mjs");
    await writeFile(barrier, `
      import { existsSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      const deadline = Date.now() + 10000;
      while (!existsSync(${JSON.stringify(release)})) {
        if (Date.now() > deadline) throw new Error("missing client exit");
        await setTimeout(10);
      }
    `);
    await writeFile(preload, `
      import child from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = child.spawn;
      child.spawn = (command, args, options) => {
        if (args?.some(arg => arg.endsWith("/publisher-observation-worker.ts"))) {
          args = ["--import", ${JSON.stringify(pathToFileURL(barrier).href)}, ...args];
        }
        return spawn(command, args, options);
      };
      syncBuiltinESMExports();
    `);
    const before = await readFile(jobPath, "utf8");
    const specPath = join(root, "observation-input.json");
    await writeFile(specPath, JSON.stringify({ observationId: "status-1", directory: store }));
    const client = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "--import", "tsx", "scripts/native-qa/cli.ts", "start-publisher-observation", root, bound.qaRunId, specPath], { encoding: "utf8", timeout: 10000 });
    const clientExitedAt = Date.now();
    assert.equal(client.status, 0, client.stderr);
    assert.equal(JSON.parse(client.stdout).scheduled, true);
    let observed = await readQaPublisherObservation(root, bound.qaRunId, "status-1");
    assert.equal(String(observed.status), "pending-or-interrupted");
    await writeFile(release, "exited");
    const deadline = Date.now() + 10000;
    while (observed.status !== "recorded" && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 20)); observed = await readQaPublisherObservation(root, bound.qaRunId, "status-1"); }
    assert.equal(observed.status, "recorded", "detached observation did not finish");
    if (observed.status !== "recorded") return;
    assert.ok(Date.parse(observed.observedAt) >= clientExitedAt, "observation must finish after the initiating client exits");
    assert.equal(observed.observedState, "awaiting-confirmation");
    assert.equal(observed.dispatch, "UNKNOWN_AFTER_DISPATCH");
    assert.equal(observed.verdict, "BLOCKED");
    assert.equal(observed.dispatchAllowed, false);
    assert.equal(JSON.stringify(observed).includes(store), false);
    const recovered = await readQaEvidenceBundle(root, bound.qaRunId);
    assert.deepEqual(recovered.publisherObservations, [observed]);
    const recoveredCli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "evidence-bundle", root, bound.qaRunId], { encoding: "utf8", timeout: 10000 });
    assert.equal(recoveredCli.status, 0, recoveredCli.stderr);
    assert.deepEqual(JSON.parse(recoveredCli.stdout).publisherObservations, [observed]);
    assert.equal(JSON.stringify(recovered).includes(store), false);
    assert.equal((await startQaPublisherObservation(root, bound.qaRunId, "status-1", store)).scheduled, false);
    await assert.rejects(startQaPublisherObservation(root, bound.qaRunId, "status-1", root), /IDENTITY_MISMATCH/);
    assert.equal(await readFile(jobPath, "utf8"), before);
    assert.equal((await inspectRun(root, bound.qaRunId)).dispatch, "UNKNOWN_AFTER_DISPATCH");
    const mismatched = JSON.parse(before); mismatched.job.artifactDigest = "f".repeat(64);
    await writeFile(jobPath, JSON.stringify(mismatched));
    const changedStore = await readFile(jobPath, "utf8");
    assert.equal((await startQaPublisherObservation(root, bound.qaRunId, "status-3", store)).scheduled, true);
    let mismatch = await readQaPublisherObservation(root, bound.qaRunId, "status-3");
    const mismatchDeadline = Date.now() + 10000;
    while (mismatch.status !== "recorded" && Date.now() < mismatchDeadline) { await new Promise((resolve) => setTimeout(resolve, 20)); mismatch = await readQaPublisherObservation(root, bound.qaRunId, "status-3"); }
    assert.equal(mismatch.status, "recorded");
    if (mismatch.status !== "recorded") return;
    assert.equal(mismatch.nextAction, "identity-mismatch");
    assert.equal(await readFile(jobPath, "utf8"), changedStore);
    await writeFile(join(root, bound.qaRunId, "publisher-observation-status-1.result.json"), "corrupt");
    await assert.rejects(readQaPublisherObservation(root, bound.qaRunId, "status-1"), /QA_OBSERVATION_CORRUPT/);
    await assert.rejects(readQaEvidenceBundle(root, bound.qaRunId), /QA_OBSERVATION_CORRUPT/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(store, { recursive: true, force: true }); }
});

test("evidence bundle rejects an orphaned publisher observation result", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-orphan-observation-"));
  try {
    await createOrInspectRun(root, manifest);
    await writeFile(join(root, manifest.qaRunId, "publisher-observation-status-0.result.json"), "{}");
    await assert.rejects(readQaEvidenceBundle(root, manifest.qaRunId), /QA_OBSERVATION_CORRUPT/);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "NOT_DISPATCHED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent observation requests schedule once and preserve a missing store", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-observation-race-"));
  const missing = join(root, "missing-status-store");
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-00000000-0000-0000-0000-000000000001");
    await assert.rejects(startQaPublisherObservation(root, manifest.qaRunId, "status-32", missing), /QA_OBSERVATION_ID_INVALID/);
    const results = await Promise.all(Array.from({ length: 5 }, () => startQaPublisherObservation(root, manifest.qaRunId, "status-2", missing)));
    assert.equal(results.filter((item) => item.scheduled).length, 1);
    let observed = await readQaPublisherObservation(root, manifest.qaRunId, "status-2");
    const deadline = Date.now() + 10000;
    while (observed.status !== "recorded" && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 20)); observed = await readQaPublisherObservation(root, manifest.qaRunId, "status-2"); }
    assert.equal(observed.status, "recorded");
    if (observed.status !== "recorded") return;
    assert.equal(observed.nextAction, "status-unavailable");
    assert.equal(observed.verdict, "BLOCKED");
    await assert.rejects(lstat(missing), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "UNKNOWN_AFTER_DISPATCH");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publisher inspection never creates a missing store or follows a linked store", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-store-missing-"));
  const parent = await mkdtemp(join(tmpdir(), "framekit-qa-store-parent-"));
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-00000000-0000-0000-0000-000000000001");
    const missing = join(parent, "missing");
    const observed = await inspectQaPublisherFromStore(root, manifest.qaRunId, missing);
    assert.equal(observed.nextAction, "status-unavailable");
    await assert.rejects(lstat(missing), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    const link = join(parent, "linked");
    await symlink(root, link, "dir");
    assert.equal((await inspectQaPublisherFromStore(root, manifest.qaRunId, link)).nextAction, "status-unavailable");
  } finally { await rm(root, { recursive: true, force: true }); await rm(parent, { recursive: true, force: true }); }
});


test("publisher inspection rejects corrupt or linked persisted job files", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-store-invalid-"));
  const store = await mkdtemp(join(tmpdir(), "framekit-qa-publisher-invalid-"));
  try {
    const jobId = "publish-job-00000000-0000-0000-0000-000000000001";
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, jobId);
    const jobPath = join(store, `${jobId}.json`);
    await writeFile(jobPath, "{");
    assert.equal((await inspectQaPublisherFromStore(root, manifest.qaRunId, store)).nextAction, "status-unavailable");
    await rm(jobPath);
    const target = join(store, "unrelated");
    await writeFile(target, "fixture");
    await symlink(target, jobPath);
    assert.equal((await inspectQaPublisherFromStore(root, manifest.qaRunId, store)).nextAction, "status-unavailable");
    assert.equal(await readFile(target, "utf8"), "fixture");
  } finally { await rm(root, { recursive: true, force: true }); await rm(store, { recursive: true, force: true }); }
});


test("publisher inspection rejects a status for a different artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-qa-status-artifact-"));
  try {
    await createOrInspectRun(root, manifest);
    await claimDispatchIntent(root, manifest, "publish-job-1");
    await assert.rejects(inspectQaPublisher(root, manifest.qaRunId, async () => ({ jobId: "publish-job-1", state: "verified", artifactDigest: "a".repeat(64) })), /QA_PUBLISH_STATUS_IDENTITY_MISMATCH/);
    assert.equal((await inspectRun(root, manifest.qaRunId)).dispatch, "UNKNOWN_AFTER_DISPATCH");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("plugin observation ignores inherited Git repository overrides", async () => {
  const foreign = await mkdtemp(join(tmpdir(), "framekit-qa-foreign-git-"));
  try {
    execFileSync("git", ["init", "-q", foreign], { env: cleanGitEnvironment });
    await writeFile(join(foreign, "keep.txt"), "unchanged");
    execFileSync("git", ["-C", foreign, "add", "keep.txt"], { env: cleanGitEnvironment });
    execFileSync("git", ["-C", foreign, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "baseline"], { env: cleanGitEnvironment });
    const git = (args: string[]) => execFileSync("git", ["-C", foreign, ...args], { encoding: "utf8", env: cleanGitEnvironment }).trim();
    const before = git(["rev-parse", "HEAD"]);
    const child = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-name-pattern", "^plugin observation binds a clean candidate", "tests/tooling/native-qa/run-store.test.ts"], {
      encoding: "utf8", timeout: 20000, env: { ...process.env, GIT_DIR: join(foreign, ".git"), GIT_INDEX_FILE: join(foreign, ".git", "index") },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    assert.equal(git(["rev-parse", "HEAD"]), before);
    assert.equal(git(["status", "--porcelain"]), "");
    assert.equal(git(["config", "--bool", "core.bare"]), "false");
  } finally { await rm(foreign, { recursive: true, force: true }); }
});

test("plugin observation binds a clean candidate and installed directory without authorizing dispatch", async () => {
  const { mkdir, cp } = await import("node:fs/promises");
  const { digestCodexPluginDirectory } = await import("../../../scripts/codex-plugin-identity.mjs");
  const { verifyQaPluginIdentity, readQaPluginEvidence } = await import("../../../scripts/native-qa/plugin-evidence.js");
  const parent = await mkdtemp(join(tmpdir(), "framekit-qa-plugin-"));
  const root = join(parent, "runs"); const checkout = join(parent, "checkout");
  const source = join(checkout, "plugins", "framekit"); const codexHome = join(parent, "codex"); const installed = join(codexHome, "plugins", "framekit");
  try {
    await mkdir(root, { mode: 0o700 }); await mkdir(join(source, ".codex-plugin"), { recursive: true });
    await writeFile(join(source, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "framekit", version: "1.2.3" }));
    await writeFile(join(source, "plugin.txt"), "candidate plugin");
    execFileSync("git", ["init", "-q", checkout], { env: cleanGitEnvironment });
    execFileSync("git", ["-C", checkout, "add", "."], { env: cleanGitEnvironment });
    execFileSync("git", ["-C", checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"], { env: cleanGitEnvironment });
    const git = (arg: string) => execFileSync("git", ["-C", checkout, "rev-parse", arg], { encoding: "utf8", env: cleanGitEnvironment }).trim();
    await mkdir(join(codexHome, "plugins"), { recursive: true }); await cp(source, installed, { recursive: true });
    const target = { ...manifest, candidateCommit: git("HEAD"), candidateTree: git("HEAD^{tree}"), pluginDigest: await digestCodexPluginDirectory(source) };
    await createOrInspectRun(root, target);
    const evidence = await verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: installed });
    assert.equal(evidence.result, "digest-matched");
    assert.equal(evidence.dispatchAllowed, false);
    assert.equal(evidence.scope, "directory-snapshot");
    assert.equal(JSON.stringify(evidence).includes(parent), false);
    assert.deepEqual(await readQaPluginEvidence(root, target.qaRunId), evidence);
    const monitor = join(parent, "monitor.sh"); const marker = join(parent, "monitor-ran");
    await writeFile(monitor, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`); await chmod(monitor, 0o755);
    execFileSync("git", ["-C", checkout, "config", "core.fsmonitor", monitor], { env: cleanGitEnvironment });
    await verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: installed });
    await assert.rejects(() => lstat(marker), /ENOENT/);
    execFileSync("git", ["-C", checkout, "config", "--unset", "core.fsmonitor"], { env: cleanGitEnvironment });
    await writeFile(join(checkout, ".git", "info", "exclude"), "plugins/framekit/ignored.txt\n");
    await writeFile(join(source, "ignored.txt"), "not in candidate");
    await writeFile(join(installed, "ignored.txt"), "not in candidate");
    const ignoredTarget = { ...target, qaRunId: "ignored-plugin", authorizationDigest: null, pluginDigest: await digestCodexPluginDirectory(source) };
    await createOrInspectRun(root, ignoredTarget);
    await assert.rejects(() => verifyQaPluginIdentity(root, ignoredTarget.qaRunId, { checkout, codexHome, installedPath: installed }), /QA_CANDIDATE_MISMATCH/);
    await rm(join(source, "ignored.txt")); await rm(join(installed, "ignored.txt"));
    execFileSync("git", ["-C", checkout, "update-index", "--assume-unchanged", "plugins/framekit/plugin.txt"], { env: cleanGitEnvironment });
    await writeFile(join(source, "plugin.txt"), "untracked modification"); await writeFile(join(installed, "plugin.txt"), "untracked modification");
    const assumedTarget = { ...target, qaRunId: "assumed-plugin", authorizationDigest: null, pluginDigest: await digestCodexPluginDirectory(source) };
    await createOrInspectRun(root, assumedTarget);
    await assert.rejects(() => verifyQaPluginIdentity(root, assumedTarget.qaRunId, { checkout, codexHome, installedPath: installed }), /QA_CANDIDATE_MISMATCH/);
    await writeFile(join(source, "plugin.txt"), "candidate plugin"); await writeFile(join(installed, "plugin.txt"), "candidate plugin");
    execFileSync("git", ["-C", checkout, "update-index", "--no-assume-unchanged", "plugins/framekit/plugin.txt"], { env: cleanGitEnvironment });
    await chmod(join(installed, "plugin.txt"), 0o755);
    await assert.rejects(() => verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: installed }), /QA_CANDIDATE_MISMATCH/);
    await chmod(join(installed, "plugin.txt"), 0o644);
    const spec = join(parent, "plugin-input.json");
    await writeFile(spec, JSON.stringify({ checkout, codexHome, installedPath: installed }));
    const viaCli = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "verify-plugin", root, target.qaRunId, spec], { encoding: "utf8", timeout: 10000 });
    assert.equal(viaCli.status, 0, viaCli.stderr);
    assert.deepEqual(JSON.parse(viaCli.stdout), evidence);
    const missingSpec = spawnSync(process.execPath, ["--import", "tsx", "scripts/native-qa/cli.ts", "verify-plugin", root, target.qaRunId, join(parent, "missing-spec")], { encoding: "utf8", timeout: 10000 });
    assert.notEqual(missingSpec.status, 0);
    assert.equal(missingSpec.stderr.includes(parent), false);
    const bundle = await readQaEvidenceBundle(root, target.qaRunId);
    assert.deepEqual(bundle.plugin, evidence);
    assert.equal(bundle.dispatchAllowed, false);
    await writeFile(join(installed, "plugin.txt"), "changed");
    await assert.rejects(() => verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: installed }), /QA_PLUGIN_MISMATCH/);
    assert.equal((await inspectRun(root, target.qaRunId)).dispatch, "NOT_DISPATCHED");
    await writeFile(join(installed, "plugin.txt"), "candidate plugin");
    await assert.rejects(() => verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: source }), /QA_PLUGIN_UNSAFE/);
    await writeFile(join(checkout, "untracked"), "dirty");
    await assert.rejects(() => verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: installed }), /QA_CANDIDATE_MISMATCH/);
    await rm(join(checkout, "untracked"));
    await symlink(join(installed, "plugin.txt"), join(installed, "link"));
    await assert.rejects(() => verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: installed }), /QA_PLUGIN_UNSAFE/);
    await rm(join(installed, "link"));
    const { truncate } = await import("node:fs/promises");
    await writeFile(join(installed, "large"), ""); await truncate(join(installed, "large"), 128 * 1024 * 1024 + 1);
    await assert.rejects(() => verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: installed }), /QA_PLUGIN_UNSAFE/);
    await assert.rejects(() => verifyQaPluginIdentity(root, target.qaRunId, { checkout, codexHome, installedPath: join(codexHome, "missing") }), (error: Error) => !error.message.includes(parent));
    await writeFile(join(root, target.qaRunId, "plugin-evidence.json"), "corrupt");
    await assert.rejects(() => readQaPluginEvidence(root, target.qaRunId), /QA_EVIDENCE_CORRUPT/);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

