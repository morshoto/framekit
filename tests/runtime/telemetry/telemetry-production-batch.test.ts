import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeProductionTelemetryBatch,
  encodeProductionTelemetryBatch,
  InMemoryTelemetryExporter,
  createTelemetry,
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
