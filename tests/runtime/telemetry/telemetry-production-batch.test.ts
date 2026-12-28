import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createConsentGatedProductionExporter,
  decodeProductionTelemetryBatch,
  encodeProductionTelemetryBatch,
  InMemoryTelemetryExporter,
  ProductionTelemetryHttpsExporter,
  createTelemetry,
  setTelemetryPreference,
  TELEMETRY_CONSENT_POLICY_VERSION,
  TELEMETRY_METRIC_REGISTRY,
} from "@framekit/runtime";

const now = Date.parse("2026-12-14T02:20:00Z");
const timeBucket = "2026-12-14T02:00:00Z";
const counter = {
  metric: "framekit.mcp.tool.executions",
  attributes: { tool_family: "headless", outcome: "ok", editor_mode: "headless" },
  value: 12,
};
const histogram = {
  metric: "framekit.mcp.tool.duration",
  attributes: { tool_family: "headless", outcome: "ok" },
  buckets: Array.from({ length: TELEMETRY_METRIC_REGISTRY.metrics.find((m) => m.name === "framekit.mcp.tool.duration")!.buckets!.length + 1 },
    (_, index) => index === 2 ? 20 : 0),
};
const batch = { schemaVersion: 1, temporality: "delta", timeBucket, points: [counter, histogram] };

test("wire decoder accepts bounded deltas and canonically orders dimension keys", () => {
  const decoded = decodeProductionTelemetryBatch(JSON.stringify(batch), now);
  assert.ok(decoded);
  assert.equal(decoded.timeBucket, timeBucket);
  assert.deepEqual(decoded.points[1]?.buckets, histogram.buckets);
  assert.deepEqual(Object.keys(decoded.points[0]!.attributes), ["editor_mode", "outcome", "tool_family"]);
});

test("wire decoder rejects an entire batch containing unwanted or unbounded data", () => {
  const invalid = [
    { ...batch, schemaVersion: 0 },
    { ...batch, temporality: "cumulative" },
    { ...batch, timeBucket: "2026-12-14T02:01:00Z" },
    { ...batch, timeBucket: "2026-12-14T03:00:00Z" },
    { ...batch, timeBucket: "2026-12-14T00:00:00Z" },
    { ...batch, points: [counter, { ...counter, path: "/private/synthetic-canary" }] },
    { ...batch, points: [counter, counter] },
    { ...batch, points: [counter, { ...counter, attributes: { ...counter.attributes, outcome: "synthetic-canary" } }] },
    { ...batch, points: [{ ...counter, attributes: { outcome: "ok" } }] },
    { ...batch, points: [{ ...counter, metric: "framekit.qa.assertions" }] },
    { ...batch, points: [{ ...counter, value: Number.MAX_SAFE_INTEGER }] },
    { ...batch, points: [{ ...histogram, buckets: [20, 0] }] },
    { ...batch, points: [{ ...histogram, buckets: histogram.buckets.map(() => -1) }] },
    { ...batch, points: [{ ...histogram, value: 20 }] },
  ];
  for (const input of invalid) assert.equal(decodeProductionTelemetryBatch(JSON.stringify(input), now), undefined);
  assert.equal(decodeProductionTelemetryBatch("x".repeat(40_000), now), undefined);
});

test("packaged production wire strips local-only points, timestamps and resources", async () => {
  const captured = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({ mode: "local", exporter: captured, collectProcessMetrics: false, exportIntervalMs: 0 });
  telemetry.recordMcpToolExecution({ toolName: "headless.render", outcome: "ok", editorMode: "headless", durationSeconds: 0.02 });
  telemetry.recordQaAssertion({ suite: "unit", outcome: "pass", count: 1 });
  await telemetry.flush();
  const [request] = captured.payloads;
  assert.ok(request);
  const encoded = encodeProductionTelemetryBatch(request, now);
  assert.ok(encoded);
  assert.equal(encoded.points.length, 2);
  assert.deepEqual(decodeProductionTelemetryBatch(JSON.stringify(encoded), now), encoded);
  assert.doesNotMatch(JSON.stringify(encoded), /qa.assertions|TimeUnixNano|service.name|headless.render/);
  await telemetry.shutdown();
});

async function produceDelta() {
  const capture = new InMemoryTelemetryExporter();
  const telemetry = createTelemetry({ mode: "local", exporter: capture, collectProcessMetrics: false, exportIntervalMs: 0 });
  telemetry.recordServerStart({ transport: "stdio", editorMode: "headless", installChannel: "npm" });
  await telemetry.flush();
  await telemetry.shutdown();
  return capture.payloads[0]!;
}

test("production transport refuses cleartext, requires a send gate, and never retries or follows a redirect", async () => {
  let enabled = false;
  const destination = "https://collector.example/v1/metrics";
  const attempted: Array<{ input: unknown; init?: RequestInit }> = [];
  const options = {
    canSend: () => enabled,
    now: () => now,
    send: (async (input, init) => {
      attempted.push({ input, init });
      return new Response(null, { status: 307 });
    }) as typeof fetch,
  };
  assert.throws(() => new ProductionTelemetryHttpsExporter("http://collector.example/v1/metrics", options), /HTTPS/);
  const exporter = new ProductionTelemetryHttpsExporter(destination, options);
  const payload = await produceDelta();
  assert.equal((await exporter.export(payload, 100)).ok, false);
  assert.equal(attempted.length, 0);
  enabled = true;
  assert.equal((await exporter.export(payload, 100)).ok, false);
  assert.equal(attempted.length, 1);
  const [{ input, init }] = attempted as [{ input: unknown; init?: RequestInit }];
  assert.equal(input, destination);
  assert.equal(init?.method, "POST");
  assert.equal(init?.credentials, "omit");
  assert.equal(init?.redirect, "error");
  assert.deepEqual(init?.headers, { "content-type": "application/json" });
  assert.ok(decodeProductionTelemetryBatch(String(init?.body), now));
});

test("production transport drops concurrent sends and aborts active sends on shutdown", async () => {
  const destination = "https://collector.example/v1/metrics";
  let signal: AbortSignal | null | undefined;
  const exporter = new ProductionTelemetryHttpsExporter(destination, {
    canSend: () => true,
    now: () => now,
    send: (_input, init) => new Promise((_resolve, reject) => {
      signal = init?.signal;
      signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
    }),
  });
  const payload = await produceDelta();
  const inFlight = exporter.export(payload, 500);
  assert.ok(signal);
  assert.equal((await exporter.export(payload, 500)).dropped, true);
  await exporter.shutdown();
  assert.equal(signal.aborted, true);
  assert.equal((await inFlight).dropped, true);
  assert.equal((await exporter.export(payload, 500)).dropped, true);
});

test("consent-gated production exporter stays release-disabled by default and honors live revocation", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "framekit-prod-consent-"));
  const destination = "https://collector.example/v1/metrics";
  try {
    const payload = await produceDelta();
    const env = { FRAMEKIT_STATE_DIR: stateDir, FRAMEKIT_TELEMETRY_MODE: "production" };
    let sends = 0;
    const send = (async () => {
      sends += 1;
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    // Missing saved consent cannot be bypassed by FRAMEKIT_TELEMETRY_MODE=production even if releaseActivated is true.
    const unconsented = createConsentGatedProductionExporter(destination, { env, releaseActivated: true, now: () => now, send });
    assert.equal((await unconsented.export(payload, 200)).dropped, true);
    assert.equal(sends, 0);

    // Explicit policy-versioned consent still stays off under the default shipped policy (releaseActivated defaults to false).
    await setTelemetryPreference(env, "production", String(TELEMETRY_CONSENT_POLICY_VERSION));
    const defaultPolicy = createConsentGatedProductionExporter(destination, { env, now: () => now, send });
    assert.equal((await defaultPolicy.export(payload, 200)).dropped, true);
    assert.equal(sends, 0);

    // When release activation is explicitly enabled for synthetic staging tests, saved consent allows export until revoked.
    const activated = createConsentGatedProductionExporter(destination, { env, releaseActivated: true, now: () => now, send });
    assert.equal((await activated.export(payload, 200)).ok, true);
    assert.equal(sends, 1);

    // Revoking consent immediately blocks subsequent exports without restarting.
    await setTelemetryPreference(env, "off");
    assert.equal((await activated.export(payload, 200)).dropped, true);
    assert.equal(sends, 1);
    await activated.shutdown();
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("wire schema rejects deterministic mutations at each depth and ambiguous numeric forms", () => {
  const keys = ["__proto__", "constructor", "ip", "traceId", "media.path", "raw.arguments", "client.address",
    "exception.stacktrace", ...Array.from({ length: 100 }, (_, i) => "unbounded_" + i)];
  for (const key of keys) {
    const marker = { [key]: "synthetic-canary" };
    for (const altered of [
      { ...batch, ...marker },
      { ...batch, points: [histogram, { ...counter, ...marker }] },
      { ...batch, points: [histogram, { ...counter, attributes: { ...counter.attributes, ...marker } }] },
      { ...batch, points: [histogram, { ...counter, attributes: { ...counter.attributes, outcome: key } }] },
    ]) assert.equal(decodeProductionTelemetryBatch(JSON.stringify(altered), now), undefined);
  }
  for (const value of [null, 0, -1, 0.01, "1", 1_001, true, [], {}]) {
    const invalid = { ...batch, points: [{ ...counter, value }] };
    assert.equal(decodeProductionTelemetryBatch(JSON.stringify(invalid), now), undefined);
  }
  for (const length of [0, 129, 256]) {
    assert.equal(decodeProductionTelemetryBatch(JSON.stringify({ ...batch, points: Array(length).fill(counter) }), now), undefined);
  }
});
