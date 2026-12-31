import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateOtlpExportPayload } from "@framekit/runtime";
import { waitForFixtureCounts } from "./fixture-counts.mjs";
import { validatePrometheusSeries } from "./qa-evidence.mjs";

const exec = promisify(execFile);
const composeFile = fileURLToPath(new URL("compose.yaml", import.meta.url));
const seriesSelector = '{__name__=~"framekit_.+"}';
const fetchOptions = () => ({ redirect: "error", signal: AbortSignal.timeout(5000) });

export async function withStack(run) {
  const project = `framekit-qa-${randomBytes(6).toString("hex")}`;
  const compose = async (...args) => (await exec("docker", ["compose", "-p", project, "-f", composeFile, ...args], {
    env: {
      ...process.env, FRAMEKIT_OBSERVABILITY_GRAFANA_PORT: "0",
      FRAMEKIT_OBSERVABILITY_OTLP_PORT: "0", FRAMEKIT_OBSERVABILITY_PROMETHEUS_PORT: "0",
    },
    timeout: 180_000,
  })).stdout.trim();
  try {
    await compose("up", "-d", "--wait", "--wait-timeout", "90");
    const port = async (number) => {
      const result = await compose("port", "gateway", String(number));
      assert.match(result, /^127\.0\.0\.1:\d+$/);
      return result;
    };
    const [prometheus, otlp] = await Promise.all([port(9090), port(4318)]);
    const query = async (expression) => {
      const url = new URL("/api/v1/query", `http://${prometheus}`);
      url.searchParams.set("query", expression);
      const response = await fetch(url, fetchOptions());
      assert.ok(response.ok, "Prometheus query failed");
      const body = await response.json();
      assert.equal(body.status, "success");
      assert.equal(body.data.resultType, "vector");
      return body.data.result;
    };
    assert.deepEqual(await query(`count(count_over_time(${seriesSelector}[7d]))`), [], "QA requires an empty metrics store");
    return await run({ query, endpoint: `http://${otlp}/v1/metrics` });
  } finally {
    await compose("down", "--volumes");
  }
}

export async function withRelay({ endpoint, canary, fault }, run) {
  let requests = 0;
  let issue;
  let observedFault = false;
  let faultSeen;
  const faultObserved = new Promise((resolve) => { faultSeen = resolve; });
  const server = createServer(async (request, response) => {
    try {
      if (fault && request.method === "GET" && request.url === "/fault") {
        await waitForFault();
        response.writeHead(204).end();
        return;
      }
      assert.ok(request.method === "POST" && request.url === "/v1/metrics", "Unexpected QA relay request");
      requests++;
      let bytes = 0;
      const chunks = [];
      for await (const chunk of request) {
        bytes += chunk.length;
        assert.ok(bytes <= 256 * 1024, "Oversized QA telemetry batch");
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      assert.ok(!body.includes(canary), "Sensitive canary reached OTLP");
      const validation = validateOtlpExportPayload(JSON.parse(body), { mode: "local" });
      assert.ok(validation.valid, "QA captured an invalid OTLP payload");
      if (fault === "timeout") {
        response.once("close", () => {
          observedFault = !response.writableEnded;
          faultSeen();
        });
        return;
      }
      if (fault === "outage") {
        response.writeHead(503).end();
        observedFault = true;
        faultSeen();
        return;
      }
      assert.ok(endpoint, "Telemetry made an unexpected request");
      const upstream = await fetch(endpoint, {
        ...fetchOptions(), body, method: "POST", headers: { "content-type": "application/json" },
      });
      const result = await upstream.text();
      assert.ok(upstream.ok, `Collector returned HTTP ${upstream.status}`);
      const { partialSuccess } = JSON.parse(result || "{}");
      assert.ok(Number(partialSuccess?.rejectedDataPoints ?? 0) === 0 && !partialSuccess?.errorMessage,
        "Collector rejected part of a QA payload");
      response.writeHead(upstream.status, { "content-type": "application/json" }).end(result);
    } catch (error) {
      issue ??= error;
      response.writeHead(500).end();
      faultSeen();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const waitForFault = async () => {
    let timer;
    try {
      await Promise.race([faultObserved, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Exporter ${fault} was not observed`)), 16_000);
      })]);
      if (issue) throw issue;
      assert.ok(observedFault, `Exporter ${fault} did not reach the expected outcome`);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const value = await run(server.address().port);
    if (issue) throw issue;
    assert.equal(requests > 0, Boolean(endpoint || fault), "Unexpected telemetry request count");
    return { value, requests };
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}

export async function queryEvidence(query, channel, version, samples, canaries) {
  const expected = [
    [`framekit_server_starts_total{editor_mode="headless",install_channel="${channel}",transport="stdio"}`, samples],
    ['framekit_mcp_tool_executions_total{editor_mode="headless",tool_family="headless",outcome="ok"}', 7 * samples],
    ['framekit_mcp_tool_executions_total{editor_mode="headless",tool_family="speech",outcome="invalid_input"}', samples],
    ['framekit_mcp_tool_executions_total{editor_mode="headless",tool_family="headless",outcome="invalid_input"}', samples],
    ["sum(framekit_mcp_tool_executions_total)", 9 * samples],
    ['framekit_mcp_tool_duration_seconds_count{tool_family="headless",outcome="ok"}', 7 * samples],
    ['framekit_mcp_tool_duration_seconds_count{tool_family="speech",outcome="invalid_input"}', samples],
    ['framekit_mcp_tool_duration_seconds_count{tool_family="headless",outcome="invalid_input"}', samples],
    ['framekit_plan_lifecycle_total{stage="executed",outcome="ok"}', samples],
    ...["attempted", "completed", "verified"].flatMap((phase) => [
      [`framekit_render_operations_total{phase="${phase}",outcome="ok",backend="headless"}`, samples],
      [`framekit_fcpxml_exports_total{phase="${phase}",outcome="ok"}`, samples],
    ]),
  ];
  const results = await waitForFixtureCounts(query, expected);
  const counts = expected.map(([expression, count], index) => {
    const rows = results[index];
    assert.equal(rows.length, 1, expression);
    assert.equal(Number(rows[0].value[1]), count, expression);
    return { expression, samples: rows.map(({ value }) => value) };
  });
  const series = await query(seriesSelector);
  validatePrometheusSeries(series, version, canaries);
  const measurements = [];
  for (const expression of [
    'histogram_quantile(0.95, sum by (le) (framekit_mcp_tool_duration_seconds_bucket{tool_family="headless",outcome="ok"}))',
    "sum(framekit_process_cpu_time_seconds_total)", 'framekit_process_memory_usage_bytes{memory_kind="rss"}',
  ]) {
    const rows = await query(expression);
    assert.equal(rows.length, 1, expression);
    assert.ok(Number(rows[0].value[1]) > 0 && Number.isFinite(Number(rows[0].value[1])), expression);
    measurements.push({ expression, samples: rows.map(({ value }) => value) });
  }
  return { counts, measurements, series };
}
