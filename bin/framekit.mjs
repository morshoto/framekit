#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const command = args[0] === "--" ? args.slice(1) : args;
if (command[0] === "doctor" && command[1] === "runtime") {
  try {
    const { runRuntimeDoctor } = await import("./runtime-diagnostics.mjs");
    process.exitCode = await runRuntimeDoctor(command.slice(2));
  } catch {
    const remedy = "Reinstall the Framekit npm package with its runtime dependencies.";
    const troubleshooting = "https://morshoto.github.io/framekit/en/docs/troubleshooting/";
    if (command.includes("--json")) {
      process.stdout.write(`${JSON.stringify({
        schemaVersion: 1,
        ready: false,
        checks: [{ id: "runtime", required: true, status: "fail", code: "RUNTIME_INCOMPLETE", remedy }],
        troubleshooting,
      })}\n`);
    } else {
      process.stdout.write(`Framekit runtime: needs attention\nruntime (required): fail [RUNTIME_INCOMPLETE] ${remedy}\n${troubleshooting}\n`);
    }
    process.exitCode = 1;
  }
} else if (command[0] === "support" && command[1] === "report") {
  try {
    const { runSupportReport } = await import("./support-report.mjs");
    process.exitCode = await runSupportReport(command.slice(2));
  } catch {
    const code = "SUPPORT_RUNTIME_INCOMPLETE";
    if (command.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ schemaVersion: 1, error: { code } })}\n`);
    } else {
      process.stderr.write(`${code}: Reinstall the Framekit npm package.\n`);
    }
    process.exitCode = 1;
  }
} else {
  const packagedEntrypoint = fileURLToPath(new URL("../dist-package/apps/cli/src/main.js", import.meta.url));
  const developmentEntrypoint = fileURLToPath(new URL("../apps/cli/src/main.ts", import.meta.url));
  const development = existsSync(developmentEntrypoint);
  const packaged = !development && existsSync(packagedEntrypoint);
  const child = spawn(
    process.execPath,
    [...(packaged ? [] : ["--import", "tsx"]), packaged ? packagedEntrypoint : developmentEntrypoint, ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: process.env,
    },
  );

  child.once("error", (error) => {
    process.stderr.write(`framekit failed to start: ${String(error)}\n`);
    process.exitCode = 1;
  });

  child.once("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
