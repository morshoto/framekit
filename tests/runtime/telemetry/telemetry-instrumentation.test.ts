import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import test from "node:test";
import {
  DEFAULT_LOCAL_OTLP_ENDPOINT,
  InMemoryTelemetryExporter,
  LocalOtlpHttpExporter,
  TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS,
  TELEMETRY_METRIC_REGISTRY,
  TELEMETRY_POLICY,
  TELEMETRY_SCHEMA_VERSION,
  createNoopTelemetry,
  createTelemetry,
  createTelemetryFromEnv,
  parseTelemetryConfig,
  validateLocalOtlpEndpoint,
  validateOtlpExportPayload,
  validateTelemetryRecord,
  type OtlpExportMetricsServiceRequest,
  type TelemetryExporter,
} from "@framekit/runtime";

function findMetric(payload: OtlpExportMetricsServiceRequest, name: string) {
  for (const resourceMetric of payload.resourceMetrics) {
    for (const scopeMetric of resourceMetric.scopeMetrics) {
      for (const metric of scopeMetric.metrics) {
        if (metric.name === name) return metric;
      }
    }
  }
  return undefined;
}

function attributeMap(attributes: ReadonlyArray<{ key: string; value: { stringValue?: string; intValue?: string } }>): Record<string, string> {
  return Object.fromEntries(
    attributes.map((entry) => [entry.key, entry.value.stringValue ?? entry.value.intValue ?? ""]),
  );
}

test("parseTelemetryConfig defaults off, enforces loopback-only local mode, and keeps production closed", () => {
  const offConfig = parseTelemetryConfig({});
  assert.equal(offConfig.mode, "off");
  assert.equal(offConfig.endpoint, undefined);

  const productionRequested = parseTelemetryConfig({ FRAMEKIT_TELEMETRY_MODE: "production" });
  assert.equal(productionRequested.mode, "off");
  assert.equal(productionRequested.endpoint, undefined);

  const unknownMode = parseTelemetryConfig({ FRAMEKIT_TELEMETRY_MODE: "staging" });
  assert.equal(unknownMode.mode, "off");

  const localDefault = parseTelemetryConfig({ FRAMEKIT_TELEMETRY_MODE: "local" });
  assert.equal(localDefault.mode, "local");
  assert.equal(localDefault.endpoint, DEFAULT_LOCAL_OTLP_ENDPOINT);
  assert.ok(localDefault.exportTimeoutMs <= TELEMETRY_POLICY.overheadBudget.maxExportTimeoutMs);
  assert.ok(localDefault.maxSeriesPerMetric <= TELEMETRY_POLICY.aggregation.maxSeriesPerMetric);

  const customLoopback = parseTelemetryConfig({
    FRAMEKIT_TELEMETRY_MODE: "local",
    FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: "http://localhost:14318",
  });
  assert.equal(customLoopback.mode, "local");
  assert.equal(customLoopback.endpoint, "http://localhost:14318/v1/metrics");

  const rejectedRemote = parseTelemetryConfig({
    FRAMEKIT_TELEMETRY_MODE: "local",
    FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: "https://telemetry.example.com/v1/metrics",
  });
  assert.equal(rejectedRemote.mode, "off");
  assert.equal(rejectedRemote.endpoint, undefined);
});

test("validateLocalOtlpEndpoint accepts only credential-free HTTP loopback URLs", () => {
  assert.equal(validateLocalOtlpEndpoint("http://127.0.0.1:4318"), "http://127.0.0.1:4318/v1/metrics");
  assert.equal(validateLocalOtlpEndpoint("http://127.0.0.1:4318/v1/metrics"), "http://127.0.0.1:4318/v1/metrics");
  assert.equal(validateLocalOtlpEndpoint("http://localhost:4318/custom"), "http://localhost:4318/custom/v1/metrics");
  assert.equal(validateLocalOtlpEndpoint("http://[::1]:4318/v1/metrics"), "http://[::1]:4318/v1/metrics");

  for (const invalid of [
    "",
    "not-a-url",
    "https://127.0.0.1:4318/v1/metrics",
    "http://0.0.0.0:4318/v1/metrics",
    "http://10.0.0.1:4318/v1/metrics",
    "http://collector.example.com:4318/v1/metrics",
    "http://user:pass@127.0.0.1:4318/v1/metrics",
    "file:///tmp/metrics.json",
  ]) {
    assert.equal(validateLocalOtlpEndpoint(invalid), undefined, invalid);
  }
});

test("no-op mode sends zero network requests even when all recording methods and flush run", async () => {
  const originalHttpRequest = http.request;
  const originalHttpsRequest = https.request;
  const originalFetch = globalThis.fetch;
  let networkAttempts = 0;

  (http as { request: typeof http.request }).request = ((..._args: unknown[]) => {
    networkAttempts += 1;
    throw new Error("NETWORK_FORBIDDEN_IN_OFF_MODE");
  }) as typeof http.request;
  (https as { request: typeof https.request }).request = ((..._args: unknown[]) => {
    networkAttempts += 1;
    throw new Error("NETWORK_FORBIDDEN_IN_OFF_MODE");
  }) as typeof https.request;
  globalThis.fetch = (async () => {
    networkAttempts += 1;
    throw new Error("NETWORK_FORBIDDEN_IN_OFF_MODE");
  }) as typeof fetch;

  try {
    const telemetry = createTelemetryFromEnv({});
    assert.equal(telemetry.mode, "off");
    telemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
    telemetry.recordMcpToolExecution({
      toolName: "connection.status",
      outcome: "ok",
      editorMode: "fixture",
      durationSeconds: 0.015,
    });
    telemetry.recordAnalysisCompletion({ analysisKind: "speech", outcome: "ok" });
    telemetry.recordPlanLifecycle({ stage: "generated", outcome: "ok" });
    telemetry.recordRenderOperation({ phase: "attempted", outcome: "ok", backend: "headless" });
    telemetry.recordFcpxmlExport({ phase: "verified", outcome: "ok" });
    telemetry.recordNativeConnectionFailure({ reason: "socket_unavailable" });
    telemetry.recordNativeOperation({ phase: "completed", outcome: "uncertain" });
    telemetry.recordQaRunDuration({ suite: "unit", outcome: "pass", durationSeconds: 1.2 });
    telemetry.recordQaAssertion({ suite: "unit", outcome: "pass", count: 3 });
    await telemetry.flush();
    await telemetry.shutdown();

    assert.equal(networkAttempts, 0);
    assert.deepEqual(telemetry.getDiagnostics(), {
      mode: "off",
      active: false,
      droppedMetrics: 0,
      droppedBatches: 0,
      exportedBatches: 0,
      exportSuccesses: 0,
      exportFailures: 0,
    });
  } finally {
    (http as { request: typeof http.request }).request = originalHttpRequest;
    (https as { request: typeof https.request }).request = originalHttpsRequest;
    globalThis.fetch = originalFetch;
  }
});

test("local mode exports registry-conformant OTLP metrics with explicit resources and delta temporality", async () => {
  const exporter = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({
    mode: "local",
    exporter,
    exportIntervalMs: 0,
    collectProcessMetrics: true,
    resource: {
      serviceName: "framekit-mcp",
      serviceVersion: "0.3.0",
    },
  });

  telemetry.recordServerStart({ transport: "stdio", editorMode: "headless", installChannel: "source" });
  telemetry.recordMcpToolExecution({
    toolName: "headless.render",
    outcome: "ok",
    editorMode: "headless",
    durationSeconds: 0.125,
  });
  telemetry.recordMcpToolExecution({
    toolName: "headless.render",
    outcome: "ok",
    editorMode: "headless",
    durationSeconds: 0.02,
  });
  telemetry.recordAnalysisCompletion({ analysisKind: "speech", outcome: "ok" });
  telemetry.recordPlanLifecycle({ stage: "generated", outcome: "ok" });
  telemetry.recordPlanLifecycle({ stage: "approved", outcome: "rejected" });
  telemetry.recordPlanLifecycle({ stage: "executed", outcome: "ok" });
  telemetry.recordRenderOperation({ phase: "attempted", outcome: "ok", backend: "headless" });
  telemetry.recordRenderOperation({ phase: "completed", outcome: "ok", backend: "headless" });
  telemetry.recordRenderOperation({ phase: "verified", outcome: "ok", backend: "headless" });
  telemetry.recordFcpxmlExport({ phase: "attempted", outcome: "ok" });
  telemetry.recordFcpxmlExport({ phase: "completed", outcome: "ok" });
  telemetry.recordFcpxmlExport({ phase: "verified", outcome: "ok" });
  telemetry.recordNativeConnectionFailure({ reason: "socket_unavailable" });
  telemetry.recordNativeOperation({ phase: "attempted", outcome: "ok" });
  telemetry.recordNativeOperation({ phase: "completed", outcome: "uncertain" });
  telemetry.recordQaRunDuration({ suite: "contract", outcome: "pass", durationSeconds: 0.42 });
  telemetry.recordQaAssertion({ suite: "contract", outcome: "pass", count: 5 });

  await telemetry.flush();
  assert.equal(exporter.payloads.length, 1);
  const payload = exporter.payloads[0]!;
  assert.deepEqual(validateOtlpExportPayload(payload, { mode: "local" }), { valid: true });

  const resourceAttrs = attributeMap(payload.resourceMetrics[0]!.resource.attributes);
  assert.deepEqual(resourceAttrs, {
    "service.name": "framekit-mcp",
    "service.version": "0.3.0",
    "deployment.environment.name": "local",
    "framekit.telemetry.schema_version": String(TELEMETRY_SCHEMA_VERSION),
  });
  for (const forbidden of TELEMETRY_FORBIDDEN_ATTRIBUTE_KEYS) {
    assert.equal(forbidden in resourceAttrs, false, `resource must not include ${forbidden}`);
  }

  const execMetric = findMetric(payload, "framekit.mcp.tool.executions");
  assert.ok(execMetric?.sum);
  assert.equal(execMetric.sum.aggregationTemporality, 1);
  assert.equal(execMetric.sum.isMonotonic, true);
  assert.equal(execMetric.sum.dataPoints.length, 1);
  assert.equal(execMetric.sum.dataPoints[0]!.asInt, "2");
  assert.deepEqual(attributeMap(execMetric.sum.dataPoints[0]!.attributes), {
    tool_family: "headless",
    outcome: "ok",
    editor_mode: "headless",
  });

  const durationMetric = findMetric(payload, "framekit.mcp.tool.duration");
  assert.ok(durationMetric?.histogram);
  assert.equal(durationMetric.histogram.aggregationTemporality, 1);
  const durationDef = TELEMETRY_METRIC_REGISTRY.metrics.find((m) => m.name === "framekit.mcp.tool.duration")!;
  const durationPoint = durationMetric.histogram.dataPoints[0]!;
  assert.deepEqual(durationPoint.explicitBounds, durationDef.buckets);
  assert.equal(durationPoint.bucketCounts.length, durationDef.buckets!.length + 1);
  assert.equal(durationPoint.count, "2");

  const memoryMetric = findMetric(payload, "framekit.process.memory.usage");
  assert.ok(memoryMetric?.gauge);
  assert.equal(memoryMetric.gauge.dataPoints.length, 4);

  const cpuMetric = findMetric(payload, "framekit.process.cpu.time");
  assert.ok(cpuMetric?.sum);
  assert.equal(cpuMetric.sum.aggregationTemporality, 1);

  // Delta temporality resets counters/histograms across flushes.
  await telemetry.flush();
  assert.equal(exporter.payloads.length, 2);
  const secondExec = findMetric(exporter.payloads[1]!, "framekit.mcp.tool.executions");
  assert.equal(secondExec, undefined, "delta counter with no new events should not re-emit old counts");

  // Spot-check that exported datapoints conform to validateTelemetryRecord.
  const minuteBucket = "2026-12-08T01:30:00Z";
  for (const metric of payload.resourceMetrics[0]!.scopeMetrics[0]!.metrics) {
    const points = metric.sum?.dataPoints ?? metric.histogram?.dataPoints ?? metric.gauge?.dataPoints ?? [];
    for (const point of points) {
      const numericValue = "asInt" in point && point.asInt !== undefined
        ? Number(point.asInt)
        : "asDouble" in point && point.asDouble !== undefined
          ? point.asDouble
          : "sum" in point && typeof point.sum === "number"
            ? point.sum
            : 0;
      const result = validateTelemetryRecord({
        schemaVersion: TELEMETRY_SCHEMA_VERSION,
        metric: metric.name,
        value: numericValue,
        timeBucket: minuteBucket,
        attributes: attributeMap(point.attributes),
      }, { mode: "local" });
      assert.deepEqual(result, { valid: true }, `${metric.name} datapoint must satisfy registry`);
    }
  }

  await telemetry.shutdown();
});

test("sensitive canaries are stripped from tool names, forbidden resource keys, and diagnostics", async () => {
  const canaries = [
    "CANARY_PROJECT_941_ALPHA",
    "CANARY_MEDIA_941_CLIP",
    "CANARY_HOST_941_BOX",
    "CANARY_USER_941_NAME",
    "CANARY_PROMPT_941_TEXT",
    "CANARY_VERSION_941_LONG_UNSAFE_PAYLOAD_STRING_VALUE",
  ];
  const exporter = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({
    mode: "local",
    exporter,
    exportIntervalMs: 0,
    collectProcessMetrics: false,
    resource: {
      serviceName: "framekit-mcp",
      serviceVersion: canaries[5],
      ...({ "host.name": canaries[2], "user.id": canaries[3], prompt: canaries[4] } as Record<string, string>),
    },
  });

  telemetry.recordMcpToolExecution({
    toolName: `/workspace/${canaries[0]}/${canaries[1]}.fcpxml`,
    outcome: "ok",
    editorMode: "fixture",
    durationSeconds: 0.01,
  });
  // Attempt invalid/unbounded attribute value containing canary; must fail closed & drop.
  telemetry.recordAnalysisCompletion({
    analysisKind: canaries[4] as never,
    outcome: "ok",
  });

  await telemetry.flush();
  const serialized = JSON.stringify({
    payloads: exporter.payloads,
    diagnostics: telemetry.getDiagnostics(),
  });
  for (const canary of canaries) {
    assert.equal(serialized.includes(canary), false, `canary leaked: ${canary}`);
  }
  assert.equal(telemetry.getDiagnostics().droppedMetrics, 1);
  await telemetry.shutdown();
});

test("validateOtlpExportPayload fails closed on forbidden attributes, unknown metrics, or cumulative temporality", () => {
  const exporter = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({
    mode: "local",
    exporter,
    exportIntervalMs: 0,
    collectProcessMetrics: false,
  });
  telemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
  return telemetry.flush().then(() => {
    const validPayload = exporter.payloads[0]!;
    assert.deepEqual(validateOtlpExportPayload(validPayload, { mode: "local" }), { valid: true });

    const withForbiddenResource = structuredClone(validPayload);
    withForbiddenResource.resourceMetrics[0]!.resource.attributes.push({
      key: "host.name",
      value: { stringValue: "workstation-1" },
    });
    assert.equal(validateOtlpExportPayload(withForbiddenResource, { mode: "local" }).valid, false);

    const withCumulative = structuredClone(validPayload);
    withCumulative.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.sum!.aggregationTemporality = 2;
    assert.equal(validateOtlpExportPayload(withCumulative, { mode: "local" }).valid, false);

    const withUnknownMetric = structuredClone(validPayload);
    withUnknownMetric.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.name = "framekit.unregistered.signal";
    assert.equal(validateOtlpExportPayload(withUnknownMetric, { mode: "local" }).valid, false);

    return telemetry.shutdown();
  });
});

test("local HTTP exporter delivers OTLP JSON to loopback collector, drops cleanly when unreachable, and enforces timeouts", async () => {
  const received: Array<{ url: string; contentType: string | undefined; body: OtlpExportMetricsServiceRequest }> = [];
  const collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        url: req.url ?? "",
        contentType: req.headers["content-type"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as OtlpExportMetricsServiceRequest,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const address = collector.address();
  assert.ok(address && typeof address === "object");

  try {
    const telemetry = createTelemetry({
      mode: "local",
      endpoint: `http://127.0.0.1:${address.port}/v1/metrics`,
      exportIntervalMs: 0,
      collectProcessMetrics: false,
    });
    telemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
    await telemetry.flush();
    await telemetry.shutdown();

    assert.equal(received.length, 1);
    assert.equal(received[0]!.url, "/v1/metrics");
    assert.match(received[0]!.contentType ?? "", /^application\/json/);
    assert.deepEqual(validateOtlpExportPayload(received[0]!.body, { mode: "local" }), { valid: true });
  } finally {
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }

  // Unreachable port (collector is now closed): must fail open and drop cleanly.
  const closedPortTelemetry = createTelemetry({
    mode: "local",
    endpoint: `http://127.0.0.1:${address.port}/v1/metrics`,
    exportIntervalMs: 0,
    exportTimeoutMs: 250,
    collectProcessMetrics: false,
  });
  closedPortTelemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
  await closedPortTelemetry.flush();
  assert.equal(closedPortTelemetry.getDiagnostics().exportFailures, 1);
  await closedPortTelemetry.shutdown();

  // Hanging collector: must abort promptly within exportTimeoutMs.
  const hanging = http.createServer((_req, _res) => {
    // Intentionally never respond.
  });
  await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  const hangAddr = hanging.address();
  assert.ok(hangAddr && typeof hangAddr === "object");
  try {
    const exporter = new LocalOtlpHttpExporter(`http://127.0.0.1:${hangAddr.port}/v1/metrics`);
    const started = performance.now();
    const telemetry = createTelemetry({
      mode: "local",
      exporter,
      exportIntervalMs: 0,
      exportTimeoutMs: 120,
      shutdownTimeoutMs: 150,
      collectProcessMetrics: false,
    });
    telemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
    await telemetry.flush();
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 1000, `expected bounded export timeout, took ${elapsedMs}ms`);
    assert.equal(telemetry.getDiagnostics().exportFailures, 1);
    await telemetry.shutdown();
  } finally {
    hanging.closeAllConnections?.();
    await new Promise<void>((resolve) => hanging.close(() => resolve()));
  }
});

test("bounded cardinality, pending batch queue, and shutdown timeout prevent unbounded memory or hangs", async () => {
  // 1. Bounded series per metric.
  const exporter = new InMemoryTelemetryExporter();
  const boundedSeries = createTelemetry({
    mode: "local",
    exporter,
    exportIntervalMs: 0,
    maxSeriesPerMetric: 2,
    collectProcessMetrics: false,
  });
  boundedSeries.recordMcpToolExecution({ toolName: "connection.status", outcome: "ok", editorMode: "fixture", durationSeconds: 0.01 });
  boundedSeries.recordMcpToolExecution({ toolName: "project.inspect", outcome: "ok", editorMode: "fixture", durationSeconds: 0.01 });
  boundedSeries.recordMcpToolExecution({ toolName: "timeline.inspect", outcome: "ok", editorMode: "fixture", durationSeconds: 0.01 });
  await boundedSeries.flush();

  const execMetric = findMetric(exporter.payloads[0]!, "framekit.mcp.tool.executions");
  assert.equal(execMetric?.sum?.dataPoints.length, 2);
  assert.ok(boundedSeries.getDiagnostics().droppedMetrics >= 2);
  await boundedSeries.shutdown();

  // 2. Bounded pending batches & bounded shutdown when exporter stalls.
  let releasePending!: () => void;
  const gate = new Promise<void>((resolve) => {
    releasePending = resolve;
  });
  const stallingExporter: TelemetryExporter = {
    async export() {
      await gate;
      return { ok: true };
    },
  };
  const boundedQueue = createTelemetry({
    mode: "local",
    exporter: stallingExporter,
    exportIntervalMs: 0,
    maxPendingBatches: 2,
    shutdownTimeoutMs: 100,
    collectProcessMetrics: false,
  });

  const flushes: Array<Promise<void>> = [];
  for (let i = 0; i < 5; i += 1) {
    boundedQueue.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
    flushes.push(boundedQueue.flush());
  }
  assert.ok(boundedQueue.getDiagnostics().droppedBatches >= 2, "excess queued batches must be dropped");

  const shutdownStart = performance.now();
  await boundedQueue.shutdown();
  const shutdownElapsed = performance.now() - shutdownStart;
  assert.ok(shutdownElapsed < 500, `shutdown must complete within timeout, took ${shutdownElapsed}ms`);

  releasePending();
  await Promise.allSettled(flushes);
});

test("createNoopTelemetry exports stable no-op contract", async () => {
  const noop = createNoopTelemetry();
  assert.equal(noop.mode, "off");
  noop.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
  await noop.flush();
  await noop.shutdown();
  assert.equal(noop.getDiagnostics().active, false);
});

test("local HTTP exporter delivers OTLP JSON to IPv6 loopback ([::1]) collector", async () => {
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

  await new Promise<void>((resolve, reject) => {
    collector.once("error", reject);
    collector.listen(0, "::1", () => {
      collector.off("error", reject);
      resolve();
    });
  });
  const address = collector.address();
  assert.ok(address && typeof address === "object");

  try {
    const telemetry = createTelemetry({
      mode: "local",
      endpoint: `http://[::1]:${address.port}/v1/metrics`,
      exportIntervalMs: 0,
      collectProcessMetrics: false,
    });
    telemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
    await telemetry.flush();
    await telemetry.shutdown();

    assert.equal(received.length, 1);
    assert.equal(telemetry.getDiagnostics().exportSuccesses, 1);
    assert.equal(telemetry.getDiagnostics().exportFailures, 0);
    assert.deepEqual(validateOtlpExportPayload(received[0]!, { mode: "local" }), { valid: true });
  } finally {
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }
});

test("shutdown invokes exporter.shutdown at most once and bounds hung exporter shutdown", async () => {
  // 1. Normal shutdown calls exporter.shutdown exactly once.
  let normalShutdownCalls = 0;
  const normalExporter: TelemetryExporter = {
    async export() {
      return { ok: true, statusCode: 200 };
    },
    async shutdown() {
      normalShutdownCalls += 1;
    },
  };
  const normalTelemetry = createTelemetry({
    mode: "local",
    exporter: normalExporter,
    exportIntervalMs: 0,
    shutdownTimeoutMs: 200,
    collectProcessMetrics: false,
  });
  normalTelemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
  await normalTelemetry.shutdown();
  assert.equal(normalShutdownCalls, 1);

  // 2. Shutdown timeout during hung export calls exporter.shutdown exactly once.
  let releaseExport!: () => void;
  const exportGate = new Promise<void>((resolve) => {
    releaseExport = resolve;
  });
  let timeoutShutdownCalls = 0;
  const slowExportExporter: TelemetryExporter = {
    async export() {
      await exportGate;
      return { ok: true };
    },
    async shutdown() {
      timeoutShutdownCalls += 1;
    },
  };
  const slowExportTelemetry = createTelemetry({
    mode: "local",
    exporter: slowExportExporter,
    exportIntervalMs: 0,
    shutdownTimeoutMs: 80,
    collectProcessMetrics: false,
  });
  slowExportTelemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
  const slowStart = performance.now();
  await slowExportTelemetry.shutdown();
  assert.ok(performance.now() - slowStart < 400);
  assert.equal(timeoutShutdownCalls, 1);
  releaseExport();

  // 3. Hung custom exporter.shutdown still stays bounded by shutdownTimeoutMs and runs once.
  let releaseShutdown!: () => void;
  const shutdownGate = new Promise<void>((resolve) => {
    releaseShutdown = resolve;
  });
  let hungShutdownCalls = 0;
  const hungShutdownExporter: TelemetryExporter = {
    async export() {
      return { ok: true, statusCode: 200 };
    },
    async shutdown() {
      hungShutdownCalls += 1;
      await shutdownGate;
    },
  };
  const hungShutdownTelemetry = createTelemetry({
    mode: "local",
    exporter: hungShutdownExporter,
    exportIntervalMs: 0,
    shutdownTimeoutMs: 80,
    collectProcessMetrics: false,
  });
  hungShutdownTelemetry.recordServerStart({ transport: "stdio", editorMode: "fixture", installChannel: "source" });
  const hungStart = performance.now();
  await hungShutdownTelemetry.shutdown();
  const hungElapsed = performance.now() - hungStart;
  assert.ok(hungElapsed < 400, `expected bounded exporter shutdown, took ${hungElapsed}ms`);
  assert.equal(hungShutdownCalls, 1);
  releaseShutdown();
});

test("local HTTP exporter pins localhost to a loopback address and drops redirects", async (t) => {
  let requests = 0;
  const collector = http.createServer((request, response) => {
    requests += 1;
    request.resume();
    response.writeHead(307, { location: "http://127.0.0.1:" + (collector.address() as { port: number }).port + "/redirected" });
    response.end();
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => collector.close(() => resolve())));
  const address = collector.address();
  assert.ok(address && typeof address !== "string");

  const httpRequest = http.request;
  const hostnames: Array<string | undefined> = [];
  t.mock.method(http, "request", (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => {
    hostnames.push(options.hostname ?? undefined);
    return httpRequest(options, callback);
  });
  const exporter = new LocalOtlpHttpExporter(`http://localhost:${address.port}`);
  const result = await exporter.export({ resourceMetrics: [] }, 500);
  assert.deepEqual(hostnames, ["127.0.0.1"]);
  assert.deepEqual(result, { ok: false, dropped: true, statusCode: 307 });
  assert.equal(requests, 1);
});

test("shutdown honors exhaustion before drain and between exporter invocation and waiting", async t => {
  for (const expireBeforeDrain of [true, false]) {
    let now = 0;
    const budgets: number[] = [];
    const telemetry = createTelemetry({
      mode: "local",
      exportIntervalMs: 0,
      shutdownTimeoutMs: 80,
      collectProcessMetrics: false,
      exporter: {
        async export() { return { ok: true }; },
        async shutdown(remainingMs) {
          budgets.push(remainingMs!);
          now = 80;
          throw new Error("late exporter error");
        },
      },
    });
    const clock = t.mock.method(performance, "now", () => {
      const current = now;
      if (expireBeforeDrain) now = 80;
      return current;
    });
    try {
      await telemetry.shutdown();
      await telemetry.shutdown();
      assert.deepEqual(budgets, [expireBeforeDrain ? 0 : 80]);
      assert.equal(telemetry.getDiagnostics().active, false);
    } finally {
      clock.mock.restore();
    }
  }
});
