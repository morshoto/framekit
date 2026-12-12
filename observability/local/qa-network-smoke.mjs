import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { listen, runIsolatedWorkload } from "./qa-network.mjs";
import { withRelay } from "./qa-stack.mjs";

const scratch = await mkdtemp(join(tmpdir(), "framekit-qa-network-"));
const accepted = [];
const sink = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  accepted.push(JSON.parse(body));
  response.writeHead(200, { "content-type": "application/json" }).end("{}");
});
try {
  await listen(sink, { host: "127.0.0.1", port: 0 });
  const endpoint = `http://127.0.0.1:${sink.address().port}/v1/metrics`;
  const canary = "synthetic-network-smoke-canary";
  const launch = { args: ["--import", import.meta.resolve("tsx"),
    fileURLToPath(new URL("../../apps/mcp-server/src/main.ts", import.meta.url))] };
  const { value, requests } = await withRelay({ endpoint, canary }, (relayPort) => runIsolatedWorkload({
    launch, scratch, mode: "local", canary, relayPort, relayOnly: true,
  }));
  assert.equal(value.ready, true);
  assert.match(value.subprocessEgressBlocked, /^(?:EPERM|EACCES|ECONNREFUSED)$/);
  assert.equal(accepted.length, requests);
  const names = accepted.flatMap((batch) => batch.resourceMetrics
    .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics.map(({ name }) => name))));
  for (const name of ["framekit.server.starts", "framekit.mcp.tool.executions"]) assert.ok(names.includes(name), name);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, blocked: value.subprocessEgressBlocked,
    mcp: "ready", otlpRequests: requests }));
} finally {
  await new Promise((resolve) => { sink.close(resolve); sink.closeAllConnections(); });
  await rm(scratch, { recursive: true, force: true });
}
