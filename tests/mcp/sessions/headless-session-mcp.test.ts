import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, type McpServerOptions } from "../../../apps/mcp-server/src/server.js";
import { createCanonicalSessionChangeSource } from "../../../apps/mcp-server/src/headless-sessions.js";
import { AgentVideoRuntime, type EditorPort, type TimelineIr } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { FinalCutSqliteInspectionProvider } from "@framekit/final-cut/experimental";
import type { SessionSqliteObservationProvider } from "../../../apps/mcp-server/src/headless-sessions.js";

function timeline(): TimelineIr {
  return {
    schemaVersion: 1,
    project: { id: "project-1", name: "Project" },
    sequence: {
      id: "sequence-1",
      name: "Main",
      durationTime: { value: "300", timescale: "30" },
      frameDuration: { value: "1001", timescale: "24000" },
      occurrences: [{
        id: "occurrence-1",
        name: "Opening",
        startTime: { value: "1001", timescale: "24000" },
        durationTime: { value: "2002", timescale: "24000" },
        sourceStartTime: { value: "1001", timescale: "48000" },
        track: 0,
        role: "video",
        mediaId: "media-1",
      }],
      storyElements: [],
      markers: [],
      captions: [],
    },
    resources: [{ id: "media-1", name: "opening.mov", mediaKind: "video", source: "/media/opening.mov" }],
    revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-15T00:00:00.000Z" },
  };
}

function runtime(): AgentVideoRuntime {
  return new AgentVideoRuntime(new InMemoryEditorAdapter({
    projectId: "fixture-project",
    projectName: "Fixture",
    timelineId: "fixture-sequence",
    timelineName: "Main",
    clips: [],
    media: [],
  }));
}

test("decision caption preview rejects revision-only drift after replanning", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-decision-revision-"));
  const initial = timeline();
  const digest = `sha256:${"a".repeat(64)}`;
  let drift = false;
  const server = createMcpServer(runtime(), { sessionDirectory: directory,
    headlessDecisionPlans: { plan: async () => ({ status: "available", plan: { planDigest: digest,
      decisions: [{ kind: "caption", group: { lines: ["hello"] }, range: { startTime: { value: "0", timescale: "1" }, durationTime: initial.sequence.frameDuration } }] } }) } as never,
    headlessProjects: { selectTitleFont: () => ({}), previewEdit: async () => ({ before: { timeline: initial } }),
      open: async () => ({ timeline: drift ? { ...initial, revision: { ...initial.revision, sequence: initial.revision.sequence + 1 } } : initial }) } as never });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "decision-revision-test", version: "1" });
  await server.connect(serverTransport); await client.connect(clientTransport);
  const args = { projectId: initial.project.id, timelineId: initial.sequence.id, revision: initial.revision, occurrenceId: "occurrence-1", planDigest: digest,
    caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
    music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: 1,
      context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
  try {
    assert.notEqual((await client.callTool({ name: "headless.decision.preview-captions", arguments: args })).isError, true);
    drift = true;
    const rejected = await client.callTool({ name: "headless.decision.preview-captions", arguments: args });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /STALE_DECISION_PLAN/);
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("decision cut semantic mismatch retains committed Undo", async () => {
  const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-cut-readback-"));
  const before = timeline();
  before.sequence.frameDuration = { value: "1", timescale: "1" };
  before.sequence.durationTime = { value: "10", timescale: "1" };
  before.sequence.occurrences[0]!.startTime = { value: "0", timescale: "1" };
  before.sequence.occurrences[0]!.durationTime = { value: "10", timescale: "1" };
  before.sequence.occurrences[0]!.sourceStartTime = { value: "5", timescale: "1" };
  const digest = `sha256:${"a".repeat(64)}`;
  const candidate = { occurrenceId: "occurrence-1", sequenceRange: { start: 2, end: 3, startTime: { value: "2", timescale: "1" }, durationTime: { value: "1", timescale: "1" } },
    sourceRange: { start: 7, end: 8, startTime: { value: "7", timescale: "1" }, durationTime: { value: "1", timescale: "1" } } };
  const plan = { planDigest: digest, decisions: [{ kind: "cut", candidate }] };
  const corrupted = structuredClone(before);
  corrupted.revision = { ...before.revision, id: "committed", sequence: before.revision.sequence + 1 };
  corrupted.sequence.durationTime = { value: "9", timescale: "1" };
  corrupted.sequence.occurrences = [
    { ...structuredClone(before.sequence.occurrences[0]!), durationTime: { value: "2", timescale: "1" } },
    { ...structuredClone(before.sequence.occurrences[0]!), id: `decision-cut-${"a".repeat(16)}-right`, startTime: { value: "2", timescale: "1" }, durationTime: { value: "7", timescale: "1" }, sourceStartTime: { value: "9", timescale: "1" } },
  ];
  let current = before;
  const plans = new HeadlessDecisionPlanService({} as never);
  plans.plan = async () => ({ status: "available", plan } as never);
  plans.withAcceptedPlan = async (_input, _digest, operation) => operation(plan as never, {} as never);
  plans.recheckEvidence = async () => {};
  const preview = { before: { timeline: before }, after: { timeline: before }, command: { operations: [] } };
  const server = createMcpServer(runtime(), { sessionDirectory: directory, headlessDecisionPlans: plans,
    headlessProjects: { open: async () => ({ timeline: current }), previewEdit: async (_id: string, command: unknown) => ({ ...preview, command }),
      previewApprovedEdit: async (_id: string, command: unknown) => ({ ...preview, command, previewToken: "edit-token" }),
      executeApprovedEdit: async () => { current = corrupted; return { before: { timeline: before }, after: { timeline: corrupted }, undoId: "undo-retained" }; } } as never });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cut-readback-test", version: "1" });
  await server.connect(serverTransport); await client.connect(clientTransport);
  const input = { projectId: before.project.id, timelineId: before.sequence.id, revision: before.revision, occurrenceId: "occurrence-1", planDigest: digest, candidateIndex: 0,
    caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
    music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: 1,
      context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
  try {
    const approved = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: input }));
    const response = await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: before.project.id, sequenceId: before.sequence.id, previewToken: approved.previewToken, approved: true } });
    assert.deepEqual(response._meta?.["framekit/recovery"], {
      outcome: "committed-unconfirmed", retry: "never", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: true,
    });
    const result = payload(response);
    assert.equal(result.status, "applied-unverified");
    assert.equal(result.edit.undoId, "undo-retained");
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

function runtimeWithoutIncrementalChanges(): AgentVideoRuntime {
  const adapter = new InMemoryEditorAdapter({
    projectId: "fixture-project",
    projectName: "Fixture",
    timelineId: "fixture-sequence",
    timelineName: "Main",
    clips: [],
    media: [],
  });
  const canonicalReader = new Proxy(adapter, {
    get(target, property) {
      if (property === "readChanges") return undefined;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new AgentVideoRuntime(canonicalReader as unknown as EditorPort);
}

function payload(result: unknown): any {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  assert.equal(content?.[0]?.type, "text");
  return JSON.parse(content?.[0]?.text ?? "null");
}

async function connect(
  sessionDirectory: string,
  sqliteObservationProvider?: SessionSqliteObservationProvider,
  sessionChangeSource?: {
    changesSince(revision: TimelineIr["revision"]): Promise<{
      from: TimelineIr["revision"];
      to: TimelineIr["revision"];
    }>;
  },
  sessionRuntime: AgentVideoRuntime = runtime(),
) {
  const server = createMcpServer(sessionRuntime, {
    sessionDirectory,
    ...(sqliteObservationProvider ? { sqliteObservationProvider } : {}),
    ...(sessionChangeSource ? { sessionChangeSource } : {}),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "headless-session-test", version: "0.1.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

test("creates previews executes and reloads a provider-neutral session", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-mcp-"));
  try {
    const first = await connect(directory);
    const tools = await first.client.listTools();
    for (const name of ["session.create", "session.inspect", "session.edit.preview", "session.edit.execute"]) {
      assert.ok(tools.tools.some((tool) => tool.name === name), `${name} should be discoverable`);
    }

    const created = payload(await first.client.callTool({
      name: "session.create",
      arguments: { sessionId: "session-1", provider: { id: "final-cut", version: "10.7.1" }, base: timeline() },
    }));
    assert.equal(created.sessionId, "session-1");
    assert.equal(created.document.state, "clean");

    const operation = { type: "trim-occurrence", occurrenceId: "occurrence-1", durationTime: { value: "3003", timescale: "24000" } };
    const preview = payload(await first.client.callTool({
      name: "session.edit.preview",
      arguments: { sessionId: "session-1", expectedRevision: timeline().revision, operations: [operation] },
    }));
    assert.equal(preview.after.sequence.occurrences[0].durationTime.value, "1001");
    assert.equal(preview.after.sequence.occurrences[0].durationTime.timescale, "8000");

    const beforeExecute = payload(await first.client.callTool({ name: "session.inspect", arguments: { sessionId: "session-1" } }));
    assert.equal(beforeExecute.document.desired.sequence.occurrences[0].durationTime.value, "2002");

    const executed = payload(await first.client.callTool({
      name: "session.edit.execute",
      arguments: { sessionId: "session-1", expectedRevision: timeline().revision, operations: [operation] },
    }));
    assert.equal(executed.document.state, "dirty");
    assert.equal(executed.document.desired.sequence.occurrences[0].durationTime.value, "1001");
    await first.client.close();
    await first.server.close();

    const second = await connect(directory);
    const restored = payload(await second.client.callTool({ name: "session.inspect", arguments: { sessionId: "session-1" } }));
    assert.equal(restored.document.provider.id, "final-cut");
    assert.equal(restored.document.desired.sequence.occurrences[0].sourceStartTime.timescale, "48000");
    assert.equal(restored.document.desired.sequence.occurrences[0].durationTime.value, "1001");
    await second.client.close();
    await second.server.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refreshes a persisted session after restart from a fresh canonical snapshot", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-restart-refresh-"));
  try {
    const firstRuntime = runtimeWithoutIncrementalChanges();
    const base = timeline();
    base.revision = (await firstRuntime.inspectProject()).revision;
    const first = await connect(directory, undefined, undefined, firstRuntime);
    await first.client.callTool({
      name: "session.create",
      arguments: { sessionId: "session-restart", provider: { id: "final-cut" }, base },
    });
    await first.client.close();
    await first.server.close();

    const secondRuntime = runtimeWithoutIncrementalChanges();
    const second = await connect(
      directory,
      undefined,
      createCanonicalSessionChangeSource(() => secondRuntime.inspectProject()),
      secondRuntime,
    );
    const status = payload(await second.client.callTool({
      name: "session.status",
      arguments: { sessionId: "session-restart" },
    }));
    assert.equal(status.state, "clean");
    assert.equal(status.baseRevision.id, base.revision.id);
    await second.client.close();
    await second.server.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refreshes provider drift before preview and execution", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-provider-drift-"));
  const providerRevision = {
    id: "provider-revision-2",
    sequence: 5,
    timestamp: "2026-09-15T00:02:00.000Z",
  };
  const calls: string[] = [];
  try {
    const connected = await connect(directory, undefined, {
      changesSince: async (revision) => {
        calls.push(revision.id);
        return { from: revision, to: providerRevision };
      },
    });
    await connected.client.callTool({
      name: "session.create",
      arguments: { sessionId: "session-provider-drift", provider: { id: "final-cut" }, base: timeline() },
    });

    const operation = { type: "rename-occurrence", occurrenceId: "occurrence-1", name: "Blocked" };
    const preview = await connected.client.callTool({
      name: "session.edit.preview",
      arguments: { sessionId: "session-provider-drift", operations: [operation] },
    });
    assert.equal(preview.isError, true);
    assert.equal(payload(preview).code, "RECONCILIATION_REQUIRED");

    const stale = payload(await connected.client.callTool({
      name: "session.inspect",
      arguments: { sessionId: "session-provider-drift" },
    }));
    assert.equal(stale.document.state, "possibly_stale");
    assert.equal(stale.document.base.revision.id, timeline().revision.id);
    assert.equal(stale.document.desired.sequence.occurrences[0].name, "Opening");

    const execute = await connected.client.callTool({
      name: "session.edit.execute",
      arguments: { sessionId: "session-provider-drift", operations: [operation] },
    });
    assert.equal(execute.isError, true);
    assert.equal(payload(execute).code, "RECONCILIATION_REQUIRED");

    const providerState = timeline();
    providerState.revision = providerRevision;
    providerState.sequence.occurrences[0]!.gainDb = -6;
    const reconciled = payload(await connected.client.callTool({
      name: "session.reconcile",
      arguments: { sessionId: "session-provider-drift", provider: { id: "final-cut" }, providerState },
    }));
    assert.equal(reconciled.reconciliation.status, "rebased");

    const resumed = payload(await connected.client.callTool({
      name: "session.edit.execute",
      arguments: { sessionId: "session-provider-drift", operations: [operation] },
    }));
    assert.equal(resumed.document.state, "rebased");
    assert.equal(resumed.document.desired.sequence.occurrences[0].name, "Blocked");
    assert.deepEqual(calls, [timeline().revision.id, timeline().revision.id, providerRevision.id]);
    await connected.client.close();
    await connected.server.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves conflicted status during repeated provider refresh", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-conflict-refresh-"));
  const baseRevision = timeline().revision;
  let providerRevision = baseRevision;
  try {
    const connected = await connect(directory, undefined, {
      changesSince: async (revision) => ({ from: revision, to: providerRevision }),
    });
    await connected.client.callTool({
      name: "session.create",
      arguments: { sessionId: "session-conflict-refresh", provider: { id: "final-cut" }, base: timeline() },
    });
    const executed = payload(await connected.client.callTool({
      name: "session.edit.execute",
      arguments: {
        sessionId: "session-conflict-refresh",
        operations: [{ type: "rename-occurrence", occurrenceId: "occurrence-1", name: "Agent rename" }],
      },
    }));
    assert.equal(executed.document.state, "dirty");

    providerRevision = { id: "provider-revision-2", sequence: 5, timestamp: "2026-09-15T00:02:00.000Z" };
    const providerState = timeline();
    providerState.revision = providerRevision;
    providerState.sequence.occurrences[0]!.name = "Provider rename";
    const reconciled = payload(await connected.client.callTool({
      name: "session.reconcile",
      arguments: { sessionId: "session-conflict-refresh", provider: { id: "final-cut" }, providerState },
    }));
    assert.equal(reconciled.reconciliation.status, "conflicted");

    const status = payload(await connected.client.callTool({
      name: "session.status",
      arguments: { sessionId: "session-conflict-refresh" },
    }));
    assert.equal(status.state, "conflicted");
    await connected.client.close();
    await connected.server.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("session observation fails closed without an explicitly supplied provider", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-no-sqlite-"));
  try {
    const connected = await connect(directory);
    const result = await connected.client.callTool({
      name: "session.observe",
      arguments: { sessionId: "missing", sourcePath: "/nonexistent/fixture.fcpevent" },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /FINAL_CUT_SQLITE_INSPECTION_UNAVAILABLE/);
    await connected.client.close();
    await connected.server.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("accepts the experimental SQLite provider and preserves unavailable failures", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-experimental-sqlite-"));
  const sourcePath = "/disposable-fixture/CurrentVersion.fcpevent";
  const provider = new FinalCutSqliteInspectionProvider({
    executor: async () => {
      throw new Error(`fixture unavailable: ${sourcePath}`);
    },
    digest: async () => "a".repeat(64),
  });
  try {
    // This assignment and connect call are checked by pnpm run build, not only tsx.
    const options = { sqliteObservationProvider: provider } satisfies McpServerOptions;
    const connected = await connect(directory, options.sqliteObservationProvider);
    try {
      const result = await connected.client.callTool({
        name: "session.observe",
        arguments: { sessionId: "missing", sourcePath },
      });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result), /FINAL_CUT_SQLITE_INSPECTION_UNAVAILABLE/);
      assert.match(JSON.stringify(result), /\[redacted\]/);
      assert.equal(JSON.stringify(result).includes(sourcePath), false);
    } finally {
      await connected.client.close();
      await connected.server.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("binds read-only SQLite evidence and invalidates only session freshness", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-sqlite-"));
  let digest = "a".repeat(64);
  const sqliteObservationProvider = {
    inspect: async (sourcePath: string) => ({
      status: "partial" as const,
      observation: {
        version: 1 as const,
        backend: "final-cut-sqlite-read-only" as const,
        sourcePath,
        databaseKind: "fcpevent" as const,
        digest,
        schemaVersion: 18,
        userVersion: 0,
        tables: [],
        rowCounts: {},
        collectionTypes: [],
        collectionRows: [],
        metadataRows: [],
        revision: { id: digest, sequence: 1, timestamp: "2026-09-15T00:00:00.000Z" },
        canonical: false as const,
        coverage: {
          complete: false as const,
          projectIdentity: "partial" as const,
          sequenceIdentity: "unknown" as const,
          clipOccurrences: "unknown" as const,
          mediaIdentity: "partial" as const,
          rationalTiming: "unknown" as const,
          roles: "unknown" as const,
          storylineRelationships: "unknown" as const,
          markersCaptions: "unknown" as const,
          revision: "partial" as const,
        },
      },
      issues: [],
    }),
  };
  try {
    const connected = await connect(directory, sqliteObservationProvider);
    await connected.client.callTool({
      name: "session.create",
      arguments: { sessionId: "session-observed", provider: { id: "final-cut" }, base: timeline() },
    });
    const first = payload(await connected.client.callTool({
      name: "session.observe",
      arguments: { sessionId: "session-observed", sourcePath: "/private/library/CurrentVersion.fcpevent" },
    }));
    assert.equal(first.observation.canonical, false);
    assert.equal(first.observation.digest, digest);
    assert.equal(first.observation.sourcePath, undefined);
    assert.equal(first.change, "observed");
    assert.equal(first.document.state, "clean");

    const unchanged = payload(await connected.client.callTool({
      name: "session.observe",
      arguments: { sessionId: "session-observed", sourcePath: "/private/library/CurrentVersion.fcpevent" },
    }));
    assert.equal(unchanged.change, "unchanged");
    assert.equal(unchanged.document.state, "clean");

    digest = "b".repeat(64);
    const changed = payload(await connected.client.callTool({
      name: "session.observe",
      arguments: { sessionId: "session-observed", sourcePath: "/private/library/CurrentVersion.fcpevent" },
    }));
    assert.equal(changed.change, "changed");
    assert.equal(changed.document.state, "possibly_stale");
    assert.equal(changed.document.desired.sequence.occurrences[0].name, "Opening");

    const status = payload(await connected.client.callTool({ name: "session.status", arguments: { sessionId: "session-observed" } }));
    assert.equal(status.readyToMaterialize, false);
    assert.equal(status.observation.canonical, false);
    await connected.client.close();
    await connected.server.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("fails closed on stale revisions and provider mismatch before reconciliation", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-session-reconcile-"));
  try {
    const connected = await connect(directory);
    await connected.client.callTool({
      name: "session.create",
      arguments: { sessionId: "session-safe", provider: { id: "final-cut" }, base: timeline() },
    });

    const stale = await connected.client.callTool({
      name: "session.edit.execute",
      arguments: {
        sessionId: "session-safe",
        expectedRevision: { id: "wrong", sequence: 99, timestamp: "2026-09-15T00:00:00.000Z" },
        operations: [{ type: "rename-occurrence", occurrenceId: "occurrence-1", name: "Unsafe" }],
      },
    });
    assert.equal(stale.isError, true);
    assert.equal(payload(stale).code, "STALE_CONTEXT");
    assert.deepEqual(stale._meta?.["framekit/recovery"], {
      outcome: "stale-context", retry: "after-reinspection", nextReadOnlyTool: "session.inspect", requiresFreshApproval: true,
    });

    const providerMismatch = await connected.client.callTool({
      name: "session.reconcile",
      arguments: { sessionId: "session-safe", provider: { id: "resolve" }, providerState: timeline() },
    });
    assert.equal(providerMismatch.isError, true);
    assert.equal(payload(providerMismatch).code, "SESSION_PROVIDER_MISMATCH");

    const providerState = timeline();
    providerState.sequence.occurrences[0]!.gainDb = -6;
    providerState.revision = { id: "revision-2", sequence: 5, timestamp: "2026-09-15T00:02:00.000Z" };
    const reconciled = payload(await connected.client.callTool({
      name: "session.reconcile",
      arguments: { sessionId: "session-safe", provider: { id: "final-cut" }, providerState },
    }));
    assert.equal(reconciled.reconciliation.status, "rebased");
    assert.equal(reconciled.document.state, "rebased");
    assert.equal(reconciled.document.desired.sequence.occurrences[0].gainDb, -6);

    const status = payload(await connected.client.callTool({ name: "session.status", arguments: { sessionId: "session-safe" } }));
    assert.equal(status.state, "rebased");
    assert.equal(status.provider.id, "final-cut");
    await connected.client.close();
    await connected.server.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("analysis pin rejects a configured provider changed while publishing evidence", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { InMemorySemanticMediaIndexStore, InMemoryAnalysisArtifactStore } = await import("@framekit/runtime");
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-pin-provider-"));
  const path = join(directory, "media.mov");
  const bytes = Buffer.from("source bytes"); await writeFile(path, bytes);
  const sourceDigest = createHash("sha256").update(bytes).digest("hex");
  const source = { mediaId: "media-1", source: path, sourceDigest, mediaKind: "video" as const };
  const provider = { id: "speech", provider: "fixture", version: "1", model: "model", configurationDigest: "config" };
  const initial = timeline();
  initial.resources = [{ id: "media-1", name: "media.mov", mediaKind: "video", source: path, sourceKind: "local-file", sourceDigest }];
  const revision = initial.revision;
  const index = new InMemorySemanticMediaIndexStore();
  await index.save({ mediaId: source.mediaId, source: path, sourceIdentity: source, analysisRevision: revision,
    semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
    analysis: [{ capability: "speech", status: "analyzed", provenance: { source, analyzer: provider, ranges: [{ start: 0, end: 10 }] } }],
    speech: { coverageProvenance: "provider", schemaVersion: 1, mediaId: source.mediaId, sourceIdentity: source, revision, provider,
      requestedRange: { start: 0, end: 10 }, observedRange: { start: 0, end: 10 }, sourceTimebase: { value: "1", timescale: "1000" },
      capability: "transcription-plus-vad", words: [{ text: "hello", start: 1, end: 2, confidence: 0.9 }], vadSegments: [{ kind: "speech", start: 1, end: 2 }] } });
  let configured = provider;
  const backing = new InMemoryAnalysisArtifactStore();
  const artifacts = { get: backing.get.bind(backing), put: async (digest: string, data: Uint8Array) => {
    await backing.put(digest, data); configured = { ...provider, model: "changed" };
  } };
  const server = createMcpServer(runtime(), { sessionDirectory: directory,
    headlessProjects: { open: async () => ({ timeline: initial }) } as never,
    analysisEvidence: { index, artifacts, currentProvider: () => configured } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "provider-race-test", version: "1" });
  try {
    await server.connect(serverTransport); await client.connect(clientTransport);
    const result = await client.callTool({ name: "headless.analysis.pin", arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id,
      expectedRevision: revision, mediaId: source.mediaId, kind: "speech", range: { start: 1, end: 4 } } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /ANALYSIS_STALE_PROVIDER/);
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("analysis pin rejects index changes while publishing evidence", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { InMemorySemanticMediaIndexStore, InMemoryAnalysisArtifactStore } = await import("@framekit/runtime");
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-pin-index-"));
  const path = join(directory, "media.mov");
  const bytes = Buffer.from("source bytes"); await writeFile(path, bytes);
  const sourceDigest = createHash("sha256").update(bytes).digest("hex");
  const source = { mediaId: "media-1", source: path, sourceDigest, mediaKind: "video" as const };
  const provider = { id: "speech", provider: "fixture", version: "1", model: "model", configurationDigest: "config" };
  const initial = timeline();
  initial.resources = [{ id: source.mediaId, name: "media.mov", mediaKind: "video", source: path, sourceKind: "local-file", sourceDigest }];
  const revision = initial.revision;
  const index = new InMemorySemanticMediaIndexStore();
  const record = { mediaId: source.mediaId, source: path, sourceIdentity: source, analysisRevision: revision,
    semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
    analysis: [{ capability: "speech" as const, status: "analyzed" as const, provenance: { source, analyzer: provider, ranges: [{ start: 0, end: 10 }] } }],
    speech: { coverageProvenance: "provider" as const, schemaVersion: 1 as const, mediaId: source.mediaId, sourceIdentity: source, revision, provider,
      requestedRange: { start: 0, end: 10 }, observedRange: { start: 0, end: 10 }, sourceTimebase: { value: "1", timescale: "1000" },
      capability: "transcription-plus-vad" as const, words: [{ text: "hello", start: 1, end: 2, confidence: 0.9 }], vadSegments: [{ kind: "speech" as const, start: 1, end: 2 }] } };
  await index.save(record);
  let configured = provider; let loads = 0; let driftProvider = false; let driftIndex = true; let driftProject = false; let driftAfterProvider = false; let providerCalls = 0;
  let currentTimeline = initial; let opens = 0; let revisionDriftAt = 0;
  const observedIndex = { list: index.list.bind(index), save: index.save.bind(index), load: async (identity: typeof source) => {
    const loaded = await index.load(identity);
    if (++loads === 3 && driftProvider) configured = { ...provider, model: "changed" };
    if (loads === 3 && driftProject) currentTimeline = { ...initial, project: { ...initial.project, name: "changed" } };
    return loaded;
  } };
  const backing = new InMemoryAnalysisArtifactStore();
  const artifacts = { get: backing.get.bind(backing), put: async (digest: string, data: Uint8Array) => {
    await backing.put(digest, data);
    if (driftIndex) await index.save({ ...record, speech: { ...record.speech, words: [{ ...record.speech.words[0]!, text: "changed" }] } });
  } };
  const server = createMcpServer(runtime(), { sessionDirectory: directory,
    headlessProjects: { open: async () => ({ timeline: ++opens === revisionDriftAt ? { ...initial, revision: { ...revision, sequence: revision.sequence + 1 } } : currentTimeline }) } as never,
    analysisEvidence: { index: observedIndex, artifacts, currentProvider: async () => {
      if (++providerCalls === 3 && driftAfterProvider) currentTimeline = { ...initial, project: { ...initial.project, name: "late change" } };
      return configured;
    } } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "index-race-test", version: "1" });
  try {
    await server.connect(serverTransport); await client.connect(clientTransport);
    const result = await client.callTool({ name: "headless.analysis.pin", arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id,
      expectedRevision: revision, mediaId: source.mediaId, kind: "speech", range: { start: 1, end: 4 } } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /ANALYSIS_STALE/);
    await index.save(record); loads = 0; driftIndex = false; driftProvider = true;
    const providerResult = await client.callTool({ name: "headless.analysis.pin", arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id,
      expectedRevision: revision, mediaId: source.mediaId, kind: "speech", range: { start: 1, end: 4 } } });
    assert.equal(providerResult.isError, true);
    assert.match(JSON.stringify(providerResult), /ANALYSIS_STALE_PROVIDER/);
    loads = 0; driftProvider = false; driftProject = true; configured = provider;
    const projectResult = await client.callTool({ name: "headless.analysis.pin", arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id,
      expectedRevision: revision, mediaId: source.mediaId, kind: "speech", range: { start: 1, end: 4 } } });
    assert.equal(projectResult.isError, true);
    assert.match(JSON.stringify(projectResult), /STALE_CONTEXT/);
    loads = 0; providerCalls = 0; driftProject = false; driftAfterProvider = true; currentTimeline = initial;
    const lateProject = await client.callTool({ name: "headless.analysis.pin", arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id,
      expectedRevision: revision, mediaId: source.mediaId, kind: "speech", range: { start: 1, end: 4 } } });
    assert.equal(lateProject.isError, true); assert.match(JSON.stringify(lateProject), /STALE_CONTEXT/);
    driftAfterProvider = false; currentTimeline = initial;
    for (const checkpoint of [2, 3, 4]) {
      loads = 0; providerCalls = 0; opens = 0; revisionDriftAt = checkpoint;
      const result = await client.callTool({ name: "headless.analysis.pin", arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id,
        expectedRevision: revision, mediaId: source.mediaId, kind: "speech", range: { start: 1, end: 4 } } });
      assert.equal(result.isError, true, `revision drift at checkpoint ${checkpoint}`);
      assert.match(JSON.stringify(result), /STALE_CONTEXT/);
    }
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("headless.edit-json.execute tracks approved edits, preserves continuity, and invalidates on uncertain save", async () => {
  const { createHash } = await import("node:crypto");
  const { HeadlessEditUncertainError } = await import("@framekit/headless-application");
  const { timelineIrDigest } = await import("@framekit/runtime");
  const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-edit-json-evidence-"));
  const hashTimeline = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const briefDigest = "b".repeat(64);
  const decisionDigest = `sha256:${"d".repeat(64)}`;
  const empty: TimelineIr = {
    schemaVersion: 1,
    project: { id: "project-json", name: "Project JSON" },
    sequence: {
      id: "sequence-json",
      name: "Main",
      durationTime: { value: "0", timescale: "1" },
      frameDuration: { value: "1", timescale: "30" },
      occurrences: [],
      storyElements: [],
      markers: [],
      captions: [],
    },
    resources: [{
      id: "media-video",
      name: "clip.mp4",
      mediaKind: "video",
      sourceKind: "local-file",
      source: "/media/clip.mp4",
      sourceDigest: "e".repeat(64),
      metadata: {
        durationTime: { value: "10", timescale: "1" },
        streams: [{
          kind: "video",
          width: 1280,
          height: 720,
          frameRate: { value: "30", timescale: "1" },
          sourceRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
        }],
      },
    }],
    revision: { id: "rev-0", sequence: 0, timestamp: "2026-09-15T00:00:00.000Z" },
  };
  const afterJson: TimelineIr = {
    ...structuredClone(empty),
    sequence: {
      ...structuredClone(empty.sequence),
      durationTime: { value: "10", timescale: "1" },
      occurrences: [{
        id: "clip-1",
        name: "clip-1",
        mediaId: "media-video",
        startTime: { value: "0", timescale: "1" },
        durationTime: { value: "10", timescale: "1" },
        sourceStartTime: { value: "0", timescale: "1" },
        track: 0,
        role: "video",
      }],
    },
    revision: { id: "rev-1", sequence: 1, timestamp: "2026-09-15T00:00:01.000Z" },
  };
  const afterCut: TimelineIr = {
    ...structuredClone(afterJson),
    sequence: {
      ...structuredClone(afterJson.sequence),
      durationTime: { value: "9", timescale: "1" },
      occurrences: [
        { ...structuredClone(afterJson.sequence.occurrences[0]!), durationTime: { value: "2", timescale: "1" } },
        {
          ...structuredClone(afterJson.sequence.occurrences[0]!),
          id: `decision-cut-${"d".repeat(16)}-right`,
          startTime: { value: "2", timescale: "1" },
          durationTime: { value: "7", timescale: "1" },
          sourceStartTime: { value: "3", timescale: "1" },
        },
      ],
    },
    revision: { id: "rev-2", sequence: 2, timestamp: "2026-09-15T00:00:02.000Z" },
  };
  const candidate = {
    occurrenceId: "clip-1",
    sequenceRange: { start: 2, end: 3, startTime: { value: "2", timescale: "1" }, durationTime: { value: "1", timescale: "1" } },
    sourceRange: { start: 2, end: 3, startTime: { value: "2", timescale: "1" }, durationTime: { value: "1", timescale: "1" } },
  };
  const decisionPlan = { planDigest: decisionDigest, decisions: [{ kind: "cut", candidate }] };
  let current = empty;
  let driftBetweenInspectAndPreview = false;
  let throwUncertain = false;
  let capturedApprovedDigests: { baseDigest: string; resultDigest: string } | undefined;
  const renders = new Map<string, any>();
  const plans = new HeadlessDecisionPlanService({} as never);
  plans.plan = async () => ({ status: "available", plan: decisionPlan } as never);
  plans.withAcceptedPlan = async (_input, _digest, operation) => operation(decisionPlan as never, {} as never);
  plans.recheckEvidence = async () => {};
  const bindingFor = (value: TimelineIr) => ({
    projectId: value.project.id,
    sequenceId: value.sequence.id,
    revision: structuredClone(value.revision),
    timelineDigest: hashTimeline(value),
    briefDigest,
  });
  const server = createMcpServer(runtime(), {
    sessionDirectory: directory,
    headlessDecisionPlans: plans,
    headlessBriefs: {
      inspectTimelineCoverage: async () => ({ binding: bindingFor(current) }),
      inspectRender: async ({ renderId }: { renderId: string }) => {
        const record = renders.get(renderId);
        if (!record) return { status: "unavailable" };
        return { status: "incomplete", binding: { ...bindingFor(current), artifactDigest: "f".repeat(64) }, checks: [] };
      },
    } as never,
    headlessProjects: {
      inspect: async () => ({ timeline: current }),
      open: async () => ({ timeline: current }),
      previewEdit: async (_projectId: string, command: any) => {
        const base = driftBetweenInspectAndPreview
          ? { ...structuredClone(current), project: { ...current.project, name: "Drifted" } }
          : current;
        const next = current.revision.sequence === 0 ? afterJson : afterCut;
        return { before: { timeline: base }, after: { timeline: next }, command, warnings: [] };
      },
      previewApprovedEdit: async (_projectId: string, command: any) => ({
        before: { timeline: current },
        after: { timeline: afterCut },
        command,
        previewToken: "edit-token-cut",
        warnings: [],
      }),
      executeEdit: async (_projectId: string, _command: any, _sequenceId: string, approvedDigests?: { baseDigest: string; resultDigest: string }) => {
        capturedApprovedDigests = approvedDigests;
        if (throwUncertain) {
          throw new HeadlessEditUncertainError({
            projectId: empty.project.id,
            sequenceId: empty.sequence.id,
            undoId: "undo-uncertain",
            expectedRevision: afterJson.revision,
            nextAction: "inspect-before-undo",
          });
        }
        const before = current;
        current = afterJson;
        return { committed: true as const, before: { timeline: before }, after: { timeline: afterJson }, undoId: "undo-json-1", warnings: [] };
      },
      executeApprovedEdit: async () => {
        const before = current;
        current = afterCut;
        return { committed: true as const, before: { timeline: before }, after: { timeline: afterCut }, undoId: "undo-cut-2", warnings: [] };
      },
      render: async (projectId: string, sequenceId: string) => {
        const record = {
          renderId: `render-${current.revision.sequence}`,
          projectId,
          sequenceId,
          requestedRevision: structuredClone(current.revision),
          createdAt: "2026-09-15T00:00:03.000Z",
          status: "passed" as const,
          outcome: { plan: { timeline: structuredClone(current) } },
        };
        renders.set(record.renderId, record);
        return record;
      },
      inspectRender: async (renderId: string) => renders.get(renderId),
    } as never,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "edit-json-evidence-test", version: "1" });
  const edit = {
    schemaVersion: 1 as const,
    clips: [{ id: "clip-1", mediaId: "media-video", sourceStartTime: { value: "0", timescale: "1" }, durationTime: { value: "10", timescale: "1" } }],
  };
  const renderParams = { outputPath: join(directory, "out.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } };
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const began = payload(await client.callTool({
      name: "headless.evidence.begin",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, confirmed: true },
    }));
    const preview = payload(await client.callTool({
      name: "headless.edit-json.preview",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, edit },
    }));

    const mismatched = await client.callTool({
      name: "headless.edit-json.execute",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, edit, approved: true, planDigest: "0".repeat(64) },
    });
    assert.equal(mismatched.isError, true);
    assert.match(JSON.stringify(mismatched), /EXTERNAL_EDIT_STALE_PREVIEW/);
    assert.equal(current.revision.sequence, 0);

    driftBetweenInspectAndPreview = true;
    const drifted = await client.callTool({
      name: "headless.edit-json.execute",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, edit, approved: true, planDigest: preview.planDigest },
    });
    driftBetweenInspectAndPreview = false;
    assert.equal(drifted.isError, true);
    assert.match(JSON.stringify(drifted), /EXTERNAL_EDIT_STALE_PREVIEW/);
    assert.equal(current.revision.sequence, 0);

    const executed = payload(await client.callTool({
      name: "headless.edit-json.execute",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, edit, approved: true, planDigest: preview.planDigest },
    }));
    assert.equal(executed.committed, true);
    assert.deepEqual(capturedApprovedDigests, {
      baseDigest: timelineIrDigest(empty),
      resultDigest: timelineIrDigest(afterJson),
    });

    const renderAfterJson = payload(await client.callTool({
      name: "headless.render",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: afterJson.revision, parameters: renderParams },
    }));
    const withoutDecision = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: afterJson.revision, sessionId: began.sessionId, renderId: renderAfterJson.renderId },
    }));
    assert.equal(withoutDecision.status, "unavailable", "edit-json alone still requires a decision-bound edit");

    const cutPreview = payload(await client.callTool({
      name: "headless.decision.approved-preview-cut",
      arguments: {
        projectId: empty.project.id, timelineId: empty.sequence.id, revision: afterJson.revision, occurrenceId: "clip-1",
        planDigest: decisionDigest, candidateIndex: 0,
        caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
        music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: 1, context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } },
      },
    }));
    const cutApplied = payload(await client.callTool({
      name: "headless.decision.approved-execute-cut",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, previewToken: cutPreview.previewToken, approved: true },
    }));
    assert.equal(cutApplied.status, "applied");

    const finalRender = payload(await client.callTool({
      name: "headless.render",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: afterCut.revision, parameters: renderParams },
    }));
    const inspected = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: afterCut.revision, sessionId: began.sessionId, renderId: finalRender.renderId },
    }));
    assert.equal(inspected.status, "observed", JSON.stringify(inspected));
    assert.equal(inspected.steps.length, 2);
    assert.equal(inspected.steps[0].kind, "approved-edit");
    assert.equal(inspected.steps[0].planDigest, preview.planDigest);
    assert.equal(inspected.steps[0].undoId, "undo-json-1");
    assert.equal(inspected.steps[1].kind, "approved-decision");
    assert.equal(inspected.steps[1].planDigest, decisionDigest);

    // Uncertain save during headless.edit-json.execute must invalidate any active evidence session.
    current = empty;
    const uncertainSession = payload(await client.callTool({
      name: "headless.evidence.begin",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, confirmed: true },
    }));
    throwUncertain = true;
    const uncertain = await client.callTool({
      name: "headless.edit-json.execute",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, edit, approved: true, planDigest: preview.planDigest },
    });
    throwUncertain = false;
    assert.equal(uncertain.isError, true);
    assert.match(JSON.stringify(uncertain), /HEADLESS_EDIT_UNCERTAIN/);
    assert.equal(payload(uncertain).recovery.undoId, "undo-uncertain");
    assert.deepEqual(uncertain._meta?.["framekit/recovery"], {
      outcome: "uncertain", retry: "never", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: true,
    });

    // Even if subsequent edits and render run cleanly, the invalidated session must stay unavailable.
    payload(await client.callTool({
      name: "headless.edit-json.execute",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: empty.revision, edit, approved: true, planDigest: preview.planDigest },
    }));
    const cutPreview2 = payload(await client.callTool({
      name: "headless.decision.approved-preview-cut",
      arguments: {
        projectId: empty.project.id, timelineId: empty.sequence.id, revision: afterJson.revision, occurrenceId: "clip-1",
        planDigest: decisionDigest, candidateIndex: 0,
        caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
        music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: 1, context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } },
      },
    }));
    payload(await client.callTool({
      name: "headless.decision.approved-execute-cut",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, previewToken: cutPreview2.previewToken, approved: true },
    }));
    const renderAfterUncertain = payload(await client.callTool({
      name: "headless.render",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: afterCut.revision, parameters: renderParams },
    }));
    const invalidatedInspect = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { projectId: empty.project.id, sequenceId: empty.sequence.id, expectedRevision: afterCut.revision, sessionId: uncertainSession.sessionId, renderId: renderAfterUncertain.renderId },
    }));
    assert.equal(invalidatedInspect.status, "unavailable");
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless.rough-cut.execute declares non-ledger scope and invalidates active evidence sessions", async () => {
  const { createHash } = await import("node:crypto");
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-rough-cut-scope-"));
  const initial = timeline();
  const after = { ...structuredClone(initial), revision: { ...initial.revision, id: "rev-after", sequence: initial.revision.sequence + 1 } };
  const hashTimeline = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const briefDigest = "b".repeat(64);
  const bindingFor = (value: TimelineIr) => ({
    projectId: value.project.id,
    sequenceId: value.sequence.id,
    revision: structuredClone(value.revision),
    timelineDigest: hashTimeline(value),
    briefDigest,
  });
  let current = initial;
  const renderRecord = {
    renderId: "render-rc-1",
    projectId: initial.project.id,
    sequenceId: initial.sequence.id,
    requestedRevision: structuredClone(after.revision),
    createdAt: "2026-09-15T00:00:05.000Z",
    status: "passed" as const,
    outcome: { plan: { timeline: structuredClone(after) } },
  };
  const server = createMcpServer(runtime(), {
    sessionDirectory: directory,
    headlessBriefs: {
      inspectTimelineCoverage: async () => ({ binding: bindingFor(current) }),
      inspectRender: async () => ({ status: "incomplete", binding: { ...bindingFor(current), artifactDigest: "f".repeat(64) }, checks: [] }),
    } as never,
    headlessProjects: {
      executeRoughCut: async () => {
        current = after;
        return {
          committed: true,
          executionId: "rough-cut-1",
          after: { timeline: after },
          render: renderRecord,
        };
      },
      inspectRender: async () => renderRecord,
    } as never,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "rough-cut-scope-test", version: "1" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    const roughCutTool = tools.find((tool) => tool.name === "headless.rough-cut.execute");
    assert.ok(roughCutTool);
    assert.match(roughCutTool.description ?? "", /not.*headless\.evidence/i);

    const began = payload(await client.callTool({
      name: "headless.evidence.begin",
      arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id, expectedRevision: initial.revision, confirmed: true },
    }));
    const executed = payload(await client.callTool({
      name: "headless.rough-cut.execute",
      arguments: {
        projectId: initial.project.id,
        sequenceId: initial.sequence.id,
        plan: {
          planner: { id: "framekit.rough-cut", version: 1 },
          revision: initial.revision,
          query: { query: "speech" },
          shots: [{
            order: 1,
            sourceIdentity: { mediaId: "media-1", source: "/media/opening.mov" },
            range: { start: 0, end: 1 },
            confidence: 1,
            matchedProperties: ["selected"],
            rationale: "test",
          }],
          warnings: [],
        },
        render: { outputPath: join(directory, "out.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
        approved: true,
        planDigest: "a".repeat(64),
      },
    }));
    assert.equal(executed.committed, true);
    assert.equal(executed.sessionEvidence?.tracked, false);
    assert.equal(executed.sessionEvidence?.scope, "rough-cut-execution-record");
    assert.match(executed.sessionEvidence?.notice ?? "", /not.*headless\.evidence/i);

    const inspected = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { projectId: initial.project.id, sequenceId: initial.sequence.id, expectedRevision: after.revision, sessionId: began.sessionId, renderId: renderRecord.renderId },
    }));
    assert.equal(inspected.status, "unavailable");
  } finally {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("stale analysis points to the named headless project", async () => {
  const before = timeline();
  before.resources[0] = { ...before.resources[0]!, sourceKind: "local-file", sourceDigest: "a".repeat(64) };
  const active = runtime();
  active.analyzeSpeechInProject = async () => ({}) as never;
  active.analyzeAudioInProject = async () => ({}) as never;
  let reads = 0;
  const server = createMcpServer(active, {
    activityAnalyzer: { analyze: async () => ({}) as never },
    headlessProjects: { open: async () => ({ timeline: ++reads % 2 === 1 ? before : {
      ...before, revision: { ...before.revision, sequence: before.revision.sequence + 1 },
    } }) } as never,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "headless-analysis-recovery-test", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const activity = await client.callTool({ name: "media.understand", arguments: {
      projectId: before.project.id, mediaId: before.resources[0]!.id, activityOnly: true,
    } });
    assert.match(JSON.stringify(activity), /STALE_CONTEXT/);
    for (const name of ["speech.analyze", "audio.analyze"]) {
      const response = await client.callTool({ name, arguments: { projectId: before.project.id, mediaId: before.resources[0]!.id } });
      assert.equal(payload(response).code, "STALE_CONTEXT");
      assert.deepEqual(response._meta?.["framekit/recovery"], {
        outcome: "stale-context", retry: "after-reinspection", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: false,
      });
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("headless event search pins visual intervals and refuses stale media or provider", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { InMemorySemanticMediaIndexStore, InMemoryAnalysisArtifactStore } = await import("@framekit/runtime");
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-event-"));
  const path = join(directory, "opaque.mov");
  await writeFile(path, "source bytes");
  const sourceDigest = createHash("sha256").update("source bytes").digest("hex");
  const source = { duration: 2, mediaId: "media-1", source: path, sourceDigest, mediaKind: "video" as const };
  const provider = { id: "vision", provider: "fixture", version: "1", model: "model", configurationDigest: "config" };
  const initial = timeline();
  initial.sequence.occurrences = [];
  initial.sequence.frameDuration = { value: "1", timescale: "24" };
  initial.sequence.durationTime = { value: "0", timescale: "1" };
  initial.resources = [{ metadata: { durationTime: { value: "2", timescale: "1" }, streams: [] }, id: source.mediaId, name: "opaque", mediaKind: "video", source: path, sourceKind: "local-file", sourceDigest }];
  const revision = initial.revision;
  const index = new InMemorySemanticMediaIndexStore();
  const range = { start: 0, end: 2 };
  let configured = provider;
  let drift = false; let reads = 0;
  const brief = { theme: "product", durationSeconds: { min: 2, max: 2 }, requiredContent: ["demonstration"], excludedContent: [] as string[], sourceCoverage: [] };
  const record = { brief, digest: "brief", state: "draft" };
  const { activityDigest } = await import("@framekit/runtime");
  let changed = false;
  const server = createMcpServer(runtime(), { sessionDirectory: directory,
    activityAnalyzer: { async analyze(identity) {
      const quiet = [{ start: 0, end: 0.5 }, { start: 1.5, end: 2 }];
      const evidence = { source: identity, provider, coverage: range, frameDuration: { value: "1", timescale: "24" },
        quiet, frozenQuiet: quiet, limitations: changed ? ["updated"] : [] };
      return { ...evidence, digest: activityDigest(evidence) };
    } },
    headlessBriefs: { inspect: async () => ({ record }) } as never,
    headlessProjects: { open: async () => ({ timeline: drift && ++reads === 2 ? { ...initial, revision: { ...revision, sequence: 88 } } : initial }) } as never,
    analysisEvidence: { index, artifacts: new InMemoryAnalysisArtifactStore(), currentProvider: () => configured } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "event-search-test", version: "1" });
  const args = { projectId: initial.project.id, sequenceId: initial.sequence.id, expectedRevision: revision,
    selectRanges: true, mediaIds: [source.mediaId], queries: ["water pouring"], k: 3 };
  const search = async () => payload(await client.callTool({ name: "headless.media.events", arguments: args }));
  try {
    await server.connect(serverTransport); await client.connect(clientTransport);
    assert.equal((await search()).events[0].status, "insufficient-evidence");
    await index.save({ mediaId: source.mediaId, source: path, sourceIdentity: source, analysisRevision: revision,
      semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
      analysis: [{ capability: "visual", status: "analyzed", provenance: { source, analyzer: provider, ranges: [range] } }],
      visual: { coverageProvenance: "provider", sourceIdentity: source, provider, revision, requestedRange: range,
        sampling: { intervalSeconds: 1, framesSampled: 2, maxFrames: 2, observedRange: range, truncated: false, sceneChanges: true },
        sourceTimebase: { value: "1", timescale: "24" }, subjects: [],
        scenes: [{ id: "s", label: "pouring water", start: 0, end: 2, confidence: 0.8 }],
        keyframes: [{ time: 0, source: "frame-a" }, { time: 1, source: "frame-b" }] } });
    const hit = (await search()).events[0].results[0];
    assert.equal(hit.ref.source.sourceDigest, sourceDigest);
    assert.equal(hit.ref.kind, "visual");
    assert.equal(hit.selection.status, "proposed");
    const target = { projectId: initial.project.id, sequenceId: initial.sequence.id, expectedRevision: revision };
    const assemble = async (phrase: string, mode?: string) => payload(await client.callTool({ name: "headless.media.assemble",
      arguments: { ...target, mediaIds: [source.mediaId], events: [{ name: "demonstration", phrases: [phrase], mode }] } }));
    assert.deepEqual((await assemble("dancing")).missing, ["demonstration"]);
    const proposed = await assemble("pouring water");
    assert.equal(proposed.status, "proposed");
    assert.equal(proposed.durationSeconds, 2);
    assert.equal(proposed.plan.shots[0].sourceIdentity.sourceDigest, sourceDigest);
    assert.equal(proposed.plan.query.assembly.evidence[0].visual.artifactDigest, hit.ref.artifactDigest);
    const preview = async () => client.callTool({ name: "headless.rough-cut.preview", arguments: {
      projectId: target.projectId, sequenceId: target.sequenceId, plan: proposed.plan,
      render: { format: "mp4", width: 320, height: 180, frameRate: { value: "24", timescale: "1" }, outputPath: join(directory, "film.mp4") },
    } });
    assert.match(JSON.stringify(await preview()), /BRIEF_NOT_ACCEPTED/);
    proposed.plan.shots[0].range.start = 0.5;
    assert.match(JSON.stringify(await preview()), /STALE_ASSEMBLY/);
    assert.deepEqual([hit.start, hit.end], [0, 2]);
    brief.durationSeconds = { min: 1, max: 1 };
    assert.equal((await assemble("pouring water", "complete")).status, "needs-input");
    assert.equal((await assemble("pouring water", "highlight")).status, "needs-input");
    const bounded = await assemble("pouring water", "between-holds");
    assert.equal(bounded.status, "proposed");
    assert.equal(bounded.plan.shots[0].range.start, 0.5);
    assert.equal(bounded.durationSeconds, 1);
    proposed.plan = bounded.plan;
    assert.match(JSON.stringify(await preview()), /BRIEF_NOT_ACCEPTED/);
    changed = true;
    assert.match(JSON.stringify(await preview()), /STALE_ASSEMBLY/);
    brief.durationSeconds = { min: 2, max: 2 };
    initial.resources[0]!.sourceRange = { start: { value: "1", timescale: "24" }, duration: { value: "2", timescale: "1" } };
    assert.equal((await search()).unavailable[0].reason, "nonzero-resource-origin");
    delete initial.resources[0]!.sourceRange;
    const indexed = (await index.load(source))!;
    await index.save({ ...indexed, visual: { ...indexed.visual!, scenes: [
      { id: "intro", label: "sponsor logo", start: 0, end: 0.25, confidence: 0.9 },
      { id: "s", label: "pouring water", start: 0.25, end: 2, confidence: 0.9 },
    ] } });
    assert.equal((await assemble("pouring water")).status, "proposed");
    brief.excludedContent.push("Logo");
    assert.equal((await assemble("pouring water")).status, "needs-input");
    drift = true;
    assert.equal((await client.callTool({ name: "headless.media.events", arguments: args })).isError, true);
    drift = false;
    configured = { ...provider, model: "new" };
    assert.equal((await search()).events[0].status, "insufficient-evidence");
    configured = provider;
    await writeFile(path, "changed bytes");
    assert.equal((await search()).events[0].status, "insufficient-evidence");
    assert.equal((await client.callTool({ name: "headless.media.events", arguments: { ...args, sequenceId: "stale" } })).isError, true);
  } finally { await client.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});
