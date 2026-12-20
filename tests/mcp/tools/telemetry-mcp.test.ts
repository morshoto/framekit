import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  FileCanonicalRecoveryGuard,
  type FinalCutProjectPublisher,
  type NativeFinalCutEditor,
} from "@framekit/final-cut";
import type { HeadlessProjectWorkflow } from "@framekit/headless-application";
import {
  AgentVideoRuntime,
  InMemoryTelemetryExporter,
  TELEMETRY_POLICY,
  createTelemetry,
  validateOtlpExportPayload,
  type OtlpExportMetricsServiceRequest,
  type TelemetryExporter,
} from "@framekit/runtime";
import {
  FixtureAudioAnalyzer,
  FixtureSpeechAnalyzer,
  InMemoryEditorAdapter,
} from "@framekit/testkit";
import { createMcpServer, type McpServerOptions } from "../../../apps/mcp-server/src/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const mcpMainPath = join(here, "../../../apps/mcp-server/src/main.ts");

function createFixtureRuntime(): AgentVideoRuntime {
  const editor = new InMemoryEditorAdapter({
    projectId: "project-1",
    projectName: "Telemetry Test",
    timelineId: "timeline-1",
    timelineName: "Main",
    clips: [
      { id: "clip-1", mediaId: "media-1", name: "Interview", start: 0, duration: 10, track: 1 },
    ],
    media: [
      {
        mediaId: "media-1",
        source: "interview.wav",
        speech: { words: [{ text: "hello", start: 0, end: 0.4, confidence: 0.99 }] },
        audio: { integratedLufs: -18, truePeakDb: -3, silenceMs: 100 },
      },
    ],
  });
  return new AgentVideoRuntime(editor, {
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    audioAnalyzer: new FixtureAudioAnalyzer(),
  });
}

async function connectMcp(runtime: AgentVideoRuntime, options: McpServerOptions = {}) {
  const server = createMcpServer(runtime, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "telemetry-mcp-test", version: "0.1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    server,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function collectCounterPoints(payloads: readonly OtlpExportMetricsServiceRequest[], metricName: string) {
  const points: Array<{ attributes: Record<string, string>; value: number }> = [];
  for (const payload of payloads) {
    for (const rm of payload.resourceMetrics) {
      for (const sm of rm.scopeMetrics) {
        for (const metric of sm.metrics) {
          if (metric.name !== metricName || !metric.sum) continue;
          for (const dp of metric.sum.dataPoints) {
            const attributes = Object.fromEntries(
              dp.attributes.map((entry) => [entry.key, entry.value.stringValue ?? entry.value.intValue ?? ""]),
            );
            const value = dp.asInt !== undefined ? Number(dp.asInt) : (dp.asDouble ?? 0);
            points.push({ attributes, value });
          }
        }
      }
    }
  }
  return points;
}

function sumMatching(
  points: ReadonlyArray<{ attributes: Record<string, string>; value: number }>,
  expected: Record<string, string>,
): number {
  return points
    .filter((point) => Object.entries(expected).every(([k, v]) => point.attributes[k] === v))
    .reduce((total, point) => total + point.value, 0);
}

test("MCP instrumentation emits registry-conformant metrics for completed, rejected, failed, and uncertain operations", async () => {
  const exporter = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({
    mode: "local",
    exporter,
    exportIntervalMs: 0,
    collectProcessMetrics: false,
    resource: { serviceName: "framekit-mcp", serviceVersion: "0.3.0" },
  });

  let connectionCalls = 0;
  let nativeEditCalls = 0;
  let renderCalls = 0;

  const stubHeadless = {
    previewEdit: async () => ({ previewToken: "preview-1", operations: [] }),
    executeEdit: async () => ({ status: "applied", after: { timeline: { revision: { id: "r2", sequence: 2, timestamp: "2026-12-08T00:00:01Z" } } } }),
    executeApprovedEdit: async () => ({ status: "applied", after: { timeline: { revision: { id: "r3", sequence: 3, timestamp: "2026-12-08T00:00:02Z" } } } }),
    exportFcpxml: async () => ({
      artifact: { path: "/workspace/out.fcpxml", digest: "sha256:abc", bytes: 128, verified: true as const },
      provenance: {},
      coverage: {},
    }),
    render: async () => {
      renderCalls += 1;
      if (renderCalls === 1) {
        return {
          renderId: "render-pass",
          projectId: "p1",
          sequenceId: "s1",
          requestedRevision: { id: "r1", sequence: 1, timestamp: "2026-12-08T00:00:00Z" },
          createdAt: "2026-12-08T00:00:00Z",
          status: "passed" as const,
          outcome: { verification: { passed: true } },
        };
      }
      return {
        renderId: "render-fail",
        projectId: "p1",
        sequenceId: "s1",
        requestedRevision: { id: "r1", sequence: 1, timestamp: "2026-12-08T00:00:00Z" },
        createdAt: "2026-12-08T00:00:00Z",
        status: "failed" as const,
        outcome: { verification: { passed: false } },
      };
    },
    reverifyRender: async (renderId: string) => ({
      renderId,
      status: renderId === "render-pass" ? ("verified" as const) : ("unavailable" as const),
      notice: "point-in-time",
    }),
    executeExternalEdit: async () => {
      throw new Error("APPROVAL_REQUIRED: explicit approval required");
    },
  } as unknown as HeadlessProjectWorkflow;

  const stubNative = {
    capabilities: () => ({ selectionEdit: true }),
    inspect: async () => ({ readiness: { available: true } }),
    edit: async () => {
      nativeEditCalls += 1;
      if (nativeEditCalls === 1) {
        return { operationId: "op-1", undoAvailable: true, verification: { verified: true } };
      }
      throw new Error("FINAL_CUT_NATIVE_UNCERTAIN: post-dispatch readback timed out");
    },
  } as unknown as NativeFinalCutEditor;

  const stubPublisher = {
    isAvailable: () => true,
    executionMode: () => "background-capable" as const,
    executePublishJob: async () => ({
      jobId: "pub-1",
      state: "verification-pending" as const,
      nextAction: "confirm-verification" as const,
      retryable: false,
      executionMode: "background-capable" as const,
    }),
  } as unknown as FinalCutProjectPublisher;

  const runtime = createFixtureRuntime();
  const { client, close } = await connectMcp(runtime, {
    telemetry,
    editorMode: "fixture",
    headlessProjects: stubHeadless,
    nativeEditor: stubNative,
    projectPublisher: stubPublisher,
    connectionStatus: () => {
      connectionCalls += 1;
      if (connectionCalls === 1) {
        return {
          state: "ready",
          editorDetected: true,
          extensionInstalled: true,
          socketPath: null,
          capabilities: null,
        };
      }
      return {
        state: "unavailable",
        editorDetected: false,
        extensionInstalled: true,
        socketPath: null,
        capabilities: null,
        lastError: { code: "FINAL_CUT_SOCKET_UNAVAILABLE", message: "socket missing" },
      };
    },
  });

  try {
    // 1. Completed connection status + failed connection status (non-error transport, unavailable contract),
    // plus direct server.registerTool (editor.inspect) and delegated skill tool (skill.list).
    const statusOk = await client.callTool({ name: "connection.status", arguments: {} });
    assert.equal(statusOk.isError, undefined);
    const statusDown = await client.callTool({ name: "connection.status", arguments: {} });
    assert.equal(statusDown.isError, undefined);
    const inspected = await client.callTool({ name: "editor.inspect", arguments: {} });
    assert.equal(inspected.isError, undefined);
    const skills = await client.callTool({ name: "skill.list", arguments: {} });
    assert.equal(skills.isError, undefined);

    // 2. Analysis completions (speech + audio).
    const speechRes = await client.callTool({ name: "speech.analyze", arguments: { mediaId: "media-1" } });
    assert.equal(speechRes.isError, undefined);
    const audioRes = await client.callTool({ name: "audio.analyze", arguments: { mediaId: "media-1" } });
    assert.equal(audioRes.isError, undefined);

    // 3. Plan lifecycle: generated + executed + rejected approval + accepted approval.
    const previewRes = await client.callTool({
      name: "headless.edit.preview",
      arguments: {
        projectId: "p1",
        sequenceId: "s1",
        expectedRevision: { id: "r1", sequence: 1, timestamp: "2026-12-08T00:00:00Z" },
        operations: [],
      },
    });
    assert.equal(previewRes.isError, undefined);
    const executeRes = await client.callTool({
      name: "headless.edit.execute",
      arguments: {
        projectId: "p1",
        sequenceId: "s1",
        expectedRevision: { id: "r1", sequence: 1, timestamp: "2026-12-08T00:00:00Z" },
        operations: [],
      },
    });
    assert.equal(executeRes.isError, undefined);
    const rejectedApproval = await client.callTool({
      name: "headless.edit.approved-execute",
      arguments: {
        projectId: "p1",
        sequenceId: "s1",
        previewToken: "tok-1",
        approved: false,
      },
    });
    assert.equal(rejectedApproval.isError, true);
    const approvedExecute = await client.callTool({
      name: "headless.edit.approved-execute",
      arguments: {
        projectId: "p1",
        sequenceId: "s1",
        previewToken: "tok-1",
        approved: true,
      },
    });
    assert.equal(approvedExecute.isError, undefined);

    // 4. Invalid input rejection.
    const invalidRes = await client.callTool({ name: "speech.analyze", arguments: {} });
    assert.equal(invalidRes.isError, true);

    const invalidFeedback = await client.callTool({ name: "headless.feedback.preview", arguments: { reason: "private reviewer note" } });
    assert.equal(invalidFeedback.isError, true);

    // 5. FCPXML export verified.
    const fcpxmlRes = await client.callTool({
      name: "headless.fcpxml.export",
      arguments: {
        projectId: "p1",
        sequenceId: "s1",
        expectedRevision: { id: "r1", sequence: 1, timestamp: "2026-12-08T00:00:00Z" },
        outputPath: "/workspace/out.fcpxml",
        target: {
          provider: "final-cut",
          libraryUid: "lib-1",
          eventUid: "ev-1",
          projectUid: "proj-1",
          sequenceUid: "seq-1",
        },
      },
    });
    assert.equal(fcpxmlRes.isError, undefined);

    // 6. Render operations: passed (verified), failed (verification failed), reverify ok, reverify unavailable.
    const renderParams = {
      outputPath: "/workspace/out.mp4",
      format: "mp4",
      width: 1280,
      height: 720,
      frameRate: { value: "30", timescale: "1" },
    };
    const renderOk = await client.callTool({
      name: "headless.render",
      arguments: { projectId: "p1", sequenceId: "s1", parameters: renderParams },
    });
    assert.equal(renderOk.isError, undefined);
    const renderFail = await client.callTool({
      name: "headless.render",
      arguments: { projectId: "p1", sequenceId: "s1", parameters: renderParams },
    });
    assert.equal(renderFail.isError, true);
    await client.callTool({ name: "headless.render.reverify", arguments: { renderId: "render-pass" } });
    await client.callTool({ name: "headless.render.reverify", arguments: { renderId: "render-missing" } });

    // 7. Native operations: verified edit, uncertain edit error, uncertain verification-pending publish.
    const nativeOk = await client.callTool({
      name: "editor.native.edit",
      arguments: { type: "rename-selected-clip", name: "Updated" },
    });
    assert.equal(nativeOk.isError, undefined);
    const nativeUncertain = await client.callTool({
      name: "editor.native.edit",
      arguments: { type: "rename-selected-clip", name: "Uncertain" },
    });
    assert.equal(nativeUncertain.isError, true);
    const publishPending = await client.callTool({
      name: "artifact.publish.execute",
      arguments: { jobId: "pub-1", confirm: true },
    });
    assert.equal(publishPending.isError, undefined);

    await telemetry.flush();
    assert.equal(exporter.payloads.length, 1);
    assert.deepEqual(validateOtlpExportPayload(exporter.payloads[0]!, { mode: "local" }), { valid: true });

    const execPoints = collectCounterPoints(exporter.payloads, "framekit.mcp.tool.executions");
    // Only the denied approval was counted. Feedback bypasses instrumentation, including input rejection.
    assert.equal(sumMatching(execPoints, { tool_family: "headless", outcome: "invalid_input" }), 1);
    assert.doesNotMatch(JSON.stringify(exporter.payloads), /private reviewer note/);
    assert.equal(sumMatching(execPoints, { tool_family: "connection", outcome: "ok", editor_mode: "fixture" }), 1);
    assert.equal(sumMatching(execPoints, { tool_family: "connection", outcome: "unavailable", editor_mode: "fixture" }), 1);
    assert.equal(sumMatching(execPoints, { tool_family: "skill", outcome: "ok", editor_mode: "fixture" }), 1);
    assert.equal(sumMatching(execPoints, { tool_family: "speech", outcome: "invalid_input", editor_mode: "fixture" }), 1);
    assert.equal(sumMatching(execPoints, { tool_family: "headless", outcome: "failed", editor_mode: "fixture" }), 1);
    assert.equal(sumMatching(execPoints, { tool_family: "headless", outcome: "unavailable", editor_mode: "fixture" }), 1);

    const analysisPoints = collectCounterPoints(exporter.payloads, "framekit.analysis.completions");
    assert.equal(sumMatching(analysisPoints, { analysis_kind: "speech", outcome: "ok" }), 1);
    assert.equal(sumMatching(analysisPoints, { analysis_kind: "audio", outcome: "ok" }), 1);

    const planPoints = collectCounterPoints(exporter.payloads, "framekit.plan.lifecycle");
    assert.equal(sumMatching(planPoints, { stage: "generated", outcome: "ok" }), 1);
    assert.equal(sumMatching(planPoints, { stage: "approved", outcome: "rejected" }), 1);
    assert.equal(sumMatching(planPoints, { stage: "approved", outcome: "ok" }), 1);
    assert.equal(sumMatching(planPoints, { stage: "executed", outcome: "ok" }), 2);

    const fcpxmlPoints = collectCounterPoints(exporter.payloads, "framekit.fcpxml.exports");
    assert.equal(sumMatching(fcpxmlPoints, { phase: "attempted", outcome: "ok" }), 1);
    assert.equal(sumMatching(fcpxmlPoints, { phase: "completed", outcome: "ok" }), 1);
    assert.equal(sumMatching(fcpxmlPoints, { phase: "verified", outcome: "ok" }), 1);

    const renderPoints = collectCounterPoints(exporter.payloads, "framekit.render.operations");
    assert.equal(sumMatching(renderPoints, { phase: "attempted", outcome: "ok", backend: "headless" }), 2);
    assert.equal(sumMatching(renderPoints, { phase: "completed", outcome: "ok", backend: "headless" }), 2);
    assert.equal(sumMatching(renderPoints, { phase: "verified", outcome: "ok", backend: "headless" }), 2);
    assert.equal(sumMatching(renderPoints, { phase: "verified", outcome: "failed", backend: "headless" }), 1);
    assert.equal(sumMatching(renderPoints, { phase: "verified", outcome: "unavailable", backend: "headless" }), 1);

    const connFailurePoints = collectCounterPoints(exporter.payloads, "framekit.native.connection.failures");
    assert.equal(sumMatching(connFailurePoints, { reason: "socket_unavailable" }), 1);

    const nativePoints = collectCounterPoints(exporter.payloads, "framekit.native.operations");
    assert.equal(sumMatching(nativePoints, { phase: "attempted", outcome: "ok" }), 2);
    assert.equal(sumMatching(nativePoints, { phase: "attempted", outcome: "uncertain" }), 1);
    assert.equal(sumMatching(nativePoints, { phase: "completed", outcome: "ok" }), 1);
    assert.equal(sumMatching(nativePoints, { phase: "completed", outcome: "uncertain" }), 2);
    assert.equal(sumMatching(nativePoints, { phase: "verified", outcome: "ok" }), 1);
  } finally {
    await close();
    await telemetry.shutdown();
  }
});

test("no-op default sends zero network requests and unavailable or crashing local exporter does not alter tool results", async () => {
  const originalHttpRequest = http.request;
  const originalHttpsRequest = https.request;
  const originalFetch = globalThis.fetch;
  let networkAttempts = 0;

  (http as { request: typeof http.request }).request = ((..._args: unknown[]) => {
    networkAttempts += 1;
    throw new Error("NETWORK_FORBIDDEN");
  }) as typeof http.request;
  (https as { request: typeof https.request }).request = ((..._args: unknown[]) => {
    networkAttempts += 1;
    throw new Error("NETWORK_FORBIDDEN");
  }) as typeof https.request;
  globalThis.fetch = (async () => {
    networkAttempts += 1;
    throw new Error("NETWORK_FORBIDDEN");
  }) as typeof fetch;

  let baselineStatus: unknown;
  let baselineSpeech: unknown;
  let baselineInvalid: unknown;

  try {
    const baseline = await connectMcp(createFixtureRuntime());
    try {
      baselineStatus = await baseline.client.callTool({ name: "connection.status", arguments: {} });
      baselineSpeech = await baseline.client.callTool({ name: "speech.analyze", arguments: { mediaId: "media-1" } });
      baselineInvalid = await baseline.client.callTool({ name: "speech.analyze", arguments: {} });
    } finally {
      await baseline.close();
    }
    assert.equal(networkAttempts, 0);
  } finally {
    (http as { request: typeof http.request }).request = originalHttpRequest;
    (https as { request: typeof https.request }).request = originalHttpsRequest;
    globalThis.fetch = originalFetch;
  }

  // Now run identical calls with a crashing exporter AND an unreachable loopback endpoint.
  const crashingExporter: TelemetryExporter = {
    async export() {
      throw new Error("EXPORTER_FAILURE_MUST_NOT_AFFECT_EDITING");
    },
  };
  const crashingTelemetry = createTelemetry({
    mode: "local",
    exporter: crashingExporter,
    exportIntervalMs: 0,
    collectProcessMetrics: false,
  });
  const withCrashing = await connectMcp(createFixtureRuntime(), { telemetry: crashingTelemetry });
  try {
    assert.deepEqual(await withCrashing.client.callTool({ name: "connection.status", arguments: {} }), baselineStatus);
    assert.deepEqual(await withCrashing.client.callTool({ name: "speech.analyze", arguments: { mediaId: "media-1" } }), baselineSpeech);
    assert.deepEqual(await withCrashing.client.callTool({ name: "speech.analyze", arguments: {} }), baselineInvalid);
    await crashingTelemetry.flush();
    assert.equal(crashingTelemetry.getDiagnostics().exportFailures, 1);
  } finally {
    await withCrashing.close();
    await crashingTelemetry.shutdown();
  }
});

test("sensitive canaries in MCP tool inputs and error messages never appear in exported OTLP payloads or diagnostics", async () => {
  const canaries = [
    "CANARY_PROJ_941_OMEGA",
    "CANARY_MEDIA_941_CLIP",
    "CANARY_PATH_941_EXPORT",
    "CANARY_ERR_941_DETAIL",
  ];
  const receivedBodies: string[] = [];
  const collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      receivedBodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const address = collector.address();
  assert.ok(address && typeof address === "object");

  const telemetry = createTelemetry({
    mode: "local",
    endpoint: `http://127.0.0.1:${address.port}/v1/metrics`,
    exportIntervalMs: 0,
    collectProcessMetrics: false,
    resource: { serviceName: "framekit-mcp", serviceVersion: "0.3.0" },
  });

  const { client, close } = await connectMcp(createFixtureRuntime(), {
    telemetry,
    connectionStatus: () => ({
      state: "unavailable",
      editorDetected: false,
      extensionInstalled: false,
      socketPath: `/workspace/${canaries[2]}.sock`,
      capabilities: null,
      lastError: { code: "FINAL_CUT_SOCKET_UNAVAILABLE", message: `failed near ${canaries[3]}` },
    }),
  });

  try {
    await client.callTool({ name: "connection.status", arguments: {} });
    await client.callTool({
      name: "speech.analyze",
      arguments: { mediaId: canaries[1], projectId: canaries[0] },
    });
    await client.callTool({
      name: "headless.fcpxml.export",
      arguments: {
        projectId: canaries[0],
        sequenceId: "seq-1",
        expectedRevision: { id: "r1", sequence: 1, timestamp: "2026-12-08T00:00:00Z" },
        outputPath: `/workspace/${canaries[2]}.fcpxml`,
        target: {
          provider: "final-cut",
          libraryUid: canaries[0],
          eventUid: "ev-1",
          projectUid: "p-1",
          sequenceUid: "s-1",
        },
      },
    });
    await telemetry.flush();

    assert.equal(receivedBodies.length, 1);
    const parsed = JSON.parse(receivedBodies[0]!) as OtlpExportMetricsServiceRequest;
    assert.deepEqual(validateOtlpExportPayload(parsed, { mode: "local" }), { valid: true });

    const allTelemetryText = `${receivedBodies.join("\n")}\n${JSON.stringify(telemetry.getDiagnostics())}`;
    for (const canary of canaries) {
      assert.equal(allTelemetryText.includes(canary), false, `canary leaked: ${canary}`);
    }
  } finally {
    await close();
    await telemetry.shutdown();
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }
});

test("MCP telemetry overhead stays within agreed p95 latency and RSS memory budgets", async () => {
  const iterations = 150;

  const measure = async (telemetryMode: "off" | "local") => {
    const exporter = new InMemoryTelemetryExporter();
    const telemetry = telemetryMode === "local"
      ? createTelemetry({ mode: "local", exporter, exportIntervalMs: 0, collectProcessMetrics: false })
      : undefined;
    const { client, close } = await connectMcp(createFixtureRuntime(), telemetry ? { telemetry } : {});
    try {
      // Warmup
      for (let i = 0; i < 15; i += 1) {
        await client.callTool({ name: "connection.status", arguments: {} });
      }
      const rssBefore = process.memoryUsage().rss;
      const durationsMs: number[] = [];
      for (let i = 0; i < iterations; i += 1) {
        const started = performance.now();
        await client.callTool({ name: "connection.status", arguments: {} });
        durationsMs.push(performance.now() - started);
      }
      if (telemetry) await telemetry.flush();
      const rssAfter = process.memoryUsage().rss;
      durationsMs.sort((a, b) => a - b);
      const p95Ms = durationsMs[Math.min(durationsMs.length - 1, Math.floor(durationsMs.length * 0.95))]!;
      return { p95Ms, rssDeltaMiB: (rssAfter - rssBefore) / (1024 * 1024) };
    } finally {
      await close();
      await telemetry?.shutdown();
    }
  };

  const baseline = await measure("off");
  const instrumented = await measure("local");
  const addedP95Ms = Math.max(0, instrumented.p95Ms - baseline.p95Ms);

  assert.ok(
    addedP95Ms <= TELEMETRY_POLICY.overheadBudget.maxAddedToolLatencyP95Ms,
    `expected added p95 latency <= ${TELEMETRY_POLICY.overheadBudget.maxAddedToolLatencyP95Ms}ms, got ${addedP95Ms.toFixed(3)}ms (baseline=${baseline.p95Ms.toFixed(3)}ms, local=${instrumented.p95Ms.toFixed(3)}ms)`,
  );
  assert.ok(
    instrumented.rssDeltaMiB <= TELEMETRY_POLICY.overheadBudget.maxResidentMemoryMiB,
    `expected RSS delta <= ${TELEMETRY_POLICY.overheadBudget.maxResidentMemoryMiB} MiB, got ${instrumented.rssDeltaMiB.toFixed(2)} MiB`,
  );
});

test("MCP stdio protocol stays unaffected in local mode with live and unavailable loopback collectors", async () => {
  const received: OtlpExportMetricsServiceRequest[] = [];
  const collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as OtlpExportMetricsServiceRequest);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const address = collector.address();
  assert.ok(address && typeof address === "object");

  const stateDirectory = await mkdtemp(join(os.tmpdir(), "framekit-mcp-telemetry-stdio-"));
  try {
    // 1. Live loopback collector over stdio.
    const liveTransport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", mcpMainPath],
      env: {
        ...process.env,
        FRAMEKIT_STATE_DIR: stateDirectory,
        FRAMEKIT_EDITOR: "fixture",
        FRAMEKIT_AUTO_CONNECT: "0",
        FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
        FRAMEKIT_TELEMETRY_MODE: "local",
        FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}/v1/metrics`,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-telemetry-test", version: "0.1.0" });
    await client.connect(liveTransport);
    const status = await client.callTool({ name: "connection.status", arguments: {} });
    assert.equal(status.isError, undefined);
    const parsedStatus = JSON.parse((status.content as Array<{ text: string }>)[0]!.text) as { state: string };
    assert.equal(parsedStatus.state, "ready");
    await client.close();
    await liveTransport.close();

    // Wait briefly for child shutdown flush to deliver final OTLP batch.
    const deadline = Date.now() + 3000;
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(received.length >= 1, "expected stdio server shutdown to flush OTLP metrics to local collector");
    for (const payload of received) {
      assert.deepEqual(validateOtlpExportPayload(payload, { mode: "local" }), { valid: true });
    }
    const startPoints = collectCounterPoints(received, "framekit.server.starts");
    assert.equal(sumMatching(startPoints, { transport: "stdio", editor_mode: "fixture", install_channel: "source" }), 1);
    const toolPoints = collectCounterPoints(received, "framekit.mcp.tool.executions");
    assert.equal(sumMatching(toolPoints, { tool_family: "connection", outcome: "ok", editor_mode: "fixture" }), 1);
  } finally {
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }

  // 2. Collector is now closed/unavailable: stdio handshake and calls must still succeed cleanly.
  try {
    const unavailableTransport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", mcpMainPath],
      env: {
        ...process.env,
        FRAMEKIT_STATE_DIR: stateDirectory,
        FRAMEKIT_EDITOR: "fixture",
        FRAMEKIT_AUTO_CONNECT: "0",
        FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
        FRAMEKIT_TELEMETRY_MODE: "local",
        FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}/v1/metrics`,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-telemetry-unavailable-test", version: "0.1.0" });
    await client.connect(unavailableTransport);
    const status = await client.callTool({ name: "connection.status", arguments: {} });
    assert.equal(status.isError, undefined);
    const parsedStatus = JSON.parse((status.content as Array<{ text: string }>)[0]!.text) as { state: string };
    assert.equal(parsedStatus.state, "ready");
    await client.close();
    await unavailableTransport.close();
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("telemetry preserves native recovery reservations on uncertain dispatch and records cancelled calls", async () => {
  const tempDir = await mkdtemp(join(os.tmpdir(), "framekit-telemetry-reservation-"));
  const exporter = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({
    mode: "local",
    exporter,
    exportIntervalMs: 0,
    collectProcessMetrics: false,
  });

  try {
    const recoveryGuard = new FileCanonicalRecoveryGuard(join(tempDir, "pending.json"));
    const nativeEditor = {
      capabilities: () => ({ selectionEdit: true }),
      inspect: async () => ({ readiness: { available: true } }),
      edit: async () => {
        throw new Error("FINAL_CUT_NATIVE_UNCERTAIN: dispatched without canonical readback");
      },
      undo: async () => {
        const abortError = new Error("aborted by caller");
        abortError.name = "AbortError";
        throw abortError;
      },
    } as unknown as NativeFinalCutEditor;

    const { client, close } = await connectMcp(createFixtureRuntime(), {
      telemetry,
      editorMode: "final_cut_native",
      nativeEditor,
      canonicalRecovery: recoveryGuard,
    });
    try {
      const uncertain = await client.callTool({
        name: "editor.native.edit",
        arguments: { type: "rename-selected-clip", name: "Clip" },
      });
      assert.equal(uncertain.isError, true);

      // Recovery reservation must remain intact after uncertain native dispatch.
      const inspected = await recoveryGuard.inspectNativeReservation();
      assert.ok(inspected?.reservationId, "telemetry must not clear or alter native reservation");

      // A separate server without reservation verifies cancelled classification.
      const cancelServer = await connectMcp(createFixtureRuntime(), {
        telemetry,
        editorMode: "final_cut_native",
        nativeEditor,
      });
      try {
        const cancelled = await cancelServer.client.callTool({
          name: "editor.native.undo",
          arguments: { operationId: "op-cancel" },
        });
        assert.equal(cancelled.isError, true);
      } finally {
        await cancelServer.close();
      }

      await telemetry.flush();
      assert.equal(exporter.payloads.length, 1);
      assert.deepEqual(validateOtlpExportPayload(exporter.payloads[0]!, { mode: "local" }), { valid: true });

      const nativePoints = collectCounterPoints(exporter.payloads, "framekit.native.operations");
      assert.equal(sumMatching(nativePoints, { phase: "attempted", outcome: "uncertain" }), 1);
      assert.equal(sumMatching(nativePoints, { phase: "completed", outcome: "uncertain" }), 1);
      assert.equal(sumMatching(nativePoints, { phase: "verified", outcome: "ok" }), 0);
      assert.equal(sumMatching(nativePoints, { phase: "attempted", outcome: "cancelled" }), 1);

      const execPoints = collectCounterPoints(exporter.payloads, "framekit.mcp.tool.executions");
      assert.equal(sumMatching(execPoints, { tool_family: "editor", outcome: "cancelled", editor_mode: "final_cut_native" }), 1);
    } finally {
      await close();
    }
  } finally {
    await telemetry.shutdown();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("native telemetry never infers completion for non-terminal session jobs, blocked materializations, or opaque payloads", async () => {
  const exporter = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({
    mode: "local",
    exporter,
    exportIntervalMs: 0,
    collectProcessMetrics: false,
  });

  let cancelCalls = 0;
  let nativeEditCalls = 0;
  const nativeOperationSession = {
    submit: async () => ({
      jobId: "job-1",
      state: "planned",
      accepted: true,
      completed: false,
      verified: false,
    }),
    status: async () => ({
      jobId: "job-1",
      state: "executing",
      accepted: true,
      completed: false,
      verified: false,
    }),
    retry: async () => ({
      jobId: "job-1",
      state: "waiting_for_final_cut",
      accepted: true,
      completed: false,
      verified: false,
    }),
    cancel: async () => {
      cancelCalls += 1;
      if (cancelCalls === 1) {
        return {
          jobId: "job-1",
          state: "executing",
          accepted: true,
          completed: false,
          verified: false,
          cancelRequested: true,
        };
      }
      return {
        jobId: "job-1",
        state: "cancelled",
        accepted: true,
        completed: false,
        verified: false,
        cancelRequested: true,
      };
    },
  } as unknown as NonNullable<McpServerOptions["nativeOperationSession"]>;

  const nativeEditor = {
    capabilities: () => ({ selectionEdit: true }),
    inspect: async () => ({ readiness: { available: true } }),
    edit: async () => {
      nativeEditCalls += 1;
      if (nativeEditCalls === 1) {
        return { operationId: "op-opaque" };
      }
      if (nativeEditCalls === 2) {
        return { status: "blocked", reason: "receiver-busy" };
      }
      return { operationId: "op-done", state: "completed", completed: true, verified: true };
    },
  } as unknown as NativeFinalCutEditor;

  const { client, close } = await connectMcp(createFixtureRuntime(), {
    telemetry,
    editorMode: "final_cut_native",
    nativeOperationSession,
    nativeEditor,
  });

  try {
    const baseRevision = { id: "rev-1", sequence: 1, timestamp: "2026-12-08T00:00:00Z" };
    // 1. Queued/non-terminal session operations: attempted only.
    const submitted = await client.callTool({
      name: "editor.native.operation.submit",
      arguments: {
        operation: "disposable.rename-clip",
        previewToken: "tok-1",
        projectId: "proj-1",
        sequenceId: "seq-1",
        targetIdentity: "clip-1",
        baseRevision,
        idempotencyKey: "key-1",
      },
    });
    assert.equal(submitted.isError, undefined);

    const retried = await client.callTool({
      name: "editor.native.operation.retry",
      arguments: { jobId: "job-1" },
    });
    assert.equal(retried.isError, undefined);

    const cancelPending = await client.callTool({
      name: "editor.native.operation.cancel",
      arguments: { jobId: "job-1" },
    });
    assert.equal(cancelPending.isError, undefined);

    // 2. Terminal cancelled session job: attempted ok + completed cancelled.
    const cancelTerminal = await client.callTool({
      name: "editor.native.operation.cancel",
      arguments: { jobId: "job-1" },
    });
    assert.equal(cancelTerminal.isError, undefined);

    // 3. Opaque payload without explicit terminal status: attempted ok only.
    const opaque = await client.callTool({
      name: "editor.native.edit",
      arguments: { type: "rename-selected-clip", name: "Opaque" },
    });
    assert.equal(opaque.isError, undefined);

    // 4. Blocked payload: attempted unavailable only, tool outcome unavailable.
    const blocked = await client.callTool({
      name: "editor.native.edit",
      arguments: { type: "rename-selected-clip", name: "Blocked" },
    });
    assert.equal(blocked.isError, undefined);

    // 5. Explicit terminal completed + verified payload.
    const terminal = await client.callTool({
      name: "editor.native.edit",
      arguments: { type: "rename-selected-clip", name: "Completed" },
    });
    assert.equal(terminal.isError, undefined);

    await telemetry.flush();
    assert.equal(exporter.payloads.length, 1);
    assert.deepEqual(validateOtlpExportPayload(exporter.payloads[0]!, { mode: "local" }), { valid: true });

    const nativePoints = collectCounterPoints(exporter.payloads, "framekit.native.operations");
    // 6 attempted/ok (submit, retry, cancel-pending, cancel-terminal, opaque, terminal) + 1 attempted/unavailable (blocked)
    assert.equal(sumMatching(nativePoints, { phase: "attempted", outcome: "ok" }), 6);
    assert.equal(sumMatching(nativePoints, { phase: "attempted", outcome: "unavailable" }), 1);
    // Only the explicit terminal completed payload records completed/ok + verified/ok; terminal cancel records completed/cancelled.
    assert.equal(sumMatching(nativePoints, { phase: "completed", outcome: "ok" }), 1);
    assert.equal(sumMatching(nativePoints, { phase: "completed", outcome: "cancelled" }), 1);
    assert.equal(sumMatching(nativePoints, { phase: "verified", outcome: "ok" }), 1);

    const execPoints = collectCounterPoints(exporter.payloads, "framekit.mcp.tool.executions");
    assert.equal(sumMatching(execPoints, { tool_family: "editor", outcome: "unavailable", editor_mode: "final_cut_native" }), 1);
  } finally {
    await close();
    await telemetry.shutdown();
  }
});

test("MCP release selection requires consent, drops stalled production batches and never uses local fallback", async t => {
  const { createTelemetryFromEnv, setTelemetryPreference, decodeProductionTelemetryBatch } = await import("@framekit/runtime");
  const state = await mkdtemp(join(os.tmpdir(), "framekit-test-release-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const env = {
    FRAMEKIT_STATE_DIR: state,
    FRAMEKIT_TELEMETRY_MODE: "production",
    FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: "http://127.0.0.1:4318",
    FRAMEKIT_TELEMETRY_PRODUCTION_ENDPOINT: "https://unapproved.example/v1/metrics",
  };
  const local = new InMemoryTelemetryExporter();
  const options = { exportIntervalMs: 0, maxPendingBatches: 1, exporter: local };
  const sends: { input: string; body: string; signal: AbortSignal }[] = [];
  const release = {
    activated: true,
    endpoint: "https://synthetic.example/v1/metrics",
    send: (async (input, init) => {
      const signal = init!.signal!;
      sends.push({ input: String(input), body: String(init!.body), signal });
      if (sends.length === 1) return new Response(null, { status: 503 });
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }) as typeof fetch,
  };
  const exercise = async (telemetry: ReturnType<typeof createTelemetryFromEnv>) => {
    const session = await connectMcp(createFixtureRuntime(), { telemetry, editorMode: "fixture" });
    try {
      return [
        await session.client.callTool({ name: "connection.status", arguments: {} }),
        await session.client.callTool({ name: "speech.analyze", arguments: { mediaId: "CANARY_MEDIA_946" } }),
      ];
    } finally {
      await session.close();
    }
  };

  assert.equal(createTelemetryFromEnv(env, options, release).mode, "off");
  await setTelemetryPreference(env, "production", "1");
  const shipped = createTelemetryFromEnv(env, options);
  assert.equal(shipped.mode, "off");
  const baseline = await exercise(shipped);
  await shipped.flush();
  assert.equal(sends.length, 0);
  const telemetry = createTelemetryFromEnv(env, options, release);
  t.after(() => telemetry.shutdown());
  assert.equal(telemetry.mode, "production");
  assert.deepEqual(await exercise(telemetry), baseline);
  await telemetry.flush();
  assert.equal(telemetry.getDiagnostics().exportFailures, 1);
  assert.deepEqual(await exercise(telemetry), baseline);
  const stalled = telemetry.flush();
  assert.deepEqual(await exercise(telemetry), baseline);
  await telemetry.flush();
  assert.equal(telemetry.getDiagnostics().droppedBatches, 1);
  await setTelemetryPreference(env, "off");
  await telemetry.flush();
  await stalled;
  assert.equal(sends[1]?.signal.aborted, true);
  await setTelemetryPreference(env, "production", "1");
  assert.deepEqual(await exercise(telemetry), baseline);
  await telemetry.flush();
  assert.equal(sends.length, 2);
  for (const { input, body } of sends) {
    assert.equal(input, release.endpoint);
    assert.ok(decodeProductionTelemetryBatch(body, Date.now()));
    assert.doesNotMatch(body, /CANARY_MEDIA|framekit.process|framekit.qa|service.name|TimeUnixNano/);
  }
  assert.equal(local.payloads.length, 0);
});

test("shipped MCP stdio cannot activate production or fall back to a local socket after opt-in", async t => {
  const { setTelemetryPreference } = await import("@framekit/runtime");
  const { readdir, writeFile } = await import("node:fs/promises");
  const state = await mkdtemp(join(os.tmpdir(), "framekit-shipped-release-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const env = {
    FRAMEKIT_STATE_DIR: state, FRAMEKIT_TELEMETRY_MODE: "production",
    FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: "http://127.0.0.1:4318/v1/metrics",
    FRAMEKIT_TELEMETRY_PRODUCTION_ENDPOINT: "https://unapproved.example/v1/metrics",
    FRAMEKIT_EDITOR: "fixture", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
  };
  await setTelemetryPreference(env, "production", "1");
  const guard = join(state, "network-denial.mjs");
  await writeFile(guard, `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { Socket } from "node:net";
    const deny = () => {
      writeFileSync(join(process.env.FRAMEKIT_STATE_DIR, "unexpected-send"), "1");
      throw new Error("Outbound requests are disabled.");
    };
    globalThis.fetch = deny;
    Socket.prototype.connect = deny;
  `);
  const transport = new StdioClientTransport({
    // Install the guard after tsx opens its own IPC channel and before MCP startup.
    command: process.execPath, args: ["--import", "tsx", "--import", guard, mcpMainPath],
    env: { ...process.env, ...env }, stderr: "pipe",
  });
  const client = new Client({ name: "production-denial", version: "1" });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "connection.status", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).state, "ready");
  } finally {
    await client.close();
    await transport.close();
  }
  assert.ok(!(await readdir(state)).includes("unexpected-send"));
});
