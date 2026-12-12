import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rename } from "node:fs/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const executable = new URL("./node_modules/.bin/framekit", import.meta.url).pathname;
const { stdout } = await promisify(execFile)(executable, ["help"]);
assert.match(stdout, /framekit mcp/);
const doctor = await new Promise((resolve, reject) => {
  execFile(executable, ["doctor", "runtime", "--json"], { timeout: 8_000 }, (error, stdout) => {
    if (error && error.code !== 1) reject(error);
    else resolve({ status: error?.code ?? 0, stdout });
  });
});
const diagnostics = JSON.parse(doctor.stdout);
assert.equal(diagnostics.schemaVersion, 1);
assert.equal(doctor.status, diagnostics.ready ? 0 : 1);
assert.equal(diagnostics.checks.find(check => check.id === "runtime").status, "pass");
assert.equal(diagnostics.checks.find(check => check.id === "node").status, "pass");

// A partial package may still have both public entry points but fail on an internal import.
const internal = new URL("./node_modules/@morshoto/framekit/dist-package/adapters/headless/typescript/src/ffmpeg-renderer.js", import.meta.url);
const temporary = new URL(`${internal.href}.consumer-smoke`);
await rename(internal, temporary);
try {
  const damaged = await new Promise((resolve, reject) => {
    execFile(executable, ["doctor", "runtime", "--json"], { timeout: 8_000 }, (error, stdout) => {
      if (error && error.code !== 1) reject(error);
      else resolve(stdout);
    });
  });
  assert.equal(JSON.parse(damaged).checks.find(check => check.id === "runtime").code, "RUNTIME_INCOMPLETE");
} finally {
  await rename(temporary, internal);
}


const transport = new StdioClientTransport({
  command: executable,
  args: ["mcp", "--editor", "fixture"],
  env: { ...process.env, FRAMEKIT_STATE_DIR: new URL("./state", import.meta.url).pathname, FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" },
  stderr: "pipe",
});
const client = new Client({ name: "consumer-runtime-smoke", version: "1.0.0" });
try {
  await client.connect(transport);
  const result = await client.listTools();
  assert.ok(result.tools.some((tool) => tool.name === "connection.status"));
} finally {
  await client.close();
  await transport.close();
}
