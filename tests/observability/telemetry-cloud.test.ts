import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { TELEMETRY_METRIC_REGISTRY, decodeProductionTelemetryBatch, type ProductionTelemetryBatch } from "@framekit/runtime";
import { SyntheticCloudStore, createSyntheticService } from "../../apps/telemetry-ingestion/src/synthetic-cloud.js";

const project = "framekit-synthetic";
const bucket = project + "-telemetry-synthetic";
const hour = "2026-12-14T02:00:00Z";
const now = Date.parse(hour) + 60_000;
const closed = now + 7_200_000;
const point = {
  metric: "framekit.mcp.tool.executions",
  attributes: { editor_mode: "headless", outcome: "ok", tool_family: "headless" },
  value: 10,
};
const duration = {
  metric: "framekit.mcp.tool.duration",
  attributes: { outcome: "ok", tool_family: "headless" },
  buckets: [3, ...Array(12).fill(0), 7],
};
const delta: ProductionTelemetryBatch = {
  schemaVersion: 1, temporality: "delta", timeBucket: hour, points: [point, duration],
};

// A generation-aware fake at the Google REST boundary, shared by independent writers.
function emulate() {
  const identity = randomUUID();
  const objects = new Map<string, { generation: string; data: string }>();
  const writes: Array<{ timeSeries: Array<{
    metric: { type: string; labels: Record<string, string> };
    points: [{ interval: { endTime: string }; value: { int64Value: string } }];
  }> }> = [];
  let conflict = 0;
  let failAfterWrite = false;
  let sequence = 0;
  let calls = 0;
  let monitoringStatus = 200;
  const send: typeof fetch = async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(init?.redirect, "error");
    if (url.hostname === "metadata.google.internal") {
      assert.equal(new Headers(init?.headers).get("metadata-flavor"), "Google");
      return Response.json({ "access_token": identity, "expires_in": 100 });
    }
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + identity);
    if (url.hostname === "monitoring.googleapis.com") {
      assert.equal(url.pathname, "/v3/projects/" + project + "/timeSeries");
      assert.equal(init?.method, "POST");
      writes.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: monitoringStatus });
    }
    assert.equal(url.hostname, "storage.googleapis.com");
    if (init?.method === "POST") {
      assert.equal(url.pathname, "/upload/storage/v1/b/" + bucket + "/o");
      assert.equal(url.searchParams.get("uploadType"), "media");
      const key = url.searchParams.get("name")!;
      const actual = objects.get(key)?.generation ?? "0";
      if (conflict > 0 || url.searchParams.get("ifGenerationMatch") !== actual) {
        if (conflict > 0) conflict--;
        return new Response(null, { status: 412 });
      }
      objects.set(key, { generation: String(++sequence), data: String(init.body) });
      if (failAfterWrite) throw new Error("uncertain network delivery");
      return Response.json({ generation: String(sequence) });
    }
    const prefix = "/storage/v1/b/" + bucket + "/o/";
    assert.ok(url.pathname.startsWith(prefix));
    const entry = objects.get(decodeURIComponent(url.pathname.slice(prefix.length)));
    if (!entry) return new Response(null, { status: 404 });
    if (url.searchParams.get("alt") !== "media") return Response.json({ generation: entry.generation, size: String(entry.data.length) });
    if (url.searchParams.get("ifGenerationMatch") !== entry.generation) return new Response(null, { status: 412 });
    return new Response(entry.data);
  };
  return {
    send, objects, writes, identity,
    get calls() { return calls; },
    conflict: (n: number) => { conflict = n; },
    failAfterWrite: () => { failAfterWrite = true; },
    failMonitoring: () => { monitoringStatus = 503; },
    store: () => new SyntheticCloudStore({ project, bucket, send }),
  };
}

test("concurrent synthetic writers merge counters and every histogram bin across restart, then seal once", async () => {
  const cloud = emulate();
  const signal = AbortSignal.timeout(3000);
  await Promise.all([cloud.store().append(delta, signal), cloud.store().append(delta, signal)]);
  assert.equal(cloud.objects.size, 1);
  assert.equal(cloud.writes.length, 0);
  await cloud.store().publishClosedHour(closed - 120_000, signal);
  assert.equal(cloud.writes.length, 0);
  await Promise.all([cloud.store().publishClosedHour(closed, signal), cloud.store().publishClosedHour(closed, signal)]);
  await cloud.store().publishClosedHour(closed, signal);
  assert.equal(cloud.writes.length, 1);
  const series = cloud.writes[0]!.timeSeries;
  assert.equal(series.length, 1 + duration.buckets.length);
  const counter = series.find(item => item.metric.type.endsWith("executions"))!;
  assert.equal(counter.points[0].value.int64Value, "20");
  assert.deepEqual(counter.metric.labels, point.attributes);
  const bins = series.filter(item => item !== counter);
  assert.deepEqual(bins.map(item => Number(item.points[0].value.int64Value)), duration.buckets.map(n => n * 2));
  assert.equal(new Set(bins.map(item => item.metric.type)).size, bins.length);
  assert.ok(series.every(item => item.points[0].interval.endTime === "2026-12-14T03:00:00Z"));
  await assert.rejects(cloud.store().append(delta, signal), /sealed/);
});

test("rejects malformed retained snapshots, never retries uncertain delivery and limits conflicts", async () => {
  const signal = AbortSignal.timeout(3000);
  const cloud = emulate();
  cloud.failAfterWrite();
  await assert.rejects(cloud.store().append(delta, signal));
  const entry = [...cloud.objects.values()][0]!;
  assert.equal(JSON.parse(entry.data).points[0].value, 10);
  entry.data = entry.data.replace("headless", "private-canary");
  await assert.rejects(cloud.store().publishClosedHour(closed, signal));
  await assert.rejects(cloud.store().append(delta, signal));
  assert.equal(cloud.writes.length, 0);
  const contended = emulate();
  contended.conflict(20);
  await assert.rejects(contended.store().append(delta, signal));
  assert.equal(contended.objects.size, 0);
  assert.ok(contended.calls <= 12);
});

test("the staging entry point strips transport identifiers, suppresses low counts and stops before storage", async t => {
  const cloud = emulate();
  const env = { FRAMEKIT_TELEMETRY_STAGE: "synthetic", FRAMEKIT_TELEMETRY_PROJECT: project, FRAMEKIT_TELEMETRY_BUCKET: bucket };
  assert.throws(() => createSyntheticService({ ...env, FRAMEKIT_TELEMETRY_STAGE: "production" }, cloud.send));
  assert.throws(() => createSyntheticService({ ...env, FRAMEKIT_TELEMETRY_BUCKET: "other" }, cloud.send));
  let time = now;
  const service = createSyntheticService(env, cloud.send, () => time);
  const server = service.server;
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const post = (body: unknown, path = "/v1/metrics") => fetch("http://127.0.0.1:" + address.port + path, {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.44", "user-agent": "private-canary" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal((await post({ ...delta, prompt: "private-canary" })).status, 400);
  assert.equal(cloud.calls, 0);
  assert.equal((await post(delta)).status, 204);
  assert.doesNotMatch(JSON.stringify([...cloud.objects]), /private-canary|192\.0\.2\.44|user-agent/);
  assert.ok(!JSON.stringify([...cloud.objects]).includes(cloud.identity));
  time = closed;
  assert.equal((await post(undefined, "/v1/publish")).status, 204);
  assert.equal(cloud.writes.length, 0);
  const calls = cloud.calls;
  service.disable();
  assert.equal((await post(delta)).status, 503);
  assert.equal((await post(undefined, "/v1/publish")).status, 503);
  assert.equal(cloud.calls, calls);
});

test("bounded cardinality is atomic and Monitoring writes use at most 200 unique series", async () => {
  const cloud = emulate();
  const signal = AbortSignal.timeout(3000);
  const definition = TELEMETRY_METRIC_REGISTRY.metrics.find(m => m.name === point.metric)!;
  const points = definition.attributes.editor_mode!.values.flatMap(editor_mode =>
    definition.attributes.tool_family!.values.flatMap(tool_family =>
      definition.attributes.outcome!.values.map(outcome => ({
        metric: point.metric, attributes: { editor_mode, outcome, tool_family }, value: 20,
      }))));
  const batch = (start: number, end: number) => decodeProductionTelemetryBatch(JSON.stringify({
    ...delta, points: points.slice(start, end),
  }), now)!;
  await cloud.store().append(batch(0, 128), signal);
  await cloud.store().append(batch(128, 256), signal);
  await assert.rejects(cloud.store().append({ ...delta, points: [points[0]!, points[256]!] }, signal));
  await cloud.store().publishClosedHour(closed, signal);
  assert.deepEqual(cloud.writes.map(w => w.timeSeries.length), [200, 56]);
  assert.ok(cloud.writes.flatMap(w => w.timeSeries).every(s => s.points[0].value.int64Value === "20"));
});

test("a failed Monitoring write leaves a sealed hour without duplicate replay", async () => {
  const cloud = emulate();
  const signal = AbortSignal.timeout(3000);
  await cloud.store().append(delta, signal);
  await cloud.store().append(delta, signal);
  cloud.failMonitoring();
  await assert.rejects(cloud.store().publishClosedHour(closed, signal));
  await cloud.store().publishClosedHour(closed, signal);
  assert.equal(cloud.writes.length, 1);
});

test("an empty closed hour is sealed against an in-flight first append", async () => {
  const cloud = emulate();
  const signal = AbortSignal.timeout(3000);
  await cloud.store().publishClosedHour(closed, signal);
  await assert.rejects(cloud.store().append(delta, signal), /sealed/);
  assert.equal(cloud.writes.length, 0);
});

test("service shutdown cancels blocked cloud work without leaking response text", async t => {
  const env = { FRAMEKIT_TELEMETRY_STAGE: "synthetic", FRAMEKIT_TELEMETRY_PROJECT: project, FRAMEKIT_TELEMETRY_BUCKET: bucket };
  let started!: () => void;
  const blocked = new Promise<void>(resolve => { started = resolve; });
  const service = createSyntheticService(env, (_request, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(new Error("private-canary")), { once: true });
    started();
  }), () => now);
  const server = service.server;
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const pending = fetch("http://127.0.0.1:" + address.port + "/v1/metrics", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(delta),
  });
  await blocked;
  service.disable();
  const result = await pending;
  assert.equal(result.status, 503);
  assert.equal(await result.text(), "");
});

test("owner can reproduce the two-process synthetic canary sequence against a shared staging service", async t => {
  const { syntheticCases } = await import("../../apps/telemetry-ingestion/src/synthetic-cases.js");
  const cloud = emulate();
  const env = { FRAMEKIT_TELEMETRY_STAGE: "synthetic", FRAMEKIT_TELEMETRY_PROJECT: project, FRAMEKIT_TELEMETRY_BUCKET: bucket };
  const cases = syntheticCases(now);
  let time = now;
  async function start() {
    const { server } = createSyntheticService(env, cloud.send, () => time);
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return async (body?: string) => {
      const response = await fetch("http://127.0.0.1:" + address.port + (body ? "/v1/metrics" : "/v1/publish"), {
        method: "POST", headers: { "content-type": "application/json" }, body,
      });
      assert.equal(await response.text(), "");
      return response.status;
    };
  }
  const a = await start();
  const b = await start();
  assert.equal(await a(cases.rejected), 400);
  assert.equal(await b(cases.oversized), 413);
  assert.equal(cloud.calls, 0);
  assert.deepEqual(await Promise.all([a(cases.valid), b(cases.valid)]), [204, 204]);
  assert.equal(await b(cases.suppressed), 204);
  time = closed;
  const restarted = await start();
  assert.equal(await restarted(), 204);
  assert.equal(cloud.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(cloud.writes), /cancelled/);
  assert.ok(!JSON.stringify([...cloud.objects, cloud.writes]).includes(cases.marker));
  const counters = cloud.writes[0]!.timeSeries.filter(s => s.metric.type.endsWith("/executions"));
  assert.equal(counters.length, 1);
  assert.equal(counters[0]?.points[0].value.int64Value, "20");
});

test("independent readback checks the sealed object and every unsampled Monitoring series", async () => {
  const { verifySyntheticReadback } = await import("../../apps/telemetry-ingestion/src/synthetic-readback.js");
  const cloud = emulate();
  const store = cloud.store();
  const signal = AbortSignal.timeout(3000);
  await store.append(delta, signal);
  await store.append(delta, signal);
  await store.append({ ...delta, points: [{ ...point, attributes: { ...point.attributes, outcome: "cancelled" } }] }, signal);
  await store.publishClosedHour(closed, signal);
  const snapshot = JSON.parse(cloud.objects.get("hourly/" + hour + ".json")!.data);
  const series = cloud.writes[0]!.timeSeries;
  let corrupt = "";
  const queries = new Set<string>();
  const read: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.redirect, "error");
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
    if (url.hostname === "storage.googleapis.com") {
      assert.equal(decodeURIComponent(url.pathname), "/storage/v1/b/" + bucket + "/o/hourly/" + hour + ".json");
      assert.equal(url.searchParams.get("alt"), "media");
      if (corrupt === "duplicate cancelled") {
        const duplicate = structuredClone(snapshot);
        duplicate.points.find((p: typeof point) => p.attributes.outcome === "cancelled").value = 20;
        return Response.json(duplicate);
      }
      return Response.json(corrupt === "marker" ? { ...snapshot, prompt: "private-canary" } :
        corrupt === "open" ? { ...snapshot, sealed: false } : snapshot);
    }
    assert.equal(url.origin + url.pathname, "https://monitoring.googleapis.com/v3/projects/" + project + "/timeSeries");
    assert.equal(url.searchParams.get("interval.startTime"), hour);
    assert.equal(url.searchParams.get("interval.endTime"), "2026-12-14T03:00:00Z");
    const filter = url.searchParams.get("filter")!;
    queries.add(filter);
    const timeSeries = structuredClone(series.filter(s => filter === 'metric.type = "' + s.metric.type + '"'));
    assert.equal(timeSeries.length, 1);
    const item = timeSeries[0]!;
    if (corrupt === "missing" && item.metric.type.endsWith("bin_1")) timeSeries.pop();
    if (corrupt === "count") item.points[0].value.int64Value = "9";
    if (corrupt === "timestamp") item.points[0].interval.endTime = hour;
    if (corrupt === "suppression") timeSeries.push({ ...item, metric: { ...item.metric, labels: { outcome: "cancelled" } } });
    return Response.json({ timeSeries, ...(corrupt === "partial" ? { nextPageToken: "more" } : {}),
      ...(corrupt === "error" ? { executionErrors: [{}] } : {}) });
  };
  const verify = () => verifySyntheticReadback(project, hour, "fixture", read);
  await verify();
  assert.equal(queries.size, 1 + duration.buckets.length);
  for (corrupt of ["marker", "open", "duplicate cancelled", "missing", "count", "timestamp", "suppression", "partial", "error"]) {
    await assert.rejects(verify, /Readback mismatch/, corrupt);
  }
  await assert.rejects(() => verifySyntheticReadback("../bad", hour, "fixture", read));
});
