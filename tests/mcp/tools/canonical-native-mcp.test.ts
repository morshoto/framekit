import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { realpath, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  FcpxmlDocumentAdapter,
  FinalCutCanonicalNativeProvider,
  FinalCutNativeAutomationAdapter,
  FileCanonicalRecoveryGuard,
  FinalCutProjectPublisher,
  readPersistedPublishRecord,
  FINAL_CUT_PUBLISH_READBACK_CHECKS,
  NativeFinalCutMediaImportError,
  type NativeFinalCutEditor,
  FinalCutSessionAdapter,
} from "@framekit/final-cut";
import {
  AgentVideoRuntime,
  canonicalSnapshotDigest,
  createProjectSelectionResult,
  type ContextRevision,
  type EditorChange,
  type EditorIdentity,
  type EditorLiveState,
  type ProjectSnapshot,
} from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";
import { finalCutMcpEnvironment } from "../../support/final-cut/test-environment.js";
import { ScriptedNativeReceiver, simulatedUndoWorkflow, writeSimulatedEvidence } from "../../support/simulated-native-receiver.js";

const identity: EditorIdentity = {
  name: "Final Cut Pro",
  version: "10.7.1",
  backend: "workflow-extension-ipc",
};

function snapshot(clipName: string): ProjectSnapshot {
  return {
    projectId: "final-cut:project:canonical-mcp",
    projectName: "Canonical MCP",
    timeline: {
      id: "final-cut:sequence:canonical-mcp",
      name: "Main Edit",
      duration: 4,
      durationTime: { value: "96", timescale: "24" },
      frameDuration: { value: "1", timescale: "24" },
      clips: [{
        id: "final-cut:occurrence:clip-1",
        mediaId: "final-cut:media:media-1",
        name: clipName,
        start: 0,
        duration: 4,
        track: 0,
        startTime: { value: "0", timescale: "24" },
        durationTime: { value: "96", timescale: "24" },
      }],
      storyElements: [{
        id: "final-cut:occurrence:clip-1",
        kind: "asset-clip",
        start: 0,
        duration: 4,
        startTime: { value: "0", timescale: "24" },
        durationTime: { value: "96", timescale: "24" },
        lane: 0,
        mediaId: "final-cut:media:media-1",
      }],
      markers: [],
      captions: [],
    },
    media: [{ mediaId: "final-cut:media:media-1", source: "/tmp/canonical-clip.mov" }],
    revision: { id: "source-revision", sequence: 0, timestamp: new Date(0).toISOString() },
  };
}

function liveState(): EditorLiveState {
  return {
    project: { id: "final-cut:project:canonical-mcp", name: "Canonical MCP" },
    sequence: {
      id: "final-cut:sequence:canonical-mcp",
      name: "Main Edit",
      startTime: { value: "0", timescale: "24" },
      duration: { value: "96", timescale: "24" },
      frameDuration: { value: "1", timescale: "24" },
    },
    revision: { id: "live-revision", sequence: 1, timestamp: new Date(1).toISOString() },
  };
}

function createRuntime(
  calls: string[],
  readSnapshot?: () => Promise<ProjectSnapshot>,
  currentLiveState: () => EditorLiveState = liveState,
) {
  let clipName = "Original";
  const snapshotReader = readSnapshot ?? (async () => snapshot(clipName));
  const live = {
    getIdentity: async () => identity,
    readLiveState: async () => structuredClone(currentLiveState()),
    liveChangesSince: async (_revision: ContextRevision, _waitMs?: number): Promise<EditorChange[]> => [],
  };
  const provider = new FinalCutCanonicalNativeProvider({
    live,
    native: {
      renameSelectedClip: async (name) => {
        calls.push("edit");
        clipName = name;
        return { operationId: "native-operation-1", undoAvailable: true };
      },
      undo: async () => {
        calls.push("undo");
        clipName = "Original";
        return { undone: true, verification: { verified: true } };
      },
    },
    readSnapshot: snapshotReader,
    resolveTarget: Object.assign(async () => undefined, { sourceBindingAvailable: true }),
    backgroundCatalog: {
      backend: "final-cut-background-library",
      listProjects: async () => ({
        projects: [{
          id: "final-cut:project:canonical-mcp",
          name: "Canonical MCP",
          sequences: [{ id: "final-cut:sequence:canonical-mcp", name: "Main Edit" }],
        }],
        activeProjectId: "final-cut:project:canonical-mcp",
        activeSequenceId: "final-cut:sequence:canonical-mcp",
      }),
    },
  });
  return new AgentVideoRuntime(new FinalCutSessionAdapter({ live: provider }));
}

function textFrom(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content));
  const first = content[0] as { text?: unknown } | undefined;
  assert.ok(first);
  assert.equal(typeof first.text, "string");
  return first.text as string;
}

async function connect(runtime: AgentVideoRuntime, options?: Parameters<typeof createMcpServer>[1]) {
  const server = createMcpServer(runtime, options);
  const client = new Client({ name: "canonical-native-mcp-test", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

test("MCP recovery inspection reports checkpoint evidence without touching the editor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-mcp-recovery-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const calls: string[] = [];
  const { client, server } = await connect(createRuntime(calls, async () => { throw new Error("unexpected canonical read"); }), { canonicalRecovery: guard });
  try {
    const clear = await client.callTool({ name: "editor.native.recovery.inspect", arguments: {} });
    assert.deepEqual(JSON.parse(textFrom(clear)), { status: "clear", scope: "configured-state-directory" });
    const checkpoint = { projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" };
    await guard.begin(checkpoint);
    const pending = await client.callTool({ name: "editor.native.recovery.inspect", arguments: {} });
    assert.deepEqual(JSON.parse(textFrom(pending)), { status: "recovery-required", scope: "configured-state-directory", checkpointId: (await guard.inspectVersioned())!.checkpointId, checkpoint });
    assert.doesNotMatch(textFrom(pending), /owner/);
    await writeFile(path, "invalid");
    const invalid = await client.callTool({ name: "editor.native.recovery.inspect", arguments: {} });
    assert.equal(invalid.isError, true);
    assert.match(textFrom(invalid), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery preview requires exact consent and never clears the checkpoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-mcp-recovery-preview-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const calls: string[] = [];
  let reads = 0;
  const original = snapshot("Original");
  const target = { projectId: original.projectId, sequenceId: original.timeline.id };
  const checkpoint = { ...target, baseRevision: "baseline", beforeDigest: canonicalSnapshotDigest(original), operation: "rename-clip" };
  await guard.begin(checkpoint);
  const checkpointId = (await guard.inspectVersioned())!.checkpointId;
  const { client, server } = await connect(createRuntime(calls, async () => { reads += 1; return structuredClone(original); }), { canonicalRecovery: guard });
  try {
    const listed = (await client.listTools()).tools.find(({ name }) => name === "editor.native.recovery.preview");
    assert.match(listed?.description ?? "", /confirmation alone does not establish authorization/i);
    const missing = await client.callTool({ name: "editor.native.recovery.preview", arguments: { expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(missing.isError, true);
    assert.match(textFrom(missing), /HEADED_READ_CONFIRMATION_REQUIRED/);
    const wrong = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: { ...target, sequenceId: "other" }, expectedCheckpointId: checkpointId } });
    assert.equal(wrong.isError, true);
    assert.match(textFrom(wrong), /TARGET_MISMATCH/);
    const stale = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: "0".repeat(64) } });
    assert.equal(stale.isError, true);
    assert.match(textFrom(stale), /CHECKPOINT_MISMATCH/);
    assert.equal(reads, 0);
    const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(result.isError ?? false, false, textFrom(result));
    const evidence = JSON.parse(textFrom(result));
    assert.equal(evidence.checkpointId, checkpointId);
    assert.equal(evidence.comparison, "matches-before");
    assert.equal(evidence.quiescence, "unproven");
    assert.equal(evidence.pointInTime, true);
    assert.equal(typeof evidence.observedRevision.id, "string");
    assert.equal(evidence.observedLiveRevision.id, "live-revision");
    assert.equal(evidence.observedLiveRevision.sequence, 1);
    assert.equal(evidence.checkpointCleared, false);
    assert.equal(reads, 1, "one confirmed preview must not export twice");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery preview reports restoration matches and differences without clearing", async () => {
  for (const [observedName, expectedComparison] of [["Original", "matches-expected-restoration"], ["Different", "different"]] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-comparison-"));
    const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
    const original = snapshot("Original");
    const target = { projectId: original.projectId, sequenceId: original.timeline.id };
    await guard.begin({ ...target, baseRevision: "baseline", beforeDigest: "a".repeat(64), operation: "undo", expectedRestoreDigest: canonicalSnapshotDigest(original) });
    const checkpointId = (await guard.inspectVersioned())!.checkpointId;
    const { client, server } = await connect(createRuntime([], async () => snapshot(observedName)), { canonicalRecovery: guard });
    try {
      const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
      assert.equal(result.isError ?? false, false, textFrom(result));
      assert.equal(JSON.parse(textFrom(result)).comparison, expectedComparison);
      await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    } finally {
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("MCP recovery preview rejects a live target mismatch before canonical read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-wrong-live-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const original = snapshot("Original");
  const target = { projectId: original.projectId, sequenceId: "different-sequence" };
  await guard.begin({ ...target, baseRevision: "baseline", beforeDigest: canonicalSnapshotDigest(original), operation: "rename-clip" });
  const checkpointId = (await guard.inspectVersioned())!.checkpointId;
  let reads = 0;
  const { client, server } = await connect(createRuntime([], async () => { reads += 1; return original; }), { canonicalRecovery: guard });
  try {
    const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(result.isError, true);
    assert.match(textFrom(result), /TARGET_MISMATCH/);
    assert.equal(reads, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery preview rejects a canonical snapshot with a different target", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-wrong-snapshot-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const original = snapshot("Original");
  const other = structuredClone(original);
  other.projectId = "different-project";
  const target = { projectId: original.projectId, sequenceId: original.timeline.id };
  await guard.begin({ ...target, baseRevision: "baseline", beforeDigest: canonicalSnapshotDigest(other), operation: "rename-clip" });
  const checkpointId = (await guard.inspectVersioned())!.checkpointId;
  const runtime = createRuntime([]);
  runtime.inspectProject = async () => structuredClone(other);
  const { client, server } = await connect(runtime, { canonicalRecovery: guard });
  try {
    const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(result.isError, true);
    assert.match(textFrom(result), /TARGET_MISMATCH/);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery preview rejects live revision drift around the snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-drift-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const original = snapshot("Original");
  const target = { projectId: original.projectId, sequenceId: original.timeline.id };
  await guard.begin({ ...target, baseRevision: "baseline", beforeDigest: canonicalSnapshotDigest(original), operation: "rename-clip" });
  const checkpointId = (await guard.inspectVersioned())!.checkpointId;
  const active = liveState();
  const runtime = createRuntime([], undefined, () => active);
  const inspectProject = runtime.inspectProject.bind(runtime);
  runtime.inspectProject = async () => {
    const result = await inspectProject();
    assert.ok(active.revision);
    active.revision.id = "external-change";
    active.revision.sequence += 1;
    return result;
  };
  const { client, server } = await connect(runtime, { canonicalRecovery: guard });
  try {
    const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(result.isError, true);
    assert.match(textFrom(result), /STALE_CONTEXT/);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery preview rejects a checkpoint replaced during read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-replaced-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const original = snapshot("Original");
  const target = { projectId: original.projectId, sequenceId: original.timeline.id };
  const checkpoint = { ...target, baseRevision: "baseline", beforeDigest: canonicalSnapshotDigest(original), operation: "rename-clip" };
  await guard.begin(checkpoint);
  const checkpointId = (await guard.inspectVersioned())!.checkpointId;
  let replaced = false;
  const { client, server } = await connect(createRuntime([], async () => {
    if (!replaced) { replaced = true; await guard.complete(); await guard.begin(checkpoint); }
    return structuredClone(original);
  }), { canonicalRecovery: guard });
  try {
    const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(textFrom(result)).code, "CHECKPOINT_MISMATCH");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery preview rejects incomplete canonical observation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-incomplete-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const original = snapshot("Original");
  const target = { projectId: original.projectId, sequenceId: original.timeline.id };
  await guard.begin({ ...target, baseRevision: "baseline", beforeDigest: canonicalSnapshotDigest(original), operation: "rename-clip" });
  const checkpointId = (await guard.inspectVersioned())!.checkpointId;
  let reads = 0;
  const { client, server } = await connect(createRuntime([], async () => { reads += 1; throw new Error("incomplete canonical observation"); }), { canonicalRecovery: guard });
  try {
    const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(textFrom(result)).code, "CAPABILITY_UNAVAILABLE");
    assert.equal(reads, 1);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery preview does not promote a fixture provider", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-unsupported-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const target = { projectId: "fixture-project", sequenceId: "fixture-sequence" };
  await guard.begin({ ...target, baseRevision: "baseline", beforeDigest: "a".repeat(64), operation: "rename-clip" });
  const checkpointId = (await guard.inspectVersioned())!.checkpointId;
  const adapter = new InMemoryEditorAdapter({ projectId: target.projectId, projectName: "Fixture", timelineId: target.sequenceId, timelineName: "Main", clips: [] });
  let reads = 0;
  const readProject = adapter.readProject.bind(adapter);
  adapter.readProject = async () => { reads += 1; return readProject(); };
  const { client, server } = await connect(new AgentVideoRuntime(adapter), { canonicalRecovery: guard });
  try {
    const result = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: target, expectedCheckpointId: checkpointId } });
    assert.equal(result.isError, true);
    assert.match(textFrom(result), /CAPABILITY_UNAVAILABLE/);
    assert.equal(reads, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("live MCP observes checkpoints when the canonical provider is disabled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-live-config-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "canonical-recovery", "pending.json"));
  const checkpoint = { projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" };
  await guard.begin(checkpoint);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(process.cwd(), "apps/mcp-server/src/main.ts")],
    env: finalCutMcpEnvironment({
      FRAMEKIT_STATE_DIR: directory,
      FRAMEKIT_FINAL_CUT_HEADLESS: "1",
      FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
      FRAMEKIT_FINAL_CUT_CANONICAL_PROVIDER: "",
      FRAMEKIT_FINAL_CUT_CANONICAL_REQUIRED: "0",
      FRAMEKIT_FCPXML_PATH: "",
      FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    }),
    stderr: "pipe",
  });
  const client = new Client({ name: "recovery-live-config-test", version: "0.1.0" });
  try {
    await client.connect(transport);
    const response = await client.callTool({ name: "editor.native.recovery.inspect", arguments: {} });
    assert.equal(response.isError ?? false, false, textFrom(response));
    const result = JSON.parse(textFrom(response));
    assert.equal(result.status, "recovery-required");
    assert.deepEqual(result.checkpoint, checkpoint);
  } finally {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("native MCP import binds approved bytes and a new exact Browser identity without retry", async () => {
  const target = { libraryId: "library", eventId: "event", projectId: "project", sequenceId: "sequence", revision: "revision" };
  const digest = createHash("sha256").update("approved").digest("hex");
  const row = (id: string, name = "fixture.mov") => [name, "AXBrowserMedia", id, id].join("\x1f") + "\x1e";
  for (const mode of ["success", "missing-digest", "stale", "discovery-change", "post-change", "final-change", "offline", "missing", "ambiguous", "renamed", "identity", "target", "revision", "timeout"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-import-binding-"));
    const path = join(directory, "fixture.mov");
    if (mode !== "missing") await writeFile(path, mode === "stale" ? "altered!" : "approved");
    const guard = new FileCanonicalRecoveryGuard(join(directory, "state", "pending.json"));
    let dispatches = 0;
    let captures = 0;
    let clock = 0;
    const observations: string[] = [];
    const nativeEditor = new FinalCutNativeAutomationAdapter({
      enabled: true,
      now: () => clock,
      sleep: async ms => { clock += ms; },
      mediaImportDiscoveryTimeoutMs: 2_000,
      mediaImportPollMs: 500,
      importSourceObserver: {
        captureTarget: async () => {
          captures++;
          if (captures === 3 && mode === "final-change") await writeFile(path, "altered!");
          return captures === 2 && mode === "target" ? { ...target, eventId: "changed" } : target;
        },
        observeImportedSource: async (id) => {
          observations.push(id);
          if (mode === "post-change") await writeFile(path, "altered!");
          return {
            sourceIdentity: mode === "identity" ? "old" : id,
            originalSourcePath: path,
            online: mode !== "offline",
            target: mode === "revision" ? { ...target, revision: "changed" } : target,
          };
        },
      },
      executor: async (script) => {
        if (script.includes('set frontWindow to window "Final Cut Pro"')) {
          return ["true", "Final Cut Pro", "0", "", "", "true", "true", "", "", "", "true", "true", "timeline", "0", "", "", "Final Cut Pro", "false", "Undo", ""].join("\x1f");
        }
        if (script.includes("FRAMEKIT_IMPORT_MEDIA")) {
          dispatches++;
          if (mode === "timeout") throw new Error("FINAL_CUT_NATIVE_TIMEOUT: no acknowledgement");
          return "import-requested";
        }
        if (script.includes("set value of searchField to searchQuery")) {
          if (!dispatches && mode === "discovery-change") await writeFile(path, "altered!");
          if (mode === "renamed") return row("old", dispatches ? "fixture.mov" : "fixture.mov copy");
          return row("old") + (dispatches ? row("new") + (mode === "ambiguous" ? row("extra") : "") : "");
        }
        return "";
      },
    });
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
    try {
      const request = { name: "editor.native.media.import", arguments: {
        path, expectedImportTarget: target, ...(mode === "missing-digest" ? {} : { expectedSourceDigest: digest }),
      } };
      const result = await client.callTool(request);
      const text = textFrom(result);
      const preflight = ["missing-digest", "stale", "discovery-change", "target", "missing"].includes(mode);
      assert.equal(dispatches, preflight ? 0 : 1, mode + text);
      if (mode === "success") {
        const media = JSON.parse(text);
        assert.equal(media.sourceIdentity, "new");
        assert.equal(media.sourceDigest, digest);
        assert.ok(media.mediaHandle);
        assert.deepEqual(observations, ["new"]);
      } else {
        assert.equal(result.isError, true, mode + text);
        if (mode !== "missing") assert.equal(JSON.parse(text).details.partialImportPossible, !preflight, mode + text);
        if (mode === "renamed") {
          assert.match(text, /FINAL_CUT_NATIVE_MEDIA_IMPORT_PRE_EXISTING/);
          assert.deepEqual(observations, []);
        }
      }
      if (dispatches) {
        await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
        const retry = await client.callTool(request);
        assert.match(textFrom(retry), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
        assert.equal(dispatches, 1);
      }
    } finally {
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("unavailable built-in media import does not create or release a reservation", async () => {
  for (const mode of ["file", "directory", "held"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-import-preflight-"));
    const mediaPath = join(directory, "fixture.mov");
    await writeFile(mediaPath, "fixture");
    const guard = new FileCanonicalRecoveryGuard(join(directory, "state", "pending.json"));
    let executorCalls = 0;
    const nativeEditor = new FinalCutNativeAutomationAdapter({ enabled: true, executor: async () => { executorCalls += 1; return ""; } });
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
    try {
      let heldId: string | undefined;
      if (mode === "held") heldId = (await guard.beginNative("native.existing")).reservationId;
      let result;
      if (mode === "directory") {
        const preview = await client.callTool({ name: "editor.native.media.directory.preview", arguments: { path: directory } });
        const token = JSON.parse(textFrom(preview)).previewToken;
        result = await client.callTool({ name: "editor.native.media.directory.execute", arguments: { previewToken: token, confirm: true } });
      } else {
        result = await client.callTool({ name: "editor.native.media.import", arguments: { path: mediaPath } });
      }
      assert.equal(result.isError, true, mode);
      assert.match(textFrom(result), mode === "held" ? /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/ : /CAPABILITY_UNAVAILABLE/, mode);
      if (mode !== "held") {
        const payload = JSON.parse(textFrom(result));
        assert.equal(payload.details.stage, "pre-import-browser-discovery", mode);
        assert.equal(payload.details.partialImportPossible, false, mode);
      }
      assert.equal(executorCalls, 0, mode);
      if (heldId) assert.equal((await guard.inspectNativeReservation())?.reservationId, heldId);
      else await guard.assertClear();
    } finally {
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("native import forwards the caller-approved target to file and directory preview", async () => {
  const target = { libraryId: "library", eventId: "event", projectId: "project", sequenceId: "sequence", revision: "revision" };
  const observed: unknown[] = [];
  const nativeEditor = {
    capabilities: () => ({}),
    importMedia: async (_path: string, options: { expectedImportTarget?: unknown }) => { observed.push(options.expectedImportTarget); return { mediaHandle: "fixture" }; },
    previewImportMediaDirectory: async (_path: string, options: { expectedImportTarget?: unknown }) => { observed.push(options.expectedImportTarget); return { previewToken: "fixture" }; },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { nativeEditor });
  try {
    const file = await client.callTool({ name: "editor.native.media.import", arguments: { path: "/fixture/clip.mov", expectedImportTarget: target } });
    const directory = await client.callTool({ name: "editor.native.media.directory.preview", arguments: { path: "/fixture", expectedImportTarget: target } });
    assert.equal(file.isError ?? false, false);
    assert.equal(directory.isError ?? false, false);
    assert.deepEqual(observed, [target, target]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("native import preserves the exact approved target identifiers", async () => {
  const target = { libraryId: " library ", eventId: " event ", projectId: " project ", sequenceId: " sequence ", revision: " revision " };
  const observed: unknown[] = [];
  const nativeEditor = {
    capabilities: () => ({}),
    importMedia: async (_path: string, options: { expectedImportTarget?: unknown }) => { observed.push(options.expectedImportTarget); return { mediaHandle: "fixture" }; },
    previewImportMediaDirectory: async (_path: string, options: { expectedImportTarget?: unknown }) => { observed.push(options.expectedImportTarget); return { previewToken: "fixture" }; },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { nativeEditor });
  try {
    const file = await client.callTool({ name: "editor.native.media.import", arguments: { path: "/fixture/clip.mov", expectedImportTarget: target } });
    const directory = await client.callTool({ name: "editor.native.media.directory.preview", arguments: { path: "/fixture", expectedImportTarget: target } });
    assert.equal(file.isError ?? false, false);
    assert.equal(directory.isError ?? false, false);
    assert.deepEqual(observed, [target, target]);
    const blank = await client.callTool({ name: "editor.native.media.import", arguments: { path: "/fixture/clip.mov", expectedImportTarget: { ...target, projectId: "  " } } });
    assert.equal(blank.isError, true);
    assert.equal(observed.length, 2);
  } finally {
    await client.close();
    await server.close();
  }
});

test("an unresolved checkpoint blocks direct native edits while allowing inspection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-direct-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const calls: string[] = [];
  const nativeEditor = {
    capabilities: () => ({}),
    inspect: async () => ({ available: true }),
    edit: async () => { calls.push("edit"); return { operationId: "native-edit" }; },
    undo: async () => { calls.push("undo"); return { undone: true }; },
    previewBlade: async () => { calls.push("previewBlade"); return {}; },
    executeBlade: async () => { calls.push("executeBlade"); return {}; },
    importMedia: async () => { calls.push("importMedia"); return {}; },
  } as unknown as NativeFinalCutEditor;
  await guard.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    const inspection = await client.callTool({ name: "editor.native.inspect", arguments: {} });
    assert.equal(inspection.isError ?? false, false);
    const edit = await client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "Review" } });
    assert.equal(edit.isError, true);
    assert.match(textFrom(edit), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    const undo = await client.callTool({ name: "editor.native.undo", arguments: { operationId: "native-edit" } });
    assert.equal(undo.isError, true);
    assert.match(textFrom(undo), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    for (const request of [
      { name: "editor.native.blade.preview", arguments: { occurrenceHandle: "clip-1" } },
      { name: "editor.native.blade.execute", arguments: { previewToken: "token" } },
      { name: "editor.native.media.import", arguments: { path: "/fixture/clip.mov" } },
    ]) {
      const result = await client.callTool(request);
      assert.equal(result.isError, true, request.name);
      assert.match(textFrom(result), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/, request.name);
    }
    assert.deepEqual(calls, []);
    await guard.complete();
    const allowed = await client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "Review" } });
    assert.equal(allowed.isError ?? false, false, textFrom(allowed));
    assert.deepEqual(calls, ["edit"]);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unresolved checkpoint blocks native jobs and publishing but permits status", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-routes-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const calls: string[] = [];
  const nativeOperationSession = {
    submit: async () => { calls.push("submit"); return { state: "accepted" }; },
    retry: async () => { calls.push("retry"); return { state: "accepted" }; },
    status: async () => ({ state: "waiting" }),
    cancel: async () => ({ state: "cancelled" }),
  };
  const disposableNative = {
    preview: async () => { calls.push("preview"); return {}; },
    execute: async () => { calls.push("execute"); return {}; },
    undo: async () => { calls.push("undo"); return {}; },
  };
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ state: "verification-pending" }),
    loadPublishJob: async () => ({ state: "verification-pending" }),
    executePublishJob: async () => { calls.push("publish"); return {}; },
  };
  const publisher = { publish: async () => { calls.push("materialize"); return { state: "blocked" }; } };
  await guard.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" });
  const options = {
    canonicalRecovery: guard, nativeOperationSession, disposableNative, projectPublisher,
    sessionMaterializationPublisher: publisher,
    sessionDirectory: join(directory, "sessions"), materializationDirectory: join(directory, "materializations"),
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>;
  const { client, server } = await connect(createRuntime([]), options);
  try {
    const status = await client.callTool({ name: "editor.native.operation.status", arguments: { jobId: "job-1" } });
    assert.equal(status.isError ?? false, false);
    const cancel = await client.callTool({ name: "editor.native.operation.cancel", arguments: { jobId: "job-1" } });
    assert.equal(cancel.isError ?? false, false);
    const publishStatus = await client.callTool({ name: "artifact.publish.status", arguments: { jobId: "job-1" } });
    assert.equal(publishStatus.isError ?? false, false);
    const requests = [
      { name: "editor.native.operation.submit", arguments: { operation: "disposable.rename-clip", previewToken: "token", projectId: "project-1", sequenceId: "sequence-1", targetIdentity: "clip-1", baseRevision: { id: "revision-1", sequence: 1, timestamp: new Date(0).toISOString() }, idempotencyKey: "key-1" } },
      { name: "editor.native.operation.retry", arguments: { jobId: "job-1" } },
      { name: "editor.native.disposable.preview", arguments: { clipId: "clip-1", name: "Review" } },
      { name: "editor.native.disposable.execute", arguments: { previewToken: "token" } },
      { name: "editor.native.disposable.undo", arguments: { operationId: "operation-1" } },
      { name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true } },
      { name: "session.materialize.execute", arguments: { sessionId: "session-1", target: { provider: "final-cut", libraryUid: "library-1", eventUid: "event-1", projectUid: "project-1", sequenceUid: "sequence-1" }, confirm: true } },
      { name: "session.materialize.retry", arguments: { jobId: "job-1" } },
    ];
    for (const request of requests) {
      const result = await client.callTool(request);
      assert.equal(result.isError, true, request.name);
      assert.match(textFrom(result), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/, request.name);
    }
    assert.deepEqual(calls, []);
    await guard.complete();
    const retry = await client.callTool({ name: "editor.native.operation.retry", arguments: { jobId: "job-1" } });
    assert.equal(retry.isError ?? false, false, textFrom(retry));
    assert.deepEqual(calls, ["retry"]);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP recovery inspection reports unavailable without a configured checkpoint", async () => {
  const { client, server } = await connect(createRuntime([]));
  try {
    const response = await client.callTool({ name: "editor.native.recovery.inspect", arguments: {} });
    assert.equal(response.isError, true);
    assert.match(textFrom(response), /CAPABILITY_UNAVAILABLE/);
  } finally {
    await client.close();
    await server.close();
  }
});

test("canonical native provider exposes reads without selection", async () => {
  const calls: string[] = [];
  const { client, server } = await connect(createRuntime(calls));

  try {
    const editor = JSON.parse(textFrom(await client.callTool({ name: "editor.inspect", arguments: {} })));
    assert.equal(editor.identity.backend, "final-cut-native-canonical");
    assert.equal(editor.capabilities.editor.canonicalTimelineMode, "metadata-only");
    assert.equal(editor.capabilities.editor.projectCatalogRead, true);
    assert.equal(editor.capabilities.editor.projectSelection, false);
    assert.equal(editor.capabilities.editor.projectRead, false);
    assert.equal(editor.capabilities.editor.timelineSnapshotRead, false);
    assert.equal(editor.capabilities.editor.timelineWrite, false);

    const selection = await client.callTool({
      name: "project.select",
      arguments: {
        projectId: "final-cut:project:canonical-mcp",
        sequenceId: "final-cut:sequence:canonical-mcp",
      },
    });
    assert.equal(selection.isError, true);
    assert.deepEqual(selection._meta?.["framekit/recovery"], {
      outcome: "unavailable", retry: "never", nextReadOnlyTool: "connection.status", requiresFreshApproval: false,
    });
    assert.deepEqual(JSON.parse(textFrom(selection)), {
      code: "CAPABILITY_UNAVAILABLE",
      message: "project.select requires editor.projectSelection",
      operation: "project.select",
      capability: "editor.projectSelection",
      available: false,
      backend: "final-cut-native-canonical",
      guarantee: "none",
      unavailableReason: "project selection is unavailable",
    });

    const catalog = JSON.parse(textFrom(await client.callTool({ name: "project.list", arguments: {} })));
    assert.deepEqual(catalog.projects, [{
      id: "final-cut:project:canonical-mcp",
      name: "Canonical MCP",
      sequences: [{ id: "final-cut:sequence:canonical-mcp", name: "Main Edit" }],
    }]);
    assert.equal(catalog.activeProjectId, "final-cut:project:canonical-mcp");
    assert.equal(catalog.activeSequenceId, "final-cut:sequence:canonical-mcp");
    assert.equal(catalog.provenance.catalog.source, "background-library");

    const project = await client.callTool({ name: "project.inspect", arguments: {
      confirmHeadedRead: true,
      expectedTarget: { projectId: "final-cut:project:canonical-mcp", sequenceId: "final-cut:sequence:canonical-mcp" },
    } });
    assert.equal(project.isError, undefined);
    const inspected = JSON.parse(textFrom(project));
    assert.equal(inspected.projectId, "final-cut:project:canonical-mcp");
    assert.equal(inspected.timeline.id, "final-cut:sequence:canonical-mcp");
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
  }
});

test("confirmed headed project inspection exports one canonical snapshot", async () => {
  const calls: string[] = [];
  let snapshotReads = 0;
  let currentName = "Original";
  const runtime = createRuntime(calls, async () => {
    snapshotReads += 1;
    return snapshot(currentName);
  });
  const { client, server } = await connect(runtime);

  try {
    const project = await client.callTool({
      name: "project.inspect",
      arguments: {
        confirmHeadedRead: true,
        expectedTarget: {
          projectId: "final-cut:project:canonical-mcp",
          sequenceId: "final-cut:sequence:canonical-mcp",
        },
      },
    });

    assert.equal(project.isError, undefined);
    assert.equal(JSON.parse(textFrom(project)).projectId, "final-cut:project:canonical-mcp");
    assert.equal(snapshotReads, 1);
    currentName = "Changed";
    const next = await client.callTool({ name: "project.inspect", arguments: {
      confirmHeadedRead: true,
      expectedTarget: { projectId: "final-cut:project:canonical-mcp", sequenceId: "final-cut:sequence:canonical-mcp" },
    } });
    assert.equal(next.isError, undefined);
    assert.equal(JSON.parse(textFrom(next)).timeline.clips[0].name, "Changed");
    assert.equal(snapshotReads, 2, "each separately confirmed request exports exactly once");
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
  }
});

test("canonical native provider disables preview transactions without canonical-live readiness", async () => {
  const calls: string[] = [];
  const { client, server } = await connect(createRuntime(calls));

  try {
    const editor = JSON.parse(textFrom(await client.callTool({ name: "editor.inspect", arguments: {} })));
    assert.equal(editor.capabilities.editor.compositeTransactions, false);
    assert.equal(editor.capabilities.families.editing.compositeTransactions.available, false);
    const project = await client.callTool({ name: "project.inspect", arguments: {
      confirmHeadedRead: true,
      expectedTarget: { projectId: "final-cut:project:canonical-mcp", sequenceId: "final-cut:sequence:canonical-mcp" },
    } });
    assert.equal(project.isError, undefined);
    const inspected = JSON.parse(textFrom(project));
    assert.equal(inspected.projectId, "final-cut:project:canonical-mcp");
    assert.equal(inspected.timeline.id, "final-cut:sequence:canonical-mcp");
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP fails closed when canonical Export XML snapshot is unavailable", async () => {
  const calls: string[] = [];
  const runtime = createRuntime(calls, async () => {
    throw new Error("FINAL_CUT_CANONICAL_EXPORT_WINDOW_UNAVAILABLE: Export XML window did not appear");
  });
  const { client, server } = await connect(runtime);

  try {
    const editor = JSON.parse(textFrom(await client.callTool({ name: "editor.inspect", arguments: {} })));
    assert.equal(editor.capabilities.editor.canonicalTimelineMode, "metadata-only");
    assert.equal(editor.capabilities.editor.projectRead, false);
    assert.equal(editor.capabilities.editor.timelineSnapshotRead, false);
    assert.equal(editor.capabilities.editor.timelineWrite, false);
    assert.equal(editor.capabilities.families.canonicalDocument.read.available, false);
    assert.match(
      editor.capabilities.families.canonicalDocument.read.unavailableReason,
      /canonical snapshot availability was not checked/,
    );

    const route = JSON.parse(textFrom(await client.callTool({
      name: "editing.route",
      arguments: { operation: "timeline.edit" },
    })));
    assert.equal(route.status, "unavailable");
    assert.equal(route.selectedPath, "none");
    assert.ok(route.missingCapabilities.includes("editor.timelineSnapshotRead"));
    assert.ok(route.missingCapabilities.includes("editor.timelineWrite|editor.timelineArtifactWrite"));

    const project = await client.callTool({ name: "project.inspect", arguments: {
      confirmHeadedRead: true,
      expectedTarget: { projectId: "final-cut:project:canonical-mcp", sequenceId: "final-cut:sequence:canonical-mcp" },
    } });
    assert.equal(project.isError, true);
    assert.deepEqual(JSON.parse(textFrom(project)), {
      code: "CAPABILITY_UNAVAILABLE",
      message: "project.inspect requires canonicalDocument.read",
      operation: "project.inspect",
      capability: "canonicalDocument.read",
      available: false,
      backend: "final-cut-native-canonical",
      guarantee: "none",
      unavailableReason: "canonical snapshot provider unavailable: FINAL_CUT_CANONICAL_EXPORT_WINDOW_UNAVAILABLE: Export XML window did not appear",
    });

    const edit = await client.callTool({
      name: "editor.timeline.edit",
      arguments: {
        projectId: "final-cut:project:canonical-mcp",
        sequenceId: "final-cut:sequence:canonical-mcp",
        baseRevision: { id: "unavailable", sequence: 0, timestamp: new Date(0).toISOString() },
        type: "rename-clip",
        clipId: "final-cut:occurrence:clip-1",
        name: "Must not mutate",
      },
    });
    assert.equal(edit.isError, true);
    assert.match(textFrom(edit), /CAPABILITY_UNAVAILABLE/);
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
  }
});

test("confirmed headed context inspection fails when the canonical snapshot probe is unavailable", async () => {
  const calls: string[] = [];
  const runtime = createRuntime(calls, async () => {
    throw new Error("FINAL_CUT_CANONICAL_EXPORT_WINDOW_UNAVAILABLE: Export XML window did not appear");
  });
  const { client, server } = await connect(runtime);

  try {
    const context = await client.callTool({
      name: "context.inspect",
      arguments: {
        confirmHeadedRead: true,
        expectedTarget: {
          projectId: "final-cut:project:canonical-mcp",
          sequenceId: "final-cut:sequence:canonical-mcp",
        },
      },
    });

    assert.equal(context.isError, true);
    assert.deepEqual(JSON.parse(textFrom(context)), {
      code: "CAPABILITY_UNAVAILABLE",
      message: "CAPABILITY_UNAVAILABLE: headed canonical context could not be read",
    });
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
  }
});

test("an in-flight direct native edit excludes a canonical checkpoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-race-"));
  const path = join(directory, "pending.json");
  const directGuard = new FileCanonicalRecoveryGuard(path);
  const canonicalGuard = new FileCanonicalRecoveryGuard(path);
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const nativeEditor = {
    capabilities: () => ({}),
    edit: async () => {
      entered();
      await held;
      return { operationId: "native-edit", verification: { verified: true } };
    },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: directGuard, nativeEditor });
  const request = client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "Review" } });
  try {
    await started;
    await assert.rejects(
      canonicalGuard.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" }),
      /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/,
    );
  } finally {
    finish();
    await request;
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("recovery inspection reports a native reservation without inventing a target", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-native-inspect-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const reservation = await guard.beginNative("editor.native.edit");
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard });
  try {
    const inspected = await client.callTool({ name: "editor.native.recovery.inspect", arguments: {} });
    assert.equal(inspected.isError ?? false, false, textFrom(inspected));
    const evidence = JSON.parse(textFrom(inspected));
    assert.equal(evidence.status, "recovery-required");
    assert.equal(evidence.nativeReservation.operation, "editor.native.edit");
    assert.match(evidence.nativeReservation.reservationId, /^[a-f0-9]{64}$/);
    assert.equal(evidence.checkpoint, undefined);
    const preview = await client.callTool({ name: "editor.native.recovery.preview", arguments: { confirmHeadedRead: true, expectedTarget: { projectId: "project-1", sequenceId: "sequence-1" }, expectedCheckpointId: evidence.nativeReservation.reservationId } });
    assert.equal(preview.isError, true);
    assert.match(textFrom(preview), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    await guard.assertClear().then(() => assert.fail("reservation must remain"), () => {});
  } finally {
    await reservation.release();
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("uncertain direct native outcomes retain their reservation", async () => {
  for (const outcome of ["error", "unverified", "aborted", "non-error"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-direct-uncertain-"));
    const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
    const nativeEditor = {
      capabilities: () => ({}),
      edit: async () => {
        if (outcome === "error") throw new Error("native dispatch outcome unknown");
        if (outcome === "aborted") throw new DOMException("native dispatch interrupted", "AbortError");
        if (outcome === "non-error") throw "native provider rejected with a string";
        return { operationId: "native-edit", verification: { verified: false } };
      },
    } as unknown as NativeFinalCutEditor;
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
    try {
      const result = await client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "private-marker-canary" } });
      assert.deepEqual(result._meta?.["framekit/recovery"], {
        outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.native.recovery.inspect", requiresFreshApproval: true,
      });
      const reservation = await guard.inspectNativeReservation();
      assert.equal(reservation?.operation, "native.edit", outcome);
      await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    } finally {
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("uncertain Blade readback blocks subsequent native edits", async () => {
  for (const outcome of ["error", "unverified"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-blade-uncertain-"));
    const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
    let edits = 0;
    const nativeEditor = {
      capabilities: () => ({}),
      executeBlade: async () => {
        if (outcome === "error") throw new Error("FINAL_CUT_NATIVE_BLADE_OUTCOME_UNCERTAIN: do not retry without recovery");
        return { operationId: "blade-1", verification: { verified: false } };
      },
      edit: async () => { edits++; return { verification: { verified: true } }; },
    } as unknown as NativeFinalCutEditor;
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
    try {
      await client.callTool({ name: "editor.native.blade.execute", arguments: { previewToken: "blade-preview" } });
      assert.equal((await guard.inspectNativeReservation())?.operation, "native.executeblade", outcome);
      const edit = await client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "Review" } });
      assert.equal(edit.isError, true, outcome);
      assert.match(textFrom(edit), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/, outcome);
      assert.equal(edits, 0, outcome);
    } finally {
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("uncertain placement outcomes block subsequent native edits", async () => {
  for (const [tool, method, operation] of [
    ["editor.native.media.append.execute", "executeAppendMedia", "native.executeappendmedia"],
    ["editor.native.media.insert.execute", "executeInsertMedia", "native.executeinsertmedia"],
  ] as const) {
    for (const outcome of ["error", "unverified"] as const) {
      const directory = await mkdtemp(join(tmpdir(), "framekit-placement-uncertain-"));
      const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
      let edits = 0;
      const nativeEditor = {
        capabilities: () => ({}),
        [method]: async () => {
          if (outcome === "error") throw new Error("FINAL_CUT_NATIVE_PLACEMENT_OUTCOME_UNCERTAIN: recovery is required");
          return { operationId: "placement-1", verification: { verified: false } };
        },
        edit: async () => { edits++; return { verification: { verified: true } }; },
      } as unknown as NativeFinalCutEditor;
      const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
      try {
        const placement = await client.callTool({ name: tool, arguments: { previewToken: "placement-preview" } });
        assert.deepEqual(placement._meta?.["framekit/recovery"], {
          outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.native.recovery.inspect", requiresFreshApproval: true,
        });
        assert.equal((await guard.inspectNativeReservation())?.operation, operation, `${tool} ${outcome}`);
        const edit = await client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "Review" } });
        assert.equal(edit.isError, true, `${tool} ${outcome}`);
        assert.match(textFrom(edit), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
        assert.equal(edits, 0);
      } finally {
        await client.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  }

  const nativeEditor = {
    capabilities: () => ({}),
    executeAppendSelectedMedia: async () => ({ operationId: "selection-append", verification: { verified: false } }),
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { nativeEditor });
  try {
    const response = await client.callTool({ name: "editor.native.media.append.selected.execute", arguments: { previewToken: "selection-preview" } });
    assert.deepEqual(response._meta?.["framekit/recovery"], {
      outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.inspect", requiresFreshApproval: true,
    });
  } finally {
    await client.close();
    await server.close();
  }
});

test("a tracker that defers native search cannot release its reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-native-deferred-search-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let deferred: (() => Promise<unknown>) | undefined;
  let searches = 0;
  const nativeEditor = {
    capabilities: () => ({}),
    trackNativeDispatch: async (invoke: () => Promise<unknown>) => { deferred = invoke; return []; },
    searchMedia: async () => { searches++; return []; },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    await client.callTool({ name: "editor.native.media.search", arguments: { query: "clip.mov" } });
    assert.ok(deferred);
    assert.equal(searches, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    await deferred();
    assert.equal(searches, 1);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a trackerless provider that defers native search retains its reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-native-deferred-provider-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let resume!: () => void;
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  let searches = 0;
  const nativeEditor = {
    capabilities: () => ({}),
    searchMedia: async () => { void gate.then(() => { searches++; complete(); }); return []; },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    await client.callTool({ name: "editor.native.media.search", arguments: { query: "clip.mov" } });
    assert.equal(searches, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    resume();
    await completed;
    assert.equal(searches, 1);
  } finally {
    resume();
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a native search getter cannot run while another reservation is held", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-native-search-getter-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const reservation = await guard.beginNative("native.existing");
  let lookups = 0;
  const nativeEditor = { capabilities: () => ({}) } as unknown as NativeFinalCutEditor;
  Object.defineProperty(nativeEditor, "searchMedia", { get() { lookups++; return async () => []; } });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    lookups = 0;
    const result = await client.callTool({ name: "editor.native.media.search", arguments: { query: "clip.mov" } });
    assert.equal(result.isError, true);
    assert.equal(lookups, 0);
  } finally {
    await client.close();
    await server.close();
    await reservation.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("native provider getters run only after the dispatch boundary is recorded", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-native-getter-boundary-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const observations: boolean[] = [];
  const nativeEditor = { capabilities: () => ({}) } as unknown as NativeFinalCutEditor;
  Object.defineProperty(nativeEditor, "searchMedia", { get() {
    observations.push(readdirSync(directory).some((name) => name.startsWith("pending.json.dispatch-")));
    return async () => [];
  } });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    observations.length = 0;
    const result = await client.callTool({ name: "editor.native.media.search", arguments: { query: "clip.mov" } });
    assert.equal(result.isError ?? false, false);
    assert.deepEqual(observations, [true]);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an overridden built-in search cannot release a deferred reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-native-override-search-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let resume!: () => void;
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  let searches = 0;
  const nativeEditor = new FinalCutNativeAutomationAdapter({ enabled: true });
  nativeEditor.searchMedia = async () => { void gate.then(() => { searches++; complete(); }); return []; };
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    await client.callTool({ name: "editor.native.media.search", arguments: { query: "clip.mov" } });
    assert.equal(searches, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    resume();
    await completed;
    assert.equal(searches, 1);
  } finally {
    resume();
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an overridden built-in search dependency cannot release a deferred reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-native-override-dependency-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let resume!: () => void;
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  let searches = 0;
  const nativeEditor = new FinalCutNativeAutomationAdapter({ enabled: true });
  (nativeEditor as unknown as { searchMediaNative: () => Promise<unknown[]> }).searchMediaNative = async () => {
    void gate.then(() => { searches++; complete(); });
    return [];
  };
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    await client.callTool({ name: "editor.native.media.search", arguments: { query: "clip.mov" } });
    assert.equal(searches, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    resume();
    await completed;
    assert.equal(searches, 1);
  } finally {
    resume();
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a direct edit rejected before native dispatch releases its reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-direct-validation-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let reservations = 0;
  const beginNative = guard.beginNative.bind(guard);
  guard.beginNative = async (operation) => { reservations += 1; return beginNative(operation); };
  const nativeEditor = new FinalCutNativeAutomationAdapter({ enabled: false });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    const result = await client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "Review" } });
    assert.equal(result.isError, true);
    assert.equal(reservations, 1);
    await guard.assertClear();
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a direct adapter failure after native dispatch retains its reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-direct-dispatch-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let dispatches = 0;
  const nativeEditor = new FinalCutNativeAutomationAdapter({
    enabled: true,
    nativePreflightTimeoutMs: 20,
    executor: async () => { dispatches += 1; throw new Error("simulated native dispatch failure"); },
  });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    const result = await client.callTool({ name: "editor.native.edit", arguments: { type: "add-marker-at-playhead", name: "Review" } });
    assert.equal(result.isError, true);
    assert.ok(dispatches > 0);
    assert.equal((await guard.inspectNativeReservation())?.operation, "native.edit");
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an in-flight direct native undo excludes a canonical checkpoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-recovery-undo-race-"));
  const path = join(directory, "pending.json");
  const directGuard = new FileCanonicalRecoveryGuard(path);
  const canonicalGuard = new FileCanonicalRecoveryGuard(path);
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const nativeEditor = {
    capabilities: () => ({}),
    undo: async () => { entered(); await held; return { undone: true, verification: { verified: true } }; },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: directGuard, nativeEditor });
  const request = client.callTool({ name: "editor.native.undo", arguments: { operationId: "native-edit" } });
  try {
    await started;
    await assert.rejects(canonicalGuard.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "undo" }), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    finish();
    await request;
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("direct disposable execute and undo retain uncertain reservations", async () => {
  for (const operation of ["execute", "undo"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-disposable-route-race-"));
    const path = join(directory, "pending.json");
    const guard = new FileCanonicalRecoveryGuard(path);
    const other = new FileCanonicalRecoveryGuard(path);
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const workflow = {
      preview: async () => ({}),
      [operation]: async () => {
        entered();
        await held;
        return operation === "execute"
          ? { status: "VERIFIED", verification: { passed: true } }
          : { undone: true, beforeDigest: "a".repeat(64), restoredDigest: "a".repeat(64), verification: { passed: true } };
      },
    } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["disposableNative"];
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, disposableNative: workflow });
    const request = client.callTool({ name: `editor.native.disposable.${operation}`, arguments: operation === "execute" ? { previewToken: "token" } : { operationId: "operation-1" } });
    try {
      await started;
      await assert.rejects(other.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" }), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
      finish();
      const result = await request;
      assert.equal(result.isError ?? false, false, textFrom(result));
      assert.deepEqual(result._meta?.["framekit/recovery"], {
        outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.native.recovery.inspect", requiresFreshApproval: true,
      });
      await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    } finally {
      finish();
      await request;
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("disposable routes retain uncertain outcomes from untrusted trackers", async () => {
  for (const scenario of ["invalid-restore", "failed-after-dispatch", "failed-before-dispatch"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-disposable-uncertain-"));
    const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
    const workflow = {
      trackNativeDispatch: async (call: () => Promise<unknown>, onDispatch: () => void) => {
        if (scenario === "failed-after-dispatch") onDispatch();
        return call();
      },
      undo: async () => {
        if (scenario !== "invalid-restore") throw new Error("simulated failure");
        return { undone: true, beforeDigest: "a".repeat(64), restoredDigest: "b".repeat(64), verification: { passed: true } };
      },
    } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["disposableNative"];
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, disposableNative: workflow });
    try {
      await client.callTool({ name: "editor.native.disposable.undo", arguments: { operationId: "operation-1" } });
      assert.equal((await guard.inspectNativeReservation())?.operation, "native.disposable.undo", scenario);
    } finally {
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("trackerless native timeline commands retain their reservation", async () => {
  const commands = [
    ["editor.native.blade.execute", "executeBlade"],
    ["editor.native.mask.execute", "executeMask"],
    ["editor.native.title.add.execute", "executeTitleAdd"],
    ["editor.native.transition.add.execute", "executeTransitionAdd"],
    ["editor.native.media.append.execute", "executeAppendMedia"],
    ["editor.native.media.append.selected.execute", "executeAppendSelectedMedia"],
    ["editor.native.media.insert.execute", "executeInsertMedia"],
    ["editor.native.delete-range.execute", "executeDeleteRange"],
    ["editor.native.trim-to-duration.execute", "executeTrimToDuration"],
  ] as const;
  for (const [tool, method] of commands) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-command-reservation-"));
    const path = join(directory, "pending.json");
    const guard = new FileCanonicalRecoveryGuard(path);
    const other = new FileCanonicalRecoveryGuard(path);
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const nativeEditor = { capabilities: () => ({}), [method]: async () => { entered(); await held; return { verification: { verified: true } }; } } as unknown as NativeFinalCutEditor;
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
    const request = client.callTool({ name: tool, arguments: { previewToken: "token" } });
    try {
      await started;
      await assert.rejects(other.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" }), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/, tool);
      finish();
      assert.equal((await request).isError ?? false, false, tool);
      await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    } finally {
      finish();
      await request;
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("trackerless native media imports retain their reservation", async () => {
  for (const scenario of ["single", "directory", "partial", "mismatched"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-import-reservation-"));
    const path = join(directory, "pending.json");
    const guard = new FileCanonicalRecoveryGuard(path);
    const other = new FileCanonicalRecoveryGuard(path);
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const media = { mediaHandle: "media-1", sourcePath: "/fixture/video.mov", verification: { verified: true, stage: "post-import-browser-discovery" } };
    const nativeEditor = {
      capabilities: () => ({}),
      importMedia: async () => { entered(); await held; return media; },
      executeImportMediaDirectory: async () => {
        entered(); await held;
        return scenario === "partial"
          ? { status: "partial", partial: true, importedCount: 1, failedCount: 1, files: [{ sourcePath: "/fixture/video.mov" }, { sourcePath: "/fixture/second.mov" }], results: [{ status: "imported", sourcePath: "/fixture/video.mov", media }, { status: "failed", sourcePath: "/fixture/second.mov" }] }
          : { status: "completed", partial: false, importedCount: 1, failedCount: 0, files: [{ sourcePath: "/fixture/video.mov" }], results: [{ status: "imported", sourcePath: scenario === "mismatched" ? "/fixture/other.mov" : "/fixture/video.mov", media }] };
      },
    } as unknown as NativeFinalCutEditor;
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
    const request = scenario === "single"
      ? client.callTool({ name: "editor.native.media.import", arguments: { path: "/fixture/video.mov" } })
      : client.callTool({ name: "editor.native.media.directory.execute", arguments: { previewToken: "token", confirm: true } });
    try {
      await started;
      await assert.rejects(other.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" }), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/, scenario);
      finish();
      assert.equal((await request).isError ?? false, false, scenario);
      await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    } finally {
      finish();
      await request;
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("publish reservation excludes edits and permits verification of only the same settled job", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-reservation-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const other = new FileCanonicalRecoveryGuard(path);
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { finish = resolve; });
  let state = "awaiting-confirmation";
  let dispatches = 0;
  let verifications = 0;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: (id: string) => ({ jobId: id, state: id === "publish-job-1" ? state : "awaiting-confirmation", artifactDigest: "a".repeat(64), targetLibraryPath: "/tmp/target.fcpbundle" }),
    loadPublishJob: async (jobId: string) => ({ jobId, state }),
    executePublishJob: async (_id: string, _confirm: boolean, verify?: boolean) => {
      if (verify) { verifications += 1; state = "verified"; return { jobId: "publish-job-1", state }; }
      dispatches += 1;
      state = "verification-pending";
      entered();
      await held;
      return { jobId: "publish-job-1", state };
    },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  const dispatch = client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
  try {
    await started;
    const durable = JSON.parse(await readFile(path, "utf8"));
    assert.equal(durable.version, 3);
    assert.equal(durable.recoveryContext.jobId, "publish-job-1");
    assert.equal(durable.recoveryContext.artifactDigest, "a".repeat(64));
    assert.equal(durable.recoveryContext.requestedTarget.libraryPath, "/tmp/target.fcpbundle");
    await assert.rejects(other.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "b".repeat(64), operation: "rename-clip" }), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    const premature = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true, confirmVerification: true } });
    assert.equal(premature.isError, true);
    assert.equal(verifications, 0);
    finish();
    const pending = await dispatch;
    assert.equal(pending.isError ?? false, false);
    assert.equal(JSON.parse(textFrom(pending)).recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    const otherJob = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-2", confirm: true } });
    assert.equal(otherJob.isError, true);
    const restarted = await connect(createRuntime([]), { canonicalRecovery: other, projectPublisher });
    try {
      const unowned = await restarted.client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true, confirmVerification: true } });
      assert.equal(unowned.isError, true);
      assert.equal(verifications, 0);
    } finally {
      await restarted.client.close();
      await restarted.server.close();
    }
    // Complete verification while status is waiting for recovery evidence.
    const inspect = guard.inspectNativeReservation.bind(guard);
    let verification: ReturnType<typeof client.callTool> | undefined;
    guard.inspectNativeReservation = async () => {
      guard.inspectNativeReservation = inspect;
      const observed = await inspect();
      verification = client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true, confirmVerification: true } });
      await verification;
      return observed;
    };
    const statusResponse = await client.callTool({ name: "artifact.publish.status", arguments: { jobId: "publish-job-1" } });
    const status = JSON.parse(textFrom(statusResponse));
    const verified = await verification;
    assert.ok(verified);
    assert.equal(verified.isError ?? false, false, textFrom(verified));
    const result = JSON.parse(textFrom(verified));
    assert.equal(deliveryMetadata(verified).verificationRequired, false);
    assert.deepEqual(deliveryMetadata(verified), deliveryMetadata(statusResponse));
    assert.equal(result.nextAction, "none");
    assert.equal(result.retryable, false);
    assert.equal(result.recoveryReservation.reason, "native-quiescence-unproven");
    assert.equal(status.state, "verified");
    assert.equal(status.nextAction, "none");
    assert.equal(status.retryable, false);
    assert.equal(status.recoveryReservation.reason, "native-quiescence-unproven");
    assert.equal(dispatches, 1);
    assert.equal(verifications, 1);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    finish();
    await dispatch;
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an invoked publisher without dispatch acknowledgement retains its reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-validation-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ state: "awaiting-confirmation" }),
    trackNativeDispatch: async (call: () => Promise<unknown>) => call(),
    executePublishJob: async () => ({ state: "awaiting-final-cut" }),
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true } });
    assert.equal(result.isError ?? false, false, textFrom(result));
    assert.equal(JSON.parse(textFrom(result)).recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an untrusted publish tracker failure retains its reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-tracker-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let boundaryBeforeTracker: string | undefined;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ state: "awaiting-confirmation" }),
    trackNativeDispatch: async () => {
      boundaryBeforeTracker = (await guard.inspectNativeRecoveryEvidence()).boundaryEvidence;
      throw new Error("TRACKER_FAILED");
    },
    executePublishJob: async () => { throw new Error("not invoked"); },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(boundaryBeforeTracker, "dispatch-possible-recorded");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a publish boundary failure does not call the tracker or release the reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-boundary-failure-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const begin = guard.beginNative.bind(guard);
  guard.beginNative = async (...args) => {
    const reservation = await begin(...args);
    await mkdir(`${path}.dispatch-${reservation.reservationId}`);
    return reservation;
  };
  let trackerCalls = 0;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ state: "awaiting-confirmation" }),
    trackNativeDispatch: async () => { trackerCalls++; throw new Error("must not invoke"); },
    executePublishJob: async () => { throw new Error("must not invoke"); },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(trackerCalls, 0);
    await assert.rejects(new FileCanonicalRecoveryGuard(path).assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("disabled built-in publisher returns a safe pre-dispatch retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-disabled-publish-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="source-project" name="Project"><sequence uid="source-sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:run", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const response = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    const result = JSON.parse(textFrom(response));
    assert.equal(result.state, "awaiting-final-cut");
    assert.equal(result.nextAction, "retry");
    assert.equal(result.retryable, true);
    const status = await client.callTool({ name: "artifact.publish.status", arguments: { jobId: job.jobId } });
    assert.equal(deliveryMetadata(status).retryScope, "same-job-after-gates");
    assert.deepEqual(JSON.parse(textFrom(status)), result);
    assert.equal(result.recoveryReservation, undefined);
    await guard.assertClear();
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("built-in publisher rejects a changed artifact before dispatch without retaining reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-changed-preflight-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath,
    liveState: async () => { throw new Error("must not contact Final Cut"); },
    readCanonicalSnapshot: async () => { throw new Error("must not read Final Cut"); } });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-preflight", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex") });
  await writeFile(artifactPath, `${source}\nchanged`);
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.error.code, "PUBLISH_SOURCE_CHANGED");
    assert.equal(result.recoveryReservation, undefined);
    assert.equal(publisher.getPublishJob(job.jobId).state, "failed");
    await guard.assertClear();
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a changed symlinked publish source remains uncertain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-symlink-preflight-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  const replacement = join(directory, "replacement.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath,
    liveState: async () => { throw new Error("must not contact Final Cut"); },
    readCanonicalSnapshot: async () => { throw new Error("must not read Final Cut"); } });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-symlink", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex") });
  await writeFile(replacement, `${source}\nchanged`);
  await rm(artifactPath);
  await symlink(replacement, artifactPath);
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.error.code, "PUBLISH_SOURCE_CHANGED");
    assert.equal(result.recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("publisher configuration is rechecked after reservation acquisition", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-preflight-race-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:race", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const begin = guard.beginNative.bind(guard);
  guard.beginNative = async (...args) => {
    const reservation = await begin(...args);
    (publisher as unknown as { enabled: boolean }).enabled = true;
    return reservation;
  };
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an overridden publisher preflight dependency is treated as uncertain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-custom-publish-preflight-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:custom", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  let calls = 0;
  (publisher as unknown as { persistPublishJob: () => void }).persistPublishJob = () => { calls++; };
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(calls, 1);
    assert.equal(result.recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("custom publisher job-store methods cannot establish non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-custom-publish-store-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:custom-store", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const store = (publisher as unknown as { publishJobs: Map<string, unknown> }).publishJobs;
  let writes = 0;
  store.set = (key, value) => { writes++; return Map.prototype.set.call(store, key, value); };
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(writes, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a replaced publisher prototype method cannot establish non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-custom-publish-prototype-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:prototype", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const original = FinalCutProjectPublisher.prototype.executePublishJob;
  FinalCutProjectPublisher.prototype.executePublishJob = async () => ({ ...job, state: "awaiting-final-cut", nextAction: "retry" });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    FinalCutProjectPublisher.prototype.executePublishJob = original;
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("publish verification rejects a replaced reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-replaced-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const other = new FileCanonicalRecoveryGuard(path);
  let state = "awaiting-confirmation";
  let verifications = 0;
  let lookups = 0;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => { lookups++; return { state }; },
    executePublishJob: async (_id: string, _confirm: boolean, verify?: boolean) => {
      if (verify) verifications += 1;
      state = "verification-pending";
      return { state };
    },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    const dispatched = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true } });
    assert.equal(dispatched.isError ?? false, false, textFrom(dispatched));
    await rm(path);
    await assert.rejects(other.beginNative("native.publish.replacement"), /RECOVERY_REQUIRED/);
    // A legacy writer can still replace the reservation outside this guard.
    const replacementBytes = JSON.stringify({ version: 2, kind: "native-operation",
      owner: "00000000-0000-4000-8000-000000000001", operation: "native.publish.replacement" });
    await writeFile(path, replacementBytes, { flag: "wx" });
    const previousLookups = lookups;
    const verification = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true, confirmVerification: true } });
    assert.equal(verification.isError, true);
    assert.equal(verifications, 0);
    assert.equal(lookups, previousLookups);
    assert.equal((await other.inspectNativeReservation())?.reservationId, createHash("sha256").update(replacementBytes).digest("hex"));
    assert.equal(await readFile(path, "utf8"), replacementBytes);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("native target preparation routes exclude concurrent canonical edits", async () => {
  const cases = [
    { tool: "editor.native.focus", method: "focusTimeline", args: {}, result: { available: true } },
    { tool: "editor.native.media.select", method: "selectMedia", args: { mediaHandle: "media-1" }, result: { available: true } },
    { tool: "editor.native.media.search", method: "searchMedia", args: { query: "clip.mov" }, result: [] },
    { tool: "editor.native.timeline.locate", method: "locateOccurrence", args: { mediaHandle: "media-1" }, result: { status: "none", occurrences: [] } },
    { tool: "editor.native.blade.preview", method: "previewBlade", args: { occurrenceHandle: "occurrence-1" }, result: { previewToken: "preview-1" } },
    { tool: "editor.native.disposable.preview", method: "preview", args: { clipId: "clip-1", name: "Renamed" }, result: { previewToken: "preview-1" }, disposable: true },
  ];
  for (const item of cases) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-native-preparation-"));
    const path = join(directory, "pending.json");
    const guard = new FileCanonicalRecoveryGuard(path);
    const other = new FileCanonicalRecoveryGuard(path);
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const provider = { capabilities: () => ({}), [item.method]: async () => { entered(); await held; return item.result; } };
    const options = item.disposable
      ? { canonicalRecovery: guard, disposableNative: provider as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["disposableNative"] }
      : { canonicalRecovery: guard, nativeEditor: provider as unknown as NativeFinalCutEditor };
    const { client, server } = await connect(createRuntime([]), options);
    const request = client.callTool({ name: item.tool, arguments: item.args });
    try {
      await started;
      await assert.rejects(other.begin({ projectId: "project-1", sequenceId: "sequence-1", baseRevision: "revision-1", beforeDigest: "a".repeat(64), operation: "rename-clip" }), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/, item.tool);
      finish();
      assert.equal((await request).isError ?? false, false, item.tool);
      await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    } finally {
      finish();
      await request;
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("uncertain native preparation keeps its reservation", async () => {
  for (const outcome of ["error", "invalid-preview"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "framekit-native-preparation-failure-"));
    const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
    const nativeEditor = {
      capabilities: () => ({}),
      previewBlade: async () => {
        if (outcome === "error") throw new Error("native preparation outcome unknown");
        return {};
      },
    } as unknown as NativeFinalCutEditor;
    const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
    try {
      await client.callTool({ name: "editor.native.blade.preview", arguments: { occurrenceHandle: "clip-1" } });
      assert.equal((await guard.inspectNativeReservation())?.operation, "native.previewblade", outcome);
      await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    } finally {
      await client.close();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("native preparation unavailable through an untrusted tracker retains its reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-preparation-unavailable-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const nativeEditor = {
    capabilities: () => ({}),
    trackNativeDispatch: async (operation: () => Promise<unknown>) => operation(),
    focusTimeline: async () => ({ available: false, error: { code: "CAPABILITY_UNAVAILABLE" } }),
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    const result = await client.callTool({ name: "editor.native.focus", arguments: {} });
    assert.equal(result.isError ?? false, false);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP native recovery evidence exposes only read-only unproven sender observations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-mcp-readonly-evidence-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const calls: string[] = [];
  const { client, server } = await connect(createRuntime(calls, async () => { throw new Error("unexpected canonical read"); }), { canonicalRecovery: guard });
  try {
    const record = JSON.stringify({ version: 2, kind: "native-operation", owner: "00000000-0000-4000-8000-000000000001", operation: "native.searchmedia" }) + "\n";
    await writeFile(path, record);
    const response = await client.callTool({ name: "editor.native.recovery.evidence.inspect", arguments: {} });
    const value = JSON.parse(textFrom(response));
    assert.equal(value.status, "recovery-required");
    assert.equal(value.reservation.version, 2);
    assert.equal(value.reservation.operation, "native.searchmedia");
    assert.equal(value.sender.status, "untracked");
    assert.equal(value.recoveryEligibility, "unavailable");
    assert.equal(value.nativeQuiescence, "unproven");
    assert.equal(await readFile(path, "utf8"), record);
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("mutable publisher persistence dependency cannot prove non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-custom-publish-persistence-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:mutable-persistence", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  let arbitraryDependencyCalls = 0;
  Object.defineProperty(publisher, "publishJobsDirectory", { configurable: true, get() { arbitraryDependencyCalls++; return undefined; } });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(arbitraryDependencyCalls, 1);
    assert.equal(result.recoveryReservation?.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a non-string publisher persistence directory cannot prove non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-custom-publish-directory-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:invalid-directory", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  Object.defineProperty(publisher, "publishJobsDirectory", { configurable: true, value: 0 });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.recoveryReservation?.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("mutable runtime persistence data cannot prove non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-custom-publish-runtime-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath, publishJobsDirectory: join(directory, "jobs"),
    liveState: async () => { throw new Error("must not contact Final Cut"); },
    readCanonicalSnapshot: async () => { throw new Error("must not read Final Cut"); } });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-preflight", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex") });
  await writeFile(artifactPath, `${source}\nchanged`);
  let arbitraryDependencyCalls = 0;
  const runtime = { get arbitrary() { arbitraryDependencyCalls++; return "observed"; } };
  (publisher as unknown as { publishJobRuntime: Map<string, unknown> }).publishJobRuntime.set(job.jobId, runtime);
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(arbitraryDependencyCalls, 1);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("untrusted publish job lookup cannot run while a native reservation is held", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-untrusted-publish-lookup-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const reservation = await guard.beginNative("native.existing");
  let lookups = 0;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => { lookups++; return { state: "awaiting-confirmation" }; },
    executePublishJob: async () => { throw new Error("must not execute"); },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(lookups, 0);
  } finally {
    await client.close();
    await server.close();
    await reservation.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("publish execute getter cannot run while another reservation is held", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-execute-getter-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const reservation = await guard.beginNative("native.existing");
  let lookups = 0;
  const publisher = { isAvailable: () => false, getPublishJob: () => ({ state: "awaiting-confirmation" }) };
  Object.defineProperty(publisher, "executePublishJob", { get() { lookups++; return async () => ({}); } });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard,
    projectPublisher: publisher as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"] });
  try {
    lookups = 0;
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(lookups, 0);
  } finally {
    await client.close();
    await server.close();
    await reservation.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("mutable stored job data cannot prove pre-dispatch cancellation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-mutable-publish-job-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:mutable-job", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const store = (publisher as unknown as { publishJobs: Map<string, object> }).publishJobs;
  let calls = 0;
  Object.defineProperty(store.get(job.jobId)!, "untrusted", { enumerable: true, get() { calls++; return "value"; } });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(calls, 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("custom publish lookup runs after durable uncertainty and binds intent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-bound-lookup-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  let lookups = 0;
  let markerObserved = false;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => {
      lookups++;
      const contents = readFileSync(path, "utf8");
      const id = createHash("sha256").update(contents).digest("hex");
      markerObserved = existsSync(`${path}.dispatch-${id}`);
      return { state: "awaiting-confirmation", artifactDigest: "a".repeat(64), targetLibraryPath: "/tmp/target.fcpbundle" };
    },
    executePublishJob: async () => ({ state: "verification-pending" }),
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    assert.equal(lookups, 1);
    assert.equal(markerObserved, true);
    const observed = await new FileCanonicalRecoveryGuard(path).inspectNativeRecoveryEvidence();
    assert.equal(observed.reservation?.version, 3);
    assert.equal(observed.reservation?.jobId, "publish-job-1");
    assert.equal(observed.intent?.artifactDigest, "a".repeat(64));
    assert.equal(observed.boundaryEvidence, "dispatch-possible-recorded");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("failed publish intent binding blocks provider execution and retains reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-bind-failure-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const begin = guard.beginNative.bind(guard);
  guard.beginNative = async (...args) => {
    const reservation = await begin(...args);
    reservation.bindRecoveryContext = async () => { throw new Error("binding failed"); };
    return reservation;
  };
  let calls = 0;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ state: "awaiting-confirmation", artifactDigest: "a".repeat(64), targetLibraryPath: "/tmp/target.fcpbundle" }),
    executePublishJob: async () => { calls++; return { state: "verification-pending" }; },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(calls, 0);
    const observed = await new FileCanonicalRecoveryGuard(path).inspectNativeRecoveryEvidence();
    assert.equal(observed.reservation?.version, 2);
    assert.equal(observed.boundaryEvidence, "dispatch-possible-recorded");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("a throwing custom publish lookup retains the uncertain reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-lookup-failure-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  let calls = 0;
  const projectPublisher = {
    isAvailable: () => false,
    getPublishJob: () => { throw new Error("lookup failed"); },
    executePublishJob: async () => { calls++; return { state: "verification-pending" }; },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(calls, 0);
    const observed = await new FileCanonicalRecoveryGuard(path).inspectNativeRecoveryEvidence();
    assert.equal(observed.reservation?.version, 2);
    assert.equal(observed.boundaryEvidence, "dispatch-possible-recorded");
    assert.equal(observed.recoveryEligibility, "unavailable");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("non-string publisher persistence location remains uncertain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-directory-type-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:invalid-directory", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  (publisher as unknown as { publishJobsDirectory: unknown }).publishJobsDirectory = Buffer.from(join(directory, "jobs"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError, true);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("proxy job-store traps do not run before the publish reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-store-proxy-"));
  const path = join(directory, "pending.json");
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:proxy-store", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const mutable = publisher as unknown as { publishJobs: Map<string, unknown> };
  const observed: boolean[] = [];
  mutable.publishJobs = new Proxy(mutable.publishJobs, { getPrototypeOf(target) { observed.push(existsSync(path)); return Reflect.getPrototypeOf(target); } });
  const guard = new FileCanonicalRecoveryGuard(path);
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.ok(observed.every(Boolean), "a proxy trap ran before reservation acquisition");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("publish availability is not evaluated while another reservation is held", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-availability-guard-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const existing = await guard.beginNative("native.existing");
  let calls = 0;
  const publisher = {
    isAvailable: () => { calls++; return false; },
    executePublishJob: async () => ({ state: "awaiting-final-cut" }),
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(calls, 0);
  } finally {
    await client.close(); await server.close(); await existing.release(); await rm(directory, { recursive: true, force: true });
  }
});

test("publish route availability runs only after the uncertainty marker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-route-marker-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  let markerObserved = false;
  let executions = 0;
  const publisher = {
    isAvailable: () => {
      const contents = readFileSync(path, "utf8");
      markerObserved = existsSync(`${path}.dispatch-${createHash("sha256").update(contents).digest("hex")}`);
      throw new Error("availability failed");
    },
    executePublishJob: async () => { executions++; return { state: "verification-pending" }; },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(markerObserved, true);
    assert.equal(executions, 0);
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("a pending custom publish job cannot be dispatched again", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-pending-no-replay-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let executions = 0;
  const publisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ state: "verification-pending" }),
    executePublishJob: async () => { executions++; return { state: "verification-pending" }; },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(executions, 0);
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("a fresh reservation cannot trust custom pending verification to avoid replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-pending-untrusted-verify-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let executions = 0;
  const publisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ state: "verification-pending" }),
    executePublishJob: async () => { executions++; return { state: "verified" }; },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true, confirmVerification: true } });
    assert.equal(result.isError, true);
    assert.equal(executions, 0);
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("mutable disabled-native context cannot prove non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-native-disabled-context-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const native = new FinalCutNativeAutomationAdapter({ enabled: false });
  const mutable = native as unknown as { requestContext: unknown };
  const original = mutable.requestContext;
  let calls = 0;
  Object.defineProperty(native, "requestContext", { configurable: true, get() { calls++; return original; } });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor: native });
  try {
    await client.callTool({ name: "editor.native.focus", arguments: {} });
    assert.ok(calls > 0);
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("custom lookup cannot bind a different publish job identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-wrong-job-"));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  let executions = 0;
  const publisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ jobId: "publish-job-other", state: "awaiting-confirmation", artifactDigest: "a".repeat(64), targetLibraryPath: "/tmp/target.fcpbundle" }),
    executePublishJob: async () => { executions++; return { state: "verification-pending" }; },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(executions, 0);
    const observed = await new FileCanonicalRecoveryGuard(path).inspectNativeRecoveryEvidence();
    assert.equal(observed.reservation?.version, 2);
    assert.equal(observed.boundaryEvidence, "dispatch-possible-recorded");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("publish verification rejects a mismatched returned job identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-verify-wrong-job-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let pending = false;
  let wrongIdentity = false;
  let verifications = 0;
  const publisher = {
    isAvailable: () => false,
    getPublishJob: () => ({ jobId: wrongIdentity ? "publish-job-other" : "publish-job-1", state: pending ? "verification-pending" : "awaiting-confirmation", artifactDigest: "a".repeat(64), targetLibraryPath: "/tmp/target.fcpbundle" }),
    executePublishJob: async (_id: string, _confirm: boolean, verify?: boolean) => {
      if (verify) verifications++;
      pending = true;
      return { state: "verification-pending" };
    },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["projectPublisher"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true } });
    wrongIdentity = true;
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: "publish-job-1", confirm: true, confirmVerification: true } });
    assert.equal(result.isError, true);
    assert.equal(verifications, 0);
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("publish intent changes during reservation acquisition remain uncertain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-intent-race-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:intent-race", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const begin = guard.beginNative.bind(guard);
  guard.beginNative = async (...args) => {
    const reservation = await begin(...args);
    const store = (publisher as unknown as { publishJobs: Map<string, { artifactDigest: string }> }).publishJobs;
    store.get(job.jobId)!.artifactDigest = "b".repeat(64);
    return reservation;
  };
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError, true);
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
    const observed = await new FileCanonicalRecoveryGuard(path).inspectNativeRecoveryEvidence();
    assert.equal(observed.intent?.artifactDigest, job.artifactDigest);
    assert.equal(observed.recoveryEligibility, "unavailable");
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("a built-in job stored under the wrong ID is rejected before execution", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-stored-id-mismatch-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:wrong-stored-id", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const store = (publisher as unknown as { publishJobs: Map<string, { jobId: string }> }).publishJobs;
  store.get(job.jobId)!.jobId = "publish-job-other";
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError, true);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("publish intent cannot be rewritten by a mutable guard during acquisition", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-guard-context-race-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:guard-context-race", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const begin = guard.beginNative.bind(guard);
  guard.beginNative = async (...args) => {
    const reservation = await begin(...args);
    const context = args[1] as { artifactDigest: string };
    context.artifactDigest = "b".repeat(64);
    const store = (publisher as unknown as { publishJobs: Map<string, { artifactDigest: string }> }).publishJobs;
    store.get(job.jobId)!.artifactDigest = "b".repeat(64);
    return reservation;
  };
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError, true);
    const observed = await new FileCanonicalRecoveryGuard(path).inspectNativeRecoveryEvidence();
    assert.equal(observed.intent?.artifactDigest, job.artifactDigest);
    assert.equal(observed.recoveryEligibility, "unavailable");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("publish intent cannot be altered before guard persistence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-guard-mutation-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:guard-mutation", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const begin = guard.beginNative.bind(guard);
  guard.beginNative = async (...args) => {
    (args[1] as { artifactDigest: string }).artifactDigest = "b".repeat(64);
    return begin(...args);
  };
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError, true);
    await guard.assertClear();
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("an accessor-backed built-in job is not executed with an unverified identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-accessor-identity-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ headlessSourceVerifier: async () => ({ targetLibraryUid: "library", sourceMediaDigests: [] }) });
  const job = await publisher.preparePublish({ sourceTransactionId: "headless-rough-cut:accessor-identity", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const store = (publisher as unknown as { publishJobs: Map<string, object> }).publishJobs;
  let calls = 0;
  Object.defineProperty(store.get(job.jobId)!, "jobId", { enumerable: true, configurable: true, get() { calls++; return "publish-job-other"; } });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError, true);
    assert.equal(calls, 0);
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("built-in publisher without live state returns a safe pre-dispatch retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-no-live-state-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-no-live-state", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.state, "awaiting-final-cut");
    assert.equal(result.nextAction, "retry");
    assert.equal(result.retryable, true);
    const status = await client.callTool({ name: "artifact.publish.status", arguments: { jobId: job.jobId } });
    assert.equal(deliveryMetadata(status).retryScope, "same-job-after-gates");
    assert.deepEqual(JSON.parse(textFrom(status)), result);
    assert.equal(result.error.code, "FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE");
    assert.equal(result.recoveryReservation, undefined);
    await guard.assertClear();
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("mutable live-state availability cannot establish non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-live-state-getter-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-live-state-getter", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  let calls = 0;
  Object.defineProperty(publisher, "liveState", { configurable: true, get() { calls++; return undefined; } });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const response = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.ok(calls > 0);
    assert.doesNotMatch(JSON.parse(textFrom(response)).error.message, /retry this job/i);
    assert.equal(JSON.parse(textFrom(response)).recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("built-in publisher without readback rejects safely before dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-no-readback-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  let liveCalls = 0;
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath, liveState: async () => { liveCalls++; throw new Error("must not read Final Cut"); } });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-no-readback", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.state, "failed");
    assert.equal(result.error.code, "FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE");
    assert.equal(result.recoveryReservation, undefined);
    assert.equal(liveCalls, 0);
    await guard.assertClear();
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("mutable readback availability cannot establish non-dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-readback-getter-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath, liveState: async () => { throw new Error("must not read Final Cut"); } });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-readback-getter", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  let calls = 0;
  Object.defineProperty(publisher, "readCanonicalSnapshot", { configurable: true, get() { calls++; return undefined; } });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const response = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.ok(calls > 0);
    assert.equal(JSON.parse(textFrom(response)).recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("live-state configuration changes during acquisition remain uncertain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-live-config-race-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "source.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn-live-config-race", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const begin = guard.beginNative.bind(guard);
  guard.beginNative = async (...args) => {
    const reservation = await begin(...args);
    (publisher as unknown as { readCanonicalSnapshot: () => never }).readCanonicalSnapshot = () => { throw new Error("must not read Final Cut"); };
    return reservation;
  };
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(result.recoveryReservation.reason, "native-quiescence-unproven");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});


test("simulated-native: failed Undo keeps the reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-simulated-undo-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const receiver = new ScriptedNativeReceiver([{ kind: "reject" }]);
  const workflow = simulatedUndoWorkflow(receiver) as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["disposableNative"];
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, disposableNative: workflow });
  try {
    const outcome = await client.callTool({ name: "editor.native.disposable.undo", arguments: { operationId: "operation-1" } });
    assert.equal(outcome.isError, true);
    assert.deepEqual(receiver.trace().map(event => event.kind), ["dispatch", "rejected"]);
    assert.equal((await guard.inspectNativeReservation())?.operation, "native.disposable.undo");
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    await writeSimulatedEvidence(receiver, "undo-failure", { failed: true, reservationRetained: true });
  } finally {
    await client.close(); await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("standalone search timeout reports a read-only retry without query metadata", async () => {
  const nativeEditor = {
    capabilities: () => ({}),
    searchMedia: async (query: string) => { throw new Error(`FINAL_CUT_NATIVE_SEARCH_TIMEOUT: ${query}`); },
    targetMedia: async (query: string) => { throw new Error(`FINAL_CUT_NATIVE_SEARCH_TIMEOUT: ${query}`); },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { nativeEditor });
  try {
    const result = await client.callTool({ name: "editor.native.media.search", arguments: { query: "private-query-canary" } });
    assert.equal(result.isError, true);
    assert.match(textFrom(result), /^FINAL_CUT_NATIVE_SEARCH_TIMEOUT:/);
    assert.deepEqual(result._meta?.["framekit/recovery"], {
      outcome: "read-failed", retry: "read-only", nextReadOnlyTool: "connection.status", requiresFreshApproval: false,
    });
    const targeting = await client.callTool({ name: "editor.native.media.target", arguments: { query: "private-query-canary" } });
    assert.deepEqual(targeting._meta?.["framekit/recovery"], {
      outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.inspect", requiresFreshApproval: true,
    });
  } finally {
    await client.close();
    await server.close();
  }
});

test("serialized partial native imports preserve uncertain recovery guidance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-import-timeout-recovery-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const nativeEditor = {
    capabilities: () => ({}),
    importMedia: async () => {
      throw new NativeFinalCutMediaImportError("FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT", "private-import-canary", {
        stage: "post-import-browser-discovery", elapsedMs: 10, stageElapsedMs: 5, partialImportPossible: true,
      });
    },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, nativeEditor });
  try {
    const result = await client.callTool({ name: "editor.native.media.import", arguments: { path: "/fixture/private-media.mov" } });
    const error = JSON.parse(textFrom(result));
    assert.equal(error.details.partialImportPossible, true);
    assert.equal(error.code, "FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT");
    assert.deepEqual(result._meta?.["framekit/recovery"], {
      outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.native.recovery.inspect", requiresFreshApproval: true,
    });
    await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("confirmed rollback only requires recovery inspection while a reservation remains", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-rollback-recovery-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const disposableNative = {
    execute: async () => ({
      status: "ROLLED_BACK", beforeDigest: "a".repeat(64), restoredDigest: "a".repeat(64),
      verification: { passed: false },
    }),
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["disposableNative"];
  try {
    for (const canonicalRecovery of [undefined, guard]) {
      const { client, server } = await connect(createRuntime([]), { disposableNative, canonicalRecovery });
      try {
        const result = await client.callTool({ name: "editor.native.disposable.execute", arguments: { previewToken: "token" } });
        assert.equal(JSON.parse(textFrom(result)).status, "ROLLED_BACK");
        assert.deepEqual(result._meta?.["framekit/recovery"], canonicalRecovery ? {
          outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.native.recovery.inspect", requiresFreshApproval: true,
        } : undefined);
        if (canonicalRecovery) await assert.rejects(guard.assertClear(), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
      } finally {
        await client.close();
        await server.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function deliveredTimeline(corruptReadback: boolean) {
  const current = snapshot("Pour");
  const time = (seconds: number) => ({ value: String(seconds), timescale: "1" });
  function layout(length: number) {
    const xml = `<fcpxml version="1.11"><resources>
      <format id="f" frameDuration="1/24s" width="1280" height="720"/>
      <asset id="a" name="takes" start="0s" duration="30s" hasVideo="1" format="f">
        <media-rep kind="original-media" src="file:///media/takes.mov"/>
      </asset></resources><library><event name="Delivery"><project name="Canonical MCP" uid="delivered">
      <sequence format="f" duration="${length + 2}s"><spine>
        <asset-clip ref="a" id="shot-1" name="Pour" offset="0s" start="3s" duration="${length}s"/>
        <asset-clip ref="a" id="shot-2" name="Manual rename" offset="${length}s" start="17s" duration="2s"/>
      </spine></sequence></project></event></library></fcpxml>`;
    const parsed = FcpxmlDocumentAdapter.readProjectFromContent("/media/delivery.fcpxml", xml);
    current.timeline = { ...parsed.timeline, id: current.timeline.id, name: current.timeline.name };
    current.media = parsed.media;
  }
  layout(6);
  const catalog = {
    projects: [{ id: current.projectId, name: current.projectName,
      sequences: [{ id: current.timeline.id, name: current.timeline.name }] }],
    activeProjectId: current.projectId,
    activeSequenceId: current.timeline.id,
  };
  const calls: string[] = [];
  const provider = new FinalCutCanonicalNativeProvider({
    live: {
      getIdentity: async () => identity,
      getCapabilities: async () => ({ editor: { projectSelection: true, projectSelectionMode: "headed-only" } }) as never,
      selectProject: async target => createProjectSelectionResult(catalog, target, liveState().revision!),
      readLiveState: async () => {
        const live = liveState();
        live.sequence!.duration = current.timeline.durationTime!;
        return live;
      },
      liveChangesSince: async () => [],
    },
    native: {
      renameSelectedClip: async () => { throw new Error("unexpected rename"); },
      trimSelectedClipToRange: async ({ end }) => {
        calls.push("trim");
        assert.deepEqual(end, time(4));
        layout(4);
        if (corruptReadback) current.timeline.clips[1]!.sourceStartTime = time(20);
        return { operationId: "trim", undoAvailable: true };
      },
      undo: async () => {
        calls.push("undo");
        layout(6);
        return { undone: true, verification: { verified: true } };
      },
    },
    backgroundCatalog: {
      backend: "final-cut-background-library",
      listProjects: async () => structuredClone(catalog),
    },
    readSnapshot: async () => structuredClone(current),
    resolveTarget: Object.assign(async () => undefined, { sourceBindingAvailable: true }),
  });
  const runtime = new AgentVideoRuntime(new FinalCutSessionAdapter({ live: provider }));
  return { current, calls, runtime, time };
}

for (const scenario of ["approved", "duplicate", "literal ambiguity", "protected", "stale", "unsupported", "wrong target", "off grid", "source drift", "bad readback", "missing", "overtrim", "complex"] as const) {
  test(`delivered named trim handles ${scenario}`, async () => {
    const { current, calls, runtime, time } = deliveredTimeline(scenario === "bad readback");
    if (scenario === "complex") current.timeline.clips[1]!.track = 1;
    if (scenario === "duplicate") current.timeline.clips[1]!.name = "pour";
    if (scenario === "literal ambiguity") current.timeline.clips[1]!.name = "The Pour Shot";
    const { client, server } = await connect(runtime);
    try {
      const expectedTarget = { projectId: current.projectId, sequenceId: current.timeline.id };
      const selected = await client.callTool({ name: "project.select", arguments: expectedTarget });
      assert.ok(!selected.isError, textFrom(selected));
      const inspected = await client.callTool({ name: "project.inspect", arguments: { expectedTarget, confirmHeadedRead: true } });
      assert.ok(!inspected.isError, textFrom(inspected));
      const before: ProjectSnapshot = JSON.parse(textFrom(inspected));
      const request = scenario === "unsupported" ? "rebuild the whole video"
        : scenario === "approved" ? "shorten the pouring shot by two seconds"
        : scenario === "missing" ? "shorten the Missing shot by two seconds"
        : scenario === "overtrim" ? "shorten the Pour shot by 6 seconds"
        : scenario === "off grid" ? "shorten Pour by 0.01 seconds" : "shorten the Pour shot by two seconds";
      const result = await client.callTool({ name: "editor.timeline.edit.preview", arguments: {
        path: "headed", projectId: before.projectId, sequenceId: scenario === "wrong target" ? "other" : before.timeline.id,
        baseRevision: before.revision, operations: { request,
          protectedRanges: scenario === "protected" ? [{ start: time(6), end: time(7) }] : [] },
      } });
      assert.deepEqual(calls, []);
      const failure = { "literal ambiguity": /AMBIGUOUS.*shot-2/, missing: /TARGET_NOT_FOUND/, overtrim: /INVALID_OPERATION/, complex: /CAPABILITY_UNAVAILABLE/, duplicate: /AMBIGUOUS.*shot-2/, protected: /PROTECTED_RANGE/, unsupported: /UNSUPPORTED_REQUEST/,
        "wrong target": /TARGET_MISMATCH/, "off grid": /FRAME_ALIGNMENT_REQUIRED/ };
      if (scenario !== "approved" && scenario !== "stale" && scenario !== "source drift" && scenario !== "bad readback") {
        assert.match(textFrom(result), failure[scenario]);
        return;
      }
      assert.ok(!result.isError, textFrom(result));
      const preview = JSON.parse(textFrom(result));
      assert.equal(preview.operations[0].duration, 4);
      assert.deepEqual(preview.ripple.duration, { before: time(8), after: time(6) });
      assert.deepEqual(preview.ripple.neighbors, [{ id: "shot-2", name: "Manual rename", before: time(6), after: time(4) }]);
      if (scenario === "stale") current.timeline.clips[1]!.name = "Changed after preview";
      if (scenario === "source drift") current.timeline.clips[1]!.sourceStartTime = time(19);
      const executed = await client.callTool({ name: "editor.timeline.edit.execute",
        arguments: { path: "headed", previewToken: preview.previewToken } });
      if (scenario === "bad readback") {
        assert.equal(executed.isError, true);
        assert.match(textFrom(executed), /READBACK_FAILED/);
        assert.deepEqual(calls, ["trim", "undo"]);
        assert.equal(canonicalSnapshotDigest(await runtime.inspectProject()), canonicalSnapshotDigest(before));
        return;
      }
      if (scenario !== "approved") {
        assert.match(textFrom(executed), /STALE_CONTEXT/);
        assert.deepEqual(calls, []);
        return;
      }
      assert.ok(!executed.isError, textFrom(executed));
      const transaction = JSON.parse(textFrom(executed));
      assert.equal(transaction.status, "VERIFIED");
      assert.equal(transaction.after.timeline.duration, 6);
      assert.deepEqual(transaction.after.timeline.clips.map((c: ProjectSnapshot["timeline"]["clips"][number]) =>
        [c.name, c.start, c.duration, c.sourceStartTime]), [["Pour", 0, 4, time(3)], ["Manual rename", 4, 2, time(17)]]);
      const undo = await client.callTool({ name: "edit.undo", arguments: { transactionId: transaction.id } });
      assert.ok(!undo.isError, textFrom(undo));
      const restored = JSON.parse(textFrom(undo));
      assert.equal(canonicalSnapshotDigest(restored), canonicalSnapshotDigest(before));
      assert.deepEqual(calls, ["trim", "undo"]);
    } finally {
      await client.close();
      await server.close();
    }
  });
}
test("unguarded native Undo errors prohibit replay and require fresh approval", async () => {
  let errorCode = "";
  const nativeEditor = {
    capabilities: () => ({}),
    undo: async () => { throw new Error(`${errorCode}: native operation needs recovery`); },
  } as unknown as NativeFinalCutEditor;
  const { client, server } = await connect(createRuntime([]), { nativeEditor });
  try {
    for (const code of [
      "FINAL_CUT_NATIVE_UNDO_UNCERTAIN", "FINAL_CUT_NATIVE_UNDO_OUTCOME_UNCERTAIN", "FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED",
    ]) {
      errorCode = code;
      const result = await client.callTool({ name: "editor.native.undo", arguments: { operationId: "undo-test" } });
      assert.equal(result.isError, true);
      assert.equal(textFrom(result).split(":")[0], code);
      assert.deepEqual(result._meta?.["framekit/recovery"], {
        outcome: "uncertain", retry: "never", nextReadOnlyTool: "editor.inspect", requiresFreshApproval: true,
      });
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("approved publish preflight runs before reservation and respects retained operations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-readiness-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="p" name="Project"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
  const artifactPath = join(directory, "edit.fcpxml");
  await writeFile(artifactPath, source);
  const publisher = new FinalCutProjectPublisher({ enabled: true, sourcePath: artifactPath });
  const job = await publisher.preparePublish({ sourceTransactionId: "txn", artifactPath,
    artifactDigest: createHash("sha256").update(source).digest("hex") });
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  let checks = 0;
  const { client, server } = await connect(createRuntime([]), {
    canonicalRecovery: guard, projectPublisher: publisher,
    publishPreflight: async (id: string) => {
      checks++;
      assert.equal(id, job.jobId);
      await guard.assertClear();
      throw new Error("FINAL_CUT_PUBLISH_STATE_UNAVAILABLE: no timeline provider");
    },
  });
  try {
    const execute = () => client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    const prepared = await client.callTool({ name: "artifact.publish.status", arguments: { jobId: job.jobId } });
    assert.equal(JSON.parse(textFrom(prepared)).nextAction, "confirm");
    assert.equal(prepared._meta?.["framekit/delivery"], undefined);
    const refusal = await execute();
    assert.match(textFrom(refusal), /FINAL_CUT_PUBLISH_STATE_UNAVAILABLE/);
    assert.deepEqual(refusal._meta?.["framekit/delivery"], {
      phase: "preflight", dispatchCertainty: "not-sent", nextAction: "correct-and-reapprove",
      retryScope: "same-job-after-gates", verificationRequired: false, jobId: job.jobId,
    });
    assert.equal(checks, 1);
    await guard.assertClear();
    assert.equal(publisher.getPublishJob(job.jobId).state, "awaiting-confirmation");
    const held = await guard.beginNative("native.publish.direct");
    const retained = await execute();
    assert.match(textFrom(retained), /FINAL_CUT_CANONICAL_RECOVERY_REQUIRED/);
    assert.equal(deliveryMetadata(retained)?.nextAction, "inspect");
    assert.equal(checks, 1);
    await held.release();
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("guided native progress requires matching semantic readback and never repeats dispatch", async () => {
  const target = { kind: "editor.project", projectId: "p", sequenceId: "s", projectName: "Cut" };
  const sourceTransactionId = "headless-rough-cut:fixture";
  const digest = "a".repeat(64);
  const semanticReadback = { verified: true, expectedDigest: digest, observedDigest: digest, checked: FINAL_CUT_PUBLISH_READBACK_CHECKS };
  const job = { jobId: "job-1", sourceTransactionId, state: "verification-pending", nextAction: "confirm-verification",
    sourcePath: "/fixture.fcpxml", targetLibraryPath: "/fixture.fcpbundle", createdTarget: target,
    result: { verified: true, sourceTransactionId, createdTarget: target, semanticReadback,
      sourcePath: "/fixture.fcpxml", targetLibraryPath: "/fixture.fcpbundle", sourceMediaIntegrity: { unchanged: true } } };
  let attempts = 0;
  let imports = 0;
  const projectPublisher = {
    isAvailable: () => false,
    loadPublishJob: async () => job,
    executePublishJob: async (id: string, confirm: boolean, verify: boolean) => {
      assert.equal(id, job.jobId);
      assert.equal(confirm, true);
      if (++attempts === 1) return { jobId: id, sourceTransactionId, state: "awaiting-final-cut",
        nextAction: "retry", retryable: true, reconciliation: { outcome: "pre-dispatch-rejected" }, error: { message: "Start Final Cut Pro" } };
      if (!verify) imports++;
      return job;
    },
  } as unknown as FinalCutProjectPublisher;
  const { client, server } = await connect(createRuntime([]), { projectPublisher });
  const status = () => client.callTool({ name: "artifact.publish.status", arguments: { jobId: job.jobId } });
  try {
    const blocked = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.execute",
      arguments: { jobId: job.jobId, confirm: true } })));
    assert.equal(blocked.next.tool, "artifact.publish.execute");
    assert.deepEqual(blocked.next.arguments, { jobId: job.jobId });
    assert.match(blocked.next.instruction, /Final Cut Pro.*explicit approval/);
    assert.equal((await client.callTool({ name: blocked.next.tool, arguments: blocked.next.arguments })).isError, true);
    assert.equal(attempts, 1);
    const pending = JSON.parse(textFrom(await client.callTool({ name: blocked.next.tool,
      arguments: { ...blocked.next.arguments, confirm: true } })));
    assert.deepEqual(JSON.parse(textFrom(await status())).next, pending.next);
    const verification = await client.callTool({ name: pending.next.tool,
      arguments: { ...pending.next.arguments, confirm: true, confirmVerification: true } });
    assert.equal(verification.isError ?? false, false);
    assert.equal(attempts, 3);
    assert.equal(imports, 1);
    assert.deepEqual(pending.next.arguments, { jobId: job.jobId });
    assert.match(pending.next.instruction, /confirmVerification/);
    assert.equal(pending.nativeVerified, false);
    job.nextAction = "inspect";
    const retained = JSON.parse(textFrom(await status()));
    assert.equal(retained.nativeVerified, false);
    assert.equal(retained.next.tool, "editor.native.recovery.evidence.inspect");
    assert.deepEqual(retained.next.arguments, {});
    assert.match(retained.next.instruction, /retain the reservation/i);
    job.state = "verified";
    job.nextAction = "none";
    assert.equal(JSON.parse(textFrom(await status())).nativeVerified, true);
    semanticReadback.observedDigest = "b".repeat(64);
    assert.equal((await status()).isError, true);
    semanticReadback.observedDigest = digest;
    job.result.createdTarget = { ...target, projectId: "wrong" };
    assert.equal((await status()).isError, true);
  } finally { await client.close(); await server.close(); }
});

test("publish restart correlates the guarded attempt without authorizing recovery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-publish-correlated-"));
  const source = '<fcpxml version="1.11"><library><event><project uid="p" name="Project"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
  const sourcePath = join(directory, "source.fcpxml");
  const publishJobsDirectory = join(directory, "jobs");
  await writeFile(sourcePath, source);
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const publisher = new FinalCutProjectPublisher({
    enabled: true, sourcePath, publishJobsDirectory,
    executor: async () => "sent",
    liveState: async () => ({ project: { id: "old-project", name: "Existing" },
  sequence: { id: "old-sequence", name: "Existing", startTime: { value: "0", timescale: "1" },
    duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } }, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }),
    targetBinding: async () => { throw new Error("no verification authorized"); },
    readCanonicalSnapshot: async () => { throw new Error("no verification authorized"); },
  });
  // The fixture sender has no headed editor dependency.
  publisher.executionMode = () => "background-capable";
  const job = await publisher.preparePublish({ sourceTransactionId: "txn", artifactPath: sourcePath,
    artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath: join(directory, "New.fcpbundle") });
  const { client, server } = await connect(createRuntime([]), { canonicalRecovery: guard, projectPublisher: publisher });
  try {
    const result = await client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true } });
    assert.equal(result.isError ?? false, false, textFrom(result));
    const observed = await guard.inspectNativeRecoveryEvidence();
    const stored = new FinalCutProjectPublisher({ publishJobsDirectory }).getPublishJob(job.jobId);
    assert.ok(observed.reservation?.dispatchId);
    assert.equal(stored.reconciliation?.dispatchId, observed.reservation.dispatchId);
    assert.equal(stored.reconciliation?.nativeReservationId, observed.reservation.reservationId);
    assert.equal(stored.reconciliation?.recoveryEligibility, "unavailable");
    await assert.rejects(guard.assertClear(), /RECOVERY_REQUIRED/);
  } finally {
    await client.close(); await server.close(); await rm(directory, { recursive: true, force: true });
  }
});

const automaticImports = ["silent", "automatic-save", "still-frontmost", "lost-at-catalog", "lost-after-open", "changed-xml", "lost-native",
  "lost-at-readback", "lost-native-during-export", "automatic-library-switch", "automatic-project-switch",
  "automatic-ambiguous-switch", "automatic-event-switch", "automatic-library-id-switch"];
for (const outcome of [...automaticImports, "assisted-ambiguous-switch", "assisted-event-switch", "assisted-library-switch", "assisted-project-switch", "receipt-failure", "cleanup-failure", "resumed", "embedded", "lost-on-binding", "lost-during-export", "delayed", "wrong-library", "cancel", "lost-lock", "expired", "lost-while-polling", "changed-before-save", "unexpected"]) {
  const automatic = automaticImports.includes(outcome);
  const identitySwitch = outcome.endsWith("-switch");
  test(`${automatic ? "automatic import" : "assisted save"} verifies one guarded dispatch after ${outcome}`, async t => {
    const directory = await mkdtemp(join(tmpdir(), "framekit-assisted-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const sourcePath = join(directory, "product.fcpxml");
    const targetLibraryPath = join(directory, "Reviewed.fcpbundle");
    let duringExport: { state: string; assisted?: boolean; observedTarget?: unknown } | undefined;
    const receiptFailure = outcome === "receipt-failure" || outcome === "cleanup-failure";
    const resumed = automatic || outcome === "resumed";
    let locked = false;
    const media = join(directory, "clip.mp4");
    await writeFile(media, "clip");
    const source = resumed ? `<fcpxml version="1.11"><resources><asset id="r1" name="clip.mp4" src="file://${media}" duration="1s" hasVideo="1" /></resources><library><event name="Event"><project uid="p" name="Project"><sequence uid="s" name="Main" duration="1s"><spine><asset-clip id="clip" ref="r1" name="clip.mp4" offset="0s" duration="1s" /></spine></sequence></project></event></library></fcpxml>` : '<fcpxml version="1.11"><library><event name="Event"><project uid="p" name="Project"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
    await writeFile(sourcePath, source);
    const proof = { delivery: { mode: "automatic", destination: "final-cut", targetLibraryPath,
      origin: "explicit", eventName: "Event", projectName: "Project", activate: true, verify: true },
      sourceTransactionId: resumed ? "headless-rough-cut:assisted" : "assisted-test",
      artifactPath: sourcePath, artifactDigest: createHash("sha256").update(source).digest("hex"),
      projectId: "local", sequenceId: "cut", canonicalRevision: { id: "r", sequence: 1, timestamp: new Date(0).toISOString() },
      sourceMediaDigests: [{ source: media, sha256: createHash("sha256").update("clip").digest("hex") }], targetLibraryUid: "library" };
    let imports = 0, opens = 0, observations = 0, dialogs = 0, exports = 0;
    const openedTargets: string[] = [];
    let readbackBindings = 0;
    const previousActive = () => !opens || outcome === "still-frontmost";
    const loseLock = () => rm(join(directory, readdirSync(directory).find(name => name.endsWith(".lock"))!));
    async function start() {
      const publisher = new FinalCutProjectPublisher({
        enabled: true, sourcePath, headlessSourceVerifier: async () => proof, publishJobsDirectory: join(directory, "jobs"),
        ...(receiptFailure ? { publishJobDirectory: sourcePath } : {}),
        verificationTimeoutMs: identitySwitch || ["delayed", "lost-while-polling"].includes(outcome) ? 1000 : 0, pollIntervalMs: 1,
        projectOpener: {
          preflight: async () => {}, activate: async () => assert.fail("unexpected activation"),
          completeImport: async (artifact, destination, observeOnly) => {
            assert.equal(await readFile(artifact, "utf8"), source);
            assert.equal(destination, await realpath(directory) + "/Reviewed.fcpbundle");
            if (observeOnly) { observations++; return false; }
            dialogs++;
            if (automatic) {
              if (outcome === "changed-xml") await writeFile(artifact, source + " ");
              return outcome !== "silent";
            }
            if (outcome === "changed-before-save") await rm(join(directory, readdirSync(directory).find(name => name.endsWith(".lock"))!));
            if (outcome === "unexpected") throw new Error("FINAL_CUT_IMPORT_BLOCKED: unrelated sheet");
            return "awaiting-user" as const;
          },
          open: async target => {
            openedTargets.push(target.projectId);
            assert.equal(target.libraryPath, targetLibraryPath);
            assert.equal(target.sequenceId, "new-sequence");
            opens++;
            if (outcome === "lost-after-open") await loseLock();
          },
        },
        liveState: async () => ({
          project: { id: previousActive() ? "before" : "new", name: previousActive() ? "Existing" : "Project" },
          sequence: { id: previousActive() ? "before" : "new-sequence", name: previousActive() ? "Existing" : "Main",
            startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" },
            frameDuration: { value: "1", timescale: "24" } },
          revision: { id: "r", sequence: 1, timestamp: new Date(0).toISOString() },
        }),
        targetBinding: async (_, identity) => {
          assert.equal(identity.eventName, "Event");
          if (outcome === "lost-at-catalog") await loseLock();
          if (outcome === "lost-native") await rm(join(directory, "pending.json"));
          if (opens && (outcome === "lost-on-binding" || outcome === "lost-at-readback")) await loseLock();
          if (outcome === "lost-while-polling" && observations === 1) {
            await rm(join(directory, readdirSync(directory).find(name => name.endsWith(".lock"))!));
            throw new Error("FINAL_CUT_PUBLISH_TARGET_PENDING: delayed");
          }
          if (outcome === "cancel" || observations < 2 && outcome === "delayed") throw new Error("FINAL_CUT_PUBLISH_TARGET_PENDING: absent");
          const switched = identitySwitch && opens && ++readbackBindings === 1;
          if (switched && outcome.endsWith("-ambiguous-switch")) {
            throw new Error("FINAL_CUT_PUBLISH_TARGET_MISMATCH: ambiguous or unexpected imported event or project");
          }
          return { projectId: switched && outcome.endsWith("-project-switch") ? "other" : "new",
            sequenceId: "new-sequence", eventId: switched && outcome.endsWith("-event-switch") ? "other" : "event",
            libraryId: switched && outcome === "automatic-library-id-switch" ? "other" : "library",
            libraryPath: outcome === "wrong-library" || (switched && outcome.endsWith("-library-switch"))
              ? join(directory, "Other.fcpbundle") : targetLibraryPath };
        },
        readCanonicalSnapshot: async () => {
          exports++;
          duringExport = JSON.parse(await readFile(join(directory, "jobs", jobId + ".json"), "utf8")).job;
          if (outcome === "lost-during-export") await loseLock();
          if (outcome === "lost-native-during-export") await rm(join(directory, "pending.json"));
          if (outcome === "cleanup-failure") await writeFile(join(directory, "jobs", jobId + ".json.writing"), "busy");
          return new FcpxmlDocumentAdapter(sourcePath, undefined, { allowMissingImmutableIdsForReadback: true }).readProject();
        },
        documentDelivery: { deliverFcpxml: async () => {
          imports++;
          return { status: "dispatched", route: "background-document-open", attempted: true, imported: false,
            requestedActivates: false, activation: "preserved", ui: "unknown",
            target: { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" } };
        } },
      });
      publisher.executionMode = () => "background-capable";
      const runtime = createRuntime([]);
      const fingerprint = { version: "0.3.4", commit: "a".repeat(40) };
      const inspectEditor = runtime.inspectEditor.bind(runtime);
      runtime.inspectEditor = async args => {
        const result = await inspectEditor(args);
        return { ...result, identity: { ...result.identity, buildFingerprint: fingerprint } };
      };
      const { client, server } = await connect(runtime, {
        processMode: "headed", buildFingerprint: fingerprint,
        inspectConsole: async () => locked ? "locked" as const : "unlocked" as const,
        inspectPublishRecord: outcome === "embedded" ? undefined : (id: string) => readPersistedPublishRecord(join(directory, "jobs"), id),
        headlessProjects: { verifyPublishableRoughCutTransaction: async () => proof } as unknown as import("@framekit/headless-application").HeadlessProjectWorkflow,
        canonicalRecovery: new FileCanonicalRecoveryGuard(join(directory, "pending.json")), projectPublisher: publisher,
      });
      t.after(async () => { await client.close(); await server.close(); });
      return { client, publisher };
    }
    const { client, publisher } = await start();
    const { jobId, handoff } = await publisher.preparePublish({ sourceTransactionId: proof.sourceTransactionId, artifactPath: sourcePath,
      artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath });
    const execute = (session: Client, confirmVerification = false) => session.callTool({
      name: "artifact.publish.execute", arguments: { jobId, confirm: true, confirmVerification },
    });
    const response = await execute(client);
    const first = JSON.parse(textFrom(response));
    assert.equal(imports, 1, JSON.stringify(first));
    if (automatic) {
      const success = outcome === "silent" || outcome === "automatic-save";
      const opened = success || identitySwitch || outcome === "lost-at-readback" || outcome === "lost-native-during-export";
      assert.equal(first.jobId, jobId);
      assert.equal(first.deliveryProgress.mode, "automatic");
      assert.equal(first.deliveryProgress.targetLibraryPath, targetLibraryPath);
      assert.equal(first.assisted, undefined);
      assert.equal(first.state, "verification-pending");
      assert.equal(first.nextAction, opened ? "confirm-verification" : "inspect", JSON.stringify(first));
      assert.equal(first.createdTarget, undefined);
      assert.equal(first.result, undefined);
      assert.deepEqual(openedTargets, opened || outcome === "still-frontmost" || outcome === "lost-after-open" ? ["new"] : []);
      assert.equal(exports, 0);
      const { canonicalRevision, sourceMediaDigests, targetLibraryUid, delivery, ...intent } = proof;
      const resume = { ...intent, jobId, targetLibraryPath, expectedRevision: canonicalRevision };
      const verify = () => client.callTool({ name: "artifact.publish.execute", arguments: {
        jobId, resume, confirm: true, confirmVerification: true } });
      const result = JSON.parse(textFrom(await verify()));
      if (success) {
        assert.equal(result.state, "verified", JSON.stringify(result));
        assert.equal(result.createdTarget.projectId, "new");
        assert.equal(result.createdTarget.sequenceId, "new-sequence");
        assert.equal(result.assisted, undefined);
      } else {
        assert.notEqual(result.state, "verified");
        if (opened) assert.equal(result.nextAction, "inspect", JSON.stringify(result));
      }
      if (identitySwitch) {
        // A later matching catalog entry must not revive a contradicted opening.
        const repeated = JSON.parse(textFrom(await verify()));
        assert.notEqual(repeated.state, "verified");
        const status = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.status", arguments: { jobId } })));
        assert.equal(status.nextAction, "inspect");
      }
      await execute(client);
      assert.deepEqual([imports, dialogs, exports], [1, 1, success || outcome === "lost-native-during-export" ? 1 : 0]);
      if (identitySwitch) assert.deepEqual([readbackBindings, exports], [1, 0]);
      assert.equal(openedTargets.includes("before"), false);
      return;
    }
    if (outcome === "unexpected" || outcome === "changed-before-save") {
      assert.equal(first.nextAction, "inspect");
      assert.equal(first.assistance, undefined);
      assert.equal(opens, 0);
      return;
    }
    if (outcome === "embedded") {
      await execute(client, true);
      assert.equal(opens, 0);
      assert.equal(first.nextAction, "inspect");
      assert.equal(first.assistance, undefined);
      return;
    }
    assert.equal(first.state, "awaiting-user");
    assert.deepEqual(first.assistance.destination, handoff.newLibrary);
    if (resumed) assert.deepEqual(first.handoffEvidence, { import: "dispatched", open: "unverified", readback: "unverified" });
    assert.equal(first.assistance.step, "save-reviewed-library");
    if (resumed) {
      const { canonicalRevision, sourceMediaDigests, targetLibraryUid, delivery, ...intent } = proof;
      const resume = { ...intent, jobId, targetLibraryPath, expectedRevision: canonicalRevision };
      const check = async (c: Client) => JSON.parse(textFrom(await c.callTool({ name: "editor.native.handoff.readiness", arguments: { resume } })));
      const offer = await check(client);
      assert.equal(offer.status, "awaiting-user");
      assert.equal(first.deliveryProgress.mode, "assisted");
      assert.equal(offer.deliveryProgress.mode, "assisted");
      assert.equal(offer.deliveryProgress.targetLibraryPath, targetLibraryPath);
      assert.equal(offer.deliveryProgress.jobId, jobId);
      assert.equal(offer.deliveryGuidance.retryScope, "same-job-open-and-verify");
      assert.deepEqual(offer.next.arguments, { jobId, resume });
      const verify = (args: object) => client.callTool({ name: "artifact.publish.execute", arguments: {
        jobId, resume, confirm: true, confirmVerification: true, ...args } });
      await verify({});
      await execute(client, true);
      const other = (await start()).client;
      const interrupted = await check(other);
      assert.equal(interrupted.deliveryGuidance.nextAction, "inspect");
      assert.equal(interrupted.deliveryProgress.mode, "assisted");
      assert.equal(interrupted.deliveryProgress.state, "blocked");
      assert.equal(interrupted.deliveryProgress.outputs.fcpxml.digest, proof.artifactDigest);
      assert.equal(interrupted.next.arguments.jobId, jobId);
      const consent = { confirmAssistedSave: true };
      await verify({ ...consent, resume: { ...resume, projectId: "another" } });
      locked = true;
      await verify(consent);
      locked = false;
      assert.equal(observations, 0);
      assert.equal(opens, 0);
      const results = await Promise.all([verify(consent), verify(consent)]);
      assert.equal(results.filter(r => JSON.parse(textFrom(r)).state === "verified").length, 1);
      for (const session of [client, (await start()).client]) {
        const historical = await check(session);
        assert.equal(historical.status, "historical");
        assert.equal(historical.receipt.assisted, true);
        assert.equal(historical.deliveryProgress.mode, "assisted");
        assert.equal(historical.deliveryProgress.jobId, jobId);
        assert.deepEqual(historical.receipt.handoffEvidence, { import: "verified", open: "observed", readback: "verified" });
        assert.equal(historical.currentTargetVerified, false);
        assert.equal(historical.assistance, undefined);
        assert.equal(historical.next, undefined);
      }
      await verify(consent);
      assert.deepEqual([imports, dialogs, opens, observations], [1, 1, 1, 1]);
      return;
    }
    assert.equal(first.next.arguments.jobId, jobId);
    assert.match(first.next.instruction, /Never reopen/);
    const inspect = async () => JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.status", arguments: { jobId } })));
    assert.equal((await inspect()).state, "awaiting-user");
    assert.equal(first.nextAction, "confirm-verification");
    assert.equal(deliveryMetadata(response).phase, "dialog");
    if (outcome === "delayed") {
      await assert.rejects(publisher.verifyPublishJob(jobId), /PUBLISH_VERIFICATION_ONLY_UNAVAILABLE/);
      await assert.rejects(publisher.executePublishJob(jobId, true, true), /PUBLISH_ASSISTANCE/);
      await assert.rejects(publisher.verifyAssistedSave(jobId, { dispatchId: "wrong", nativeReservationId: "wrong",
        ownsReservation: async () => false }), /cannot prove assisted import ownership/);
      assert.equal((await inspect()).state, "awaiting-user");
    }
    assert.equal(deliveryMetadata(response).retryScope, "same-job-open-and-verify");
    assert.equal(opens, 0);
    const restarted = (await start()).client;
    const status = JSON.parse(textFrom(await restarted.callTool({ name: "artifact.publish.status", arguments: { jobId } })));
    assert.equal(status.nextAction, "inspect");
    assert.equal(status.assistance, undefined);
    const save = (c: Client) => c.callTool({ name: "artifact.publish.execute", arguments: {
      jobId, confirm: true, confirmVerification: true, confirmAssistedSave: true } });
    for (const attempt of [await save(restarted), await execute(client), await execute(client, true)]) {
      assert.equal(deliveryMetadata(attempt).nextAction, "inspect");
    }
    assert.equal(opens, 0);
    assert.equal(observations, 0);
    if (outcome === "expired") {
      t.mock.method(Date, "now", () => first.assistance.expiresAt + 1);
      assert.equal((await inspect()).nextAction, "inspect");
    }
    if (outcome === "lost-lock") await rm(join(directory, readdirSync(directory).find(name => name.endsWith(".lock"))!));
    if (outcome === "lost-lock") {
      const stale = await inspect();
      assert.equal(stale.nextAction, "inspect");
      assert.equal(stale.assistance, undefined);
    }
    const result = JSON.parse(textFrom(await save(client)));
    if (outcome === "lost-lock" || outcome === "expired") {
      assert.equal(result.deliveryGuidance.nextAction, "inspect");
      assert.deepEqual([observations, opens, exports, imports], [0, 0, 0, 1]);
      return;
    }
    assert.equal(result.assisted, true);
    assert.equal(result.assistance, undefined);
    assert.equal(result.state, outcome === "delayed" ? "verified" : "verification-pending", JSON.stringify(result));
    if (outcome !== "delayed") {
      assert.equal(result.nextAction, "inspect");
      await execute(client, true);
    }
    if (outcome === "lost-while-polling") assert.equal(observations, 1);
    if (receiptFailure) {
      const pending = publisher.getPublishJob(jobId);
      assert.equal(pending.error?.code, "FINAL_CUT_PUBLISH_JOB_PERSISTENCE_FAILED");
      assert.deepEqual([pending.nextAction, pending.retryable, pending.observedTarget], ["status", false, undefined]);
      await rm(join(directory, readdirSync(directory).find(name => name.endsWith(".lock"))!));
      const retry = await publisher.verifyPublishJob(jobId);
      assert.equal(retry.nextAction, "status");
      assert.deepEqual([opens, exports, imports, dialogs], [1, 1, 1, 1]);
      return;
    }
    if (outcome === "lost-on-binding") assert.equal(exports, 0);
    if (outcome === "lost-during-export") {
      assert.equal(exports, 1);
      assert.equal(duringExport?.state, "verification-pending");
      assert.equal(duringExport?.assisted, true);
      assert.equal(duringExport?.observedTarget, undefined);
    }
    if (identitySwitch) assert.deepEqual([readbackBindings, exports], [1, 0]);
    assert.equal(opens, identitySwitch || ["delayed", "lost-on-binding", "lost-during-export"].includes(outcome) ? 1 : 0);
    assert.equal(imports, 1);
    assert.equal(dialogs, 1);
  });
}

for (const scenario of ["unavailable", "delivered", "unopened"]) {
  const acknowledged = scenario !== "unavailable";
  test(`publish guidance survives restart after ${scenario}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "framekit-publish-guidance-"));
    const sourcePath = join(directory, "project.fcpxml");
    const targetLibraryPath = join(directory, "New.fcpbundle");
    const source = '<fcpxml version="1.11"><library><event><project uid="project" name="Project"><sequence uid="sequence" name="Main" /></project></event></library></fcpxml>';
    await writeFile(sourcePath, source);
    let deliveries = 0;
    async function start() {
      const publisher = new FinalCutProjectPublisher({
        enabled: true, sourcePath, publishJobsDirectory: join(directory, "jobs"), verificationTimeoutMs: 0,
        ...(scenario === "unopened" ? { projectOpener: { preflight: async () => {}, activate: async () => {}, open: async () => {} } } : {}),
        liveState: async () => {
          if (!acknowledged || deliveries) throw new Error("active sequence unavailable");
          return {
            project: { id: "before", name: "Existing" },
            sequence: { id: "before", name: "Existing", startTime: { value: "0", timescale: "1" },
              duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
            revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() },
          };
        },
        targetBinding: async () => { throw new Error("project opening failed"); },
        readCanonicalSnapshot: async () => { throw new Error("no active project"); },
        documentDelivery: { deliverFcpxml: async () => {
          deliveries++;
          return { status: "dispatched", route: "background-document-open", attempted: true, imported: false,
            requestedActivates: false, activation: "preserved", ui: "unknown",
            target: { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" } };
        } },
      });
      publisher.executionMode = () => "background-capable";
      const { client, server } = await connect(createRuntime([]), {
        canonicalRecovery: new FileCanonicalRecoveryGuard(join(directory, "pending.json")), projectPublisher: publisher,
      });
      t.after(async () => { await client.close(); await server.close(); });
      return { client, publisher };
    }
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { client, publisher } = await start();
    const { jobId } = await publisher.preparePublish({ sourceTransactionId: "txn-guidance", artifactPath: sourcePath,
      artifactDigest: createHash("sha256").update(source).digest("hex"), targetLibraryPath });
    const execute = (client: Client, confirmVerification = false) => client.callTool({
      name: "artifact.publish.execute", arguments: { jobId, confirm: true, confirmVerification },
    });
    const first = JSON.parse(textFrom(await execute(client)));
    if (acknowledged) assert.equal(first.delivery.status, "dispatched");
    const result = acknowledged ? JSON.parse(textFrom(await execute(client, true))) : first;
    assert.equal(result.state, acknowledged ? "verification-pending" : "awaiting-final-cut");
    if (!acknowledged) assert.equal(result.error.code, "FINAL_CUT_PUBLISH_STATE_UNAVAILABLE");
    const action = scenario === "delivered" ? "confirm-verification" : "inspect";
    assert.equal(result.nextAction, action);
    assert.equal(result.retryable, false);
    for (const owner of [true, false]) {
      const session = owner ? client : (await start()).client;
      const observation = await session.callTool({ name: "artifact.publish.status", arguments: { jobId } });
      const status = JSON.parse(textFrom(observation));
      assert.equal(deliveryMetadata(observation).nextAction, owner ? action : "inspect");
      assert.equal(deliveryMetadata(observation).retryScope, "observation-only");
      const evidence = JSON.parse(textFrom(await session.callTool({ name: "editor.native.recovery.evidence.inspect", arguments: {} })));
      assert.deepEqual(evidence.safeNextActions, ["inspect", "retain-reservation"]);
      assert.equal(evidence.dispatchState, "possibly-dispatched");
      assert.equal(evidence.reservation.reservationId, result.recoveryReservation.reservationId);
      assert.deepEqual(status.recoveryReservation, result.recoveryReservation);
      assert.equal(status.nextAction, owner ? action : "inspect");
      assert.equal(status.retryable, false);
      assert.equal((await execute(session)).isError, true);
      if (!owner) assert.equal((await execute(session, true)).isError, true);
      assert.equal(deliveries, acknowledged ? 1 : 0);
    }
  });
}

function deliveryMetadata(response: Awaited<ReturnType<Client["callTool"]>>) {
  const value = response._meta?.["framekit/delivery"];
  assert.ok(value && typeof value === "object", "missing delivery guidance");
  return value as Record<string, unknown>;
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

for (const scenario of ["disconnect", "cancel", "delayed", "dialog", "opening", "missing"] as const) {
  test(`delivery contract retains one dispatch after ${scenario}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "delivery-"));
    const jobId = "publish-job-delivery";
    let dispatches = 0;
    const started = latch();
    const release = latch();
    const settled = latch();
    const job = { jobId, state: "verification-pending", nextAction: "retry", retryable: true,
      sourceTransactionId: "headless-rough-cut:fixture",
      error: { code: scenario === "dialog" ? "FINAL_CUT_IMPORT_BLOCKED" : "DISCONNECTED", message: "Inspect target" } };
    const projectPublisher = {
      isAvailable: () => false,
      getPublishJob: () => ({ jobId, state: dispatches ? job.state : "awaiting-confirmation" }),
      loadPublishJob: async () => {
        if (scenario === "missing") throw new Error("PUBLISH_JOB_NOT_FOUND: no checkpoint");
        return job;
      },
      executePublishJob: async () => {
        dispatches++;
        started.resolve();
        await release.promise;
        settled.resolve();
        if (scenario === "disconnect") throw new Error("DISCONNECTED: sender lost");
        if (scenario === "delayed" || scenario === "opening") Object.assign(job, {
          delivery: { status: "dispatched" }, handoff: { automaticOpening: scenario === "opening" },
          error: scenario === "opening" ? { code: "FINAL_CUT_PUBLISH_OPEN_TIMEOUT", message: "Inspect target" } : undefined,
        });
        return job;
      },
    } as unknown as FinalCutProjectPublisher;
    const { client, server } = await connect(createRuntime([]), {
      projectPublisher, canonicalRecovery: new FileCanonicalRecoveryGuard(join(dir, "guard.json")),
    });
    t.after(async () => { release.resolve(); await client.close(); await server.close(); await rm(dir, { recursive: true, force: true }); });
    const controller = new AbortController();
    const request = { name: "artifact.publish.execute", arguments: { jobId, confirm: true } };
    const pending = client.callTool(request, undefined, { signal: controller.signal });
    await started.promise;
    const status = () => client.callTool({ name: "artifact.publish.status", arguments: { jobId } });
    if (scenario === "cancel") {
      controller.abort();
      await assert.rejects(pending);
    }
    const invalidStatus = await client.callTool({ name: "artifact.publish.status", arguments: {} });
    assert.equal((invalidStatus._meta?.["framekit/recovery"] as { retry: string }).retry, "after-correction");
    assert.equal(deliveryMetadata(invalidStatus).retryScope, "observation-only");
    const invalid = await client.callTool({ name: request.name, arguments: { jobId, confirm: false } });
    assert.equal(deliveryMetadata(invalid).jobId, jobId);
    assert.equal(deliveryMetadata(invalid).retryScope, "observation-only");
    assert.equal((invalid._meta?.["framekit/recovery"] as { retry: string }).retry, "never");
    const early = await status();
    release.resolve();
    await settled.promise;
    const response = scenario === "cancel" ? undefined : await pending;
    assert.equal(deliveryMetadata(early)?.retryScope, "observation-only");
    const observed = await status();
    const guidance = deliveryMetadata(observed);
    assert.equal(guidance.jobId, jobId);
    assert.equal(guidance.dispatchCertainty, ["opening", "delayed"].includes(scenario) ? "acknowledged" : "unknown");
    assert.equal(guidance.phase, scenario === "dialog" ? "dialog" : scenario === "opening" ? "opening"
      : scenario === "delayed" ? "verification" : "dispatch");
    assert.equal(guidance.retryScope, "observation-only");
    if (scenario === "missing") assert.match(textFrom(observed), /PUBLISH_JOB_NOT_FOUND/);
    else {
      // Text-only v1 client ignores metadata and follows the original job fields.
      const { nextAction, retryable, next } = JSON.parse(textFrom(observed));
      assert.equal(retryable, false);
      assert.equal(nextAction, guidance.nextAction);
      if (scenario === "opening") assert.equal(next.tool, "editor.native.recovery.evidence.inspect");
      if (scenario === "delayed") assert.equal(nextAction, "confirm-verification");
    }
    if (response && scenario !== "missing") assert.equal(deliveryMetadata(response)?.retryScope, "observation-only");
    assert.equal((await client.callTool(request)).isError, true);
    assert.equal(dispatches, 1);
  });
}
