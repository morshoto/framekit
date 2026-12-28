import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTelemetryIntake } from "../../apps/telemetry-ingestion/src/intake.js";
import { LocalTelemetryAggregateStore } from "../../apps/telemetry-ingestion/src/local-aggregate-store.js";
import { decodeProductionTelemetryBatch, TELEMETRY_METRIC_REGISTRY } from "@framekit/runtime";

const now = Date.parse("2026-12-14T02:20:00Z");
const currentHour = "2026-12-14T02:00:00Z";
const previousHour = "2026-12-14T01:00:00Z";
const reportTime = Date.parse("2026-12-14T04:00:00Z");
const point = {
  metric: "framekit.mcp.tool.executions",
  attributes: { editor_mode: "headless", outcome: "ok", tool_family: "headless" },
  value: 10,
};
const latency = {
  metric: "framekit.mcp.tool.duration",
  attributes: { outcome: "ok", tool_family: "headless" },
  buckets: TELEMETRY_METRIC_REGISTRY.metrics.find((metric) => metric.name === "framekit.mcp.tool.duration")!
    .buckets!.map(() => 0).concat([10]),
};
function batch(timeBucket = currentHour, points: unknown[] = [point, latency]) {
  return JSON.stringify({ schemaVersion: 1, temporality: "delta", timeBucket, points });
}

test("intake persists only canonical aggregate deltas across concurrent handles and restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-intake-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "metrics.sqlite");
  const a = new LocalTelemetryAggregateStore(path);
  const b = new LocalTelemetryAggregateStore(path);
  const server = createTelemetryIntake({
    now: () => now,
    enabled: () => true,
    append: (delta) => { (delta.timeBucket === currentHour ? a : b).append(delta); },
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}/v1/metrics`;
  const send = (body: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
  try {
    assert.equal((await send(batch())).status, 204);
    assert.deepEqual(b.readReportable(currentHour, now), [], "low-count buckets stay private");
    assert.deepEqual(await Promise.all([send(batch(previousHour)), send(batch())]).then(r => r.map(x => x.status)), [204, 204]);
    const rejected = await send(batch(currentHour, [{ ...point, prompt: "sensitive-canary" }]));
    assert.equal(rejected.status, 400);
    assert.equal(await rejected.text(), "");
  } finally {
    a.close();
    b.close();
  }
  const reopened = new LocalTelemetryAggregateStore(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.readReportable(currentHour, reportTime), [
    { ...latency, buckets: latency.buckets.map(n => n * 2) },
    { ...point, value: 20 },
  ]);
  assert.deepEqual(reopened.readReportable(previousHour, reportTime), []);
});

test("intake rejects oversized and disabled requests and caps endpoint rate without client identifiers", async t => {
  let enabled = false;
  let writes = 0;
  const server = createTelemetryIntake({
    now: () => now,
    enabled: () => enabled,
    append: () => { writes += 1; },
    requestsPerMinute: 2,
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}/v1/metrics`;
  const send = (body: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal((await send(batch())).status, 503);
  enabled = true;
  assert.equal((await send("a".repeat(40_000))).status, 413);
  assert.equal((await send(batch())).status, 204);
  assert.equal((await send(batch())).status, 429);
  assert.equal(writes, 1);
});

test("independent ingest processes accumulate deltas without lost updates", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-ingest-processes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "metrics.sqlite");
  new LocalTelemetryAggregateStore(path).close();

  const worker = `
    import { decodeProductionTelemetryBatch } from "./packages/runtime/src/telemetry/production-batch.ts";
    import { LocalTelemetryAggregateStore } from "./apps/telemetry-ingestion/src/local-aggregate-store.ts";
    const [path, body, now] = process.argv.slice(1);
    const store = new LocalTelemetryAggregateStore(path);
    try {
      const payload = decodeProductionTelemetryBatch(body, Number(now));
      store.append(payload);
      store.append(payload);
    } finally {
      store.close();
    }
  `;
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  await Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, [
    "--import", "tsx", "--input-type=module", "--eval", worker, path, batch(currentHour, [point]), String(now),
  ], { cwd })));

  const reloaded = new LocalTelemetryAggregateStore(path);
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.readReportable(currentHour, reportTime), [{ ...point, value: 60 }]);
});

test("reports seal closed buckets durably and leave live buckets writable", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-sealed-report-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "metrics.sqlite");
  const delta = decodeProductionTelemetryBatch(batch(currentHour, [point]), now);
  assert.ok(delta);
  const store = new LocalTelemetryAggregateStore(path);
  try {
    store.append(delta);
    store.append(delta);
    assert.deepEqual(store.readReportable(currentHour, reportTime - 1), []);
    store.append(delta);
    assert.deepEqual(store.readReportable(currentHour, reportTime), [{ ...point, value: 30 }]);
  } finally {
    store.close();
  }

  const reopened = new LocalTelemetryAggregateStore(path);
  t.after(() => reopened.close());
  assert.throws(() => reopened.append(delta), /sealed/i);
  assert.deepEqual(reopened.readReportable(currentHour, reportTime), [{ ...point, value: 30 }]);
});

test("a stalled storage write receives cancellation and returns a bounded failure", async t => {
  let writes = 0;
  let aborted = false;
  const server = createTelemetryIntake({
    now: () => now,
    enabled: () => true,
    storageTimeoutMs: 30,
    append: (_delta, signal) => {
      if (++writes > 1) return;
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
    },
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const send = () => fetch(`http://127.0.0.1:${addr.port}/v1/metrics`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: batch(),
    signal: AbortSignal.timeout(1000),
  });

  const failed = await send();
  assert.equal(failed.status, 503);
  assert.equal(await failed.text(), "");
  assert.equal(aborted, true);
  assert.equal((await send()).status, 204);
});

test("premature body close without an error releases every intake slot and listener", async t => {
  const { connect } = await import("node:net");
  let writes = 0;
  const server = createTelemetryIntake({ now: () => now, enabled: () => true, append: () => { writes++; } });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  for (let i = 0; i < 4; i++) {
    const received = once(server, "request");
    const socket = connect(address.port, "127.0.0.1");
    socket.on("error", () => undefined);
    t.after(() => socket.destroy());
    socket.write("POST /v1/metrics HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{");
    const [request] = await received;
    assert.equal(request.complete, false);
    // Simulate a transport that sends only close. Node usually emits error first.
    request.emit("close");
    assert.equal(request.listenerCount("data"), 0);
    assert.equal(request.listenerCount("error"), 0);
    assert.equal(request.listenerCount("close"), 0);
    socket.destroy();
  }
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/metrics`, {
    method: "POST", headers: { "content-type": "Application/JSON; charset=utf-8" }, body: batch(),
  });
  assert.equal(response.status, 204);
  assert.equal(writes, 1);
});
