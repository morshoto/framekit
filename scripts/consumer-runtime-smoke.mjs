import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const executable = new URL("./node_modules/.bin/framekit", import.meta.url).pathname;
const { stdout } = await promisify(execFile)(executable, ["help"]);
assert.match(stdout, /framekit mcp/);
function diagnoseRuntime() {
  return new Promise((resolve, reject) => {
    execFile(executable, ["doctor", "runtime", "--json"], { timeout: 8_000, killSignal: "SIGKILL" }, (error, stdout) => {
      if (error && error.code !== 1) reject(error);
      else resolve({ status: error?.code ?? 0, stdout });
    });
  });
}
const doctor = await diagnoseRuntime();
const diagnostics = JSON.parse(doctor.stdout);
assert.equal(diagnostics.schemaVersion, 1);
assert.equal(doctor.status, diagnostics.ready ? 0 : 1);
assert.equal(diagnostics.checks.find(check => check.id === "runtime").status, "pass");
assert.equal(diagnostics.checks.find(check => check.id === "node").status, "pass");

const support = await promisify(execFile)(executable, ["support", "report", "--json"], { timeout: 5_000 });
const supportReport = JSON.parse(support.stdout);
assert.deepEqual(Object.keys(supportReport).sort(), ["checks", "platform", "schemaVersion", "version"]);
assert.equal(supportReport.schemaVersion, 1);
assert.ok(supportReport.checks.some(check => check.code === "RUNTIME_OK"));

// A partial package may still have both public entry points but fail on an internal import.
const internal = new URL("./node_modules/@morshoto/framekit/dist-package/adapters/headless/typescript/src/ffmpeg-renderer.js", import.meta.url);
const temporary = new URL(`${internal.href}.consumer-smoke`);
await rename(internal, temporary);
try {
  const damaged = await diagnoseRuntime();
  assert.equal(JSON.parse(damaged.stdout).checks.find(check => check.id === "runtime").code, "RUNTIME_INCOMPLETE");
  await mkdir(internal);
  try {
    const wrongKind = await diagnoseRuntime();
    assert.equal(JSON.parse(wrongKind.stdout).checks.find(check => check.id === "runtime").code, "RUNTIME_INCOMPLETE");
  } finally {
    await rmdir(internal);
  }
} finally {
  await rename(temporary, internal);
}


// A missing inventory and missing npm dependency must still produce diagnostics rather than a launcher exception.
const incompletePaths = [
  new URL("./node_modules/@morshoto/framekit/dist-package/runtime-files.json", import.meta.url),
  new URL("./node_modules/@modelcontextprotocol/server", import.meta.url),
];
const absent = [];
try {
  for (const original of incompletePaths) {
    const moved = new URL(`${original.href}.consumer-smoke`);
    await rename(original, moved);
    absent.push([original, moved]);
  }
  const missing = await diagnoseRuntime();
  assert.equal(JSON.parse(missing.stdout).checks.find(check => check.id === "runtime").code, "RUNTIME_INCOMPLETE");
} finally {
  for (const [original, moved] of absent.reverse()) await rename(moved, original);
}

const doctorModule = new URL("./node_modules/@morshoto/framekit/bin/runtime-diagnostics.mjs", import.meta.url);
const absentDoctorModule = new URL(`${doctorModule.href}.consumer-smoke`);
await rename(doctorModule, absentDoctorModule);
try {
  const unavailable = await diagnoseRuntime();
  assert.equal(unavailable.status, 1);
  assert.doesNotMatch(unavailable.stdout, /node_modules|runtime-diagnostics\.mjs/);
  const report = JSON.parse(unavailable.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.ready, false);
  assert.equal(report.checks.find(check => check.id === "runtime").code, "RUNTIME_INCOMPLETE");
} finally {
  await rename(absentDoctorModule, doctorModule);
}

// Check the imported subpath independently of the dependency's main entry point.
const sdkPackage = new URL("./node_modules/@modelcontextprotocol/server/", import.meta.url);
const sdkManifest = JSON.parse(await readFile(new URL("package.json", sdkPackage), "utf8"));
const stdioExports = sdkManifest.exports["./stdio"];
const stdioModule = new URL(stdioExports.import.default, sdkPackage);
const absentStdio = new URL(`${stdioModule.href}.consumer-smoke`);
await rename(stdioModule, absentStdio);
try {
  const missing = await diagnoseRuntime();
  assert.equal(JSON.parse(missing.stdout).checks.find(check => check.id === "runtime").code, "RUNTIME_INCOMPLETE");
} finally {
  await rename(absentStdio, stdioModule);
}

if (process.platform !== "win32") {
  for (const path of [incompletePaths[0], new URL("package.json", sdkPackage)]) {
    const saved = new URL(`${path.href}.consumer-smoke`);
    await rename(path, saved);
    try {
      await promisify(execFile)("mkfifo", [fileURLToPath(path)]);
      try {
        const fifo = await diagnoseRuntime();
        assert.equal(JSON.parse(fifo.stdout).checks.find(check => check.id === "runtime").code, "RUNTIME_INCOMPLETE");
      } finally {
        await unlink(path);
      }
    } finally {
      await rename(saved, path);
    }
  }
}

const reportModule = new URL("./node_modules/@morshoto/framekit/bin/support-report.mjs", import.meta.url);
const absentReportModule = new URL(`${reportModule.href}.consumer-smoke`);
await rename(reportModule, absentReportModule);
try {
  const unavailableReport = await new Promise((resolve, reject) => {
    execFile(executable, ["support", "report", "--json"], { timeout: 5_000 }, (error, stdout, stderr) => {
      if (error?.code !== 1) reject(error ?? new Error("A missing support module must fail"));
      else resolve({ stdout, stderr });
    });
  });
  assert.equal(unavailableReport.stderr, "");
  assert.deepEqual(JSON.parse(unavailableReport.stdout), { schemaVersion: 1, error: { code: "SUPPORT_RUNTIME_INCOMPLETE" } });
} finally {
  await rename(absentReportModule, reportModule);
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
  assert.match(client.getInstructions(), /connection\.delivery/);
  const result = await client.listTools();
  const delivery = result.tools.find(tool => tool.name === "connection.delivery");
  assert.ok(delivery);
  for (const args of delivery.inputSchema.examples) {
    const response = await client.callTool({ name: delivery.name, arguments: args });
    assert.ok(!response.isError);
    const decision = JSON.parse(response.content[0].text);
    assert.equal(decision.advisory, true);
    if (args.destination) assert.equal(decision.destination, args.destination);
    if (args.remember) {
      const saved = await client.callTool({ name: delivery.name, arguments: {} });
      assert.equal(JSON.parse(saved.content[0].text).origin, "saved");
    }
  }
  assert.ok(result.tools.some((tool) => tool.name === "connection.status"));
} finally {
  await client.close();
  await transport.close();
}
