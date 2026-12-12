import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const prometheus = "http://127.0.0.1:9090";
const grafana = "http://127.0.0.1:3000";

async function json(url) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
  assert.ok(response.ok, `${url} returned HTTP ${response.status}`);
  return response.json();
}

async function query(expression) {
  const url = new URL("/api/v1/query", prometheus);
  url.searchParams.set("query", expression);
  const body = await json(url);
  assert.equal(body.status, "success", expression);
  assert.equal(body.data.resultType, "vector", expression);
  return body.data.result;
}

async function runMcpFixture(npmBin) {
  const scratch = await mkdtemp(join(tmpdir(), "framekit-observability-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: npmBin ? [resolve(npmBin), "mcp"] : ["--import", "tsx", join(root, "apps/mcp-server/src/main.ts")],
    cwd: npmBin ? scratch : root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: scratch,
      XDG_CACHE_HOME: join(scratch, "cache"),
      FRAMEKIT_STATE_DIR: join(scratch, "state"),
      FRAMEKIT_EDITOR: "fixture",
      FRAMEKIT_AUTO_CONNECT: "0",
      FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
      FRAMEKIT_TELEMETRY_MODE: "local",
      FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: "http://127.0.0.1:4318/v1/metrics",
    },
    stderr: "inherit",
  });
  const client = new Client({ name: "framekit-local-observability", version: "1.0.0" });

  try {
    await client.connect(transport, { timeout: 15_000 });
    for (let call = 0; call < 2; call += 1) {
      const result = await client.callTool({ name: "connection.status", arguments: {} }, undefined, { timeout: 5_000 });
      assert.ok(!result.isError);
      assert.equal(JSON.parse(result.content[0].text).state, "ready");
    }
    const invalid = await client.callTool({ name: "speech.analyze", arguments: {} }, undefined, { timeout: 5_000 });
    assert.equal(invalid.isError, true);
    assert.equal(JSON.parse(invalid.content[0].text).code, "INPUT_INVALID");
  } finally {
    try {
      await client.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

async function checkDashboard() {
  const health = await json(`${grafana}/api/health`);
  assert.equal(health.database, "ok");
  const source = await json(`${grafana}/api/datasources/uid/framekit-prometheus`);
  assert.equal(source.url, "http://prometheus:9090");
  const dashboard = await json(`${grafana}/api/dashboards/uid/framekit-local`);
  assert.ok(dashboard.meta.provisioned);
  for (const panel of dashboard.dashboard.panels) {
    assert.ok(panel.targets.length > 0, panel.title);
    for (const target of panel.targets) await query(target.expr);
  }
}

const [option, npmBin, ...extra] = process.argv.slice(2);
assert.ok(
  !option || (option === "--empty" && !npmBin) || (option === "--npm" && npmBin && extra.length === 0),
  "Usage: node observability/local/smoke.mjs [--empty | --npm path/to/installed/framekit.mjs]",
);

await checkDashboard();
assert.deepEqual(await query('count({__name__=~"framekit_.+"})'), [], "Expected an empty Framekit metrics store");

if (option === "--empty") {
  console.log(JSON.stringify({ dashboardProvisioned: true, framekitSeries: 0 }));
} else {
  await runMcpFixture(npmBin);
  const channel = npmBin ? "npm" : "source";
  const expected = [
    [`framekit_server_starts_total{editor_mode="fixture",install_channel="${channel}",transport="stdio"}`, 1],
    ['framekit_mcp_tool_executions_total{editor_mode="fixture",tool_family="connection",outcome="ok"}', 2],
    ['framekit_mcp_tool_executions_total{editor_mode="fixture",tool_family="speech",outcome="invalid_input"}', 1],
    ["sum(framekit_mcp_tool_executions_total)", 3],
    ['framekit_mcp_tool_duration_seconds_count{tool_family="connection",outcome="ok"}', 2],
    ['framekit_mcp_tool_duration_seconds_count{tool_family="speech",outcome="invalid_input"}', 1],
  ];

  const deadline = Date.now() + 15_000;
  let results;
  do {
    results = await Promise.all(expected.map(([expression]) => query(expression)));
    if (results.every((result) => result.length > 0)) break;
    await delay(250);
  } while (Date.now() < deadline);

  const counts = expected.map(([expression, count], index) => {
    const rows = results[index];
    assert.equal(rows.length, 1, expression);
    assert.equal(Number(rows[0].value[1]), count, expression);
    return { expression, count };
  });
  const [start] = results[0];
  assert.ok(start.metric.service_version, "Prometheus retained the Framekit version label");
  console.log(JSON.stringify({ channel, version: start.metric.service_version, counts }));
}
