import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { runWorkload } from "../../../observability/local/qa-workload.mjs";
import { summarizeReport, summarizeScenario } from "./report.mjs";
import { measureRender } from "./rss.mjs";

const exec = promisify(execFile);
const { values } = parseArgs({ options: {
  baseline: { type: "string" }, candidate: { type: "string" }, output: { type: "string" },
  repeats: { type: "string", default: "3" },
} });
assert.ok(values.baseline && values.candidate && values.output,
  "Usage: node scripts/benchmarks/packaged-runtime/run.mjs --baseline BASELINE.tgz --candidate CANDIDATE.tgz --output NEW_DIRECTORY [--repeats 3]");
const repeats = Number(values.repeats);
assert.ok(Number.isInteger(repeats) && repeats >= 3 && repeats <= 20, "Use 3–20 paired runs.");
const output = resolve(values.output);
await mkdir(output);
const scratch = await mkdtemp(join(tmpdir(), "framekit-benchmark-"));
const scenarios = ["initialize", "inspect", "render"];
const sides = ["baseline", "candidate"];
const report = {
  schemaVersion: 1,
  workload: { id: "synthetic-red-tone-v1", frames: 30, width: 320, height: 180, telemetry: "off",
    initialization: "fresh stdio MCP initialize and tools/list", readOnlyTool: "headless.project.inspect",
    render: "headless.render with process-tree RSS sampled at 20 ms intervals" },
  runner: { platform: platform(), arch: arch(), kernel: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length,
    class: process.env.RUNNER_ENVIRONMENT ?? "local", image: process.env.ImageOS, imageVersion: process.env.ImageVersion },
  tools: { node: process.versions.node },
  packages: {},
  repeats,
  pairedRuns: [],
  scenarios: {},
};
const npmEnv = { HOME: scratch, PATH: process.env.PATH, npm_config_registry: "https://registry.npmjs.org" };
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function install(side, tarball) {
  const prefix = join(scratch, side);
  const file = resolve(tarball);
  await exec("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", prefix, file], {
    env: npmEnv, cwd: scratch, timeout: 120_000,
  });
  const root = join(prefix, "node_modules", "@morshoto", "framekit");
  const entry = join(root, "dist-package", "apps", "mcp-server", "src");
  const [manifest, identity, lock, archive] = await Promise.all([
    readFile(join(root, "package.json"), "utf8"),
    readFile(join(entry, "build-identity.json"), "utf8"),
    readFile(join(prefix, "package-lock.json"), "utf8"),
    readFile(file),
  ]);
  const { version } = JSON.parse(manifest);
  const { commit } = JSON.parse(identity);
  const dependencies = Object.fromEntries(Object.entries(JSON.parse(lock).packages)
    .filter(([path]) => path.startsWith("node_modules/"))
    .map(([path, { version: installedVersion, integrity }]) => [path, { version: installedVersion, integrity }]));
  report.packages[side] = { version, commit, tarballSha256: sha256(archive), dependencies };
  return { args: [join(entry, "main.js")] };
}

function unavailable(tool) {
  return tool ? { status: "unsupported", reason: `missing-${tool}` } : { status: "unsupported", reason: "required-mcp-tool-missing" };
}

async function runSample(launch, missing) {
  const samples = {};
  let stage = "initialize";
  try {
    const result = await runWorkload({
      launch, scratch, mode: "off", canary: "benchmark-synthetic",
      relayOnly: Boolean(missing),
      observe: async (scenario, action, pid) => {
        stage = scenario;
        if (scenario === "render") {
          const { wallMs, peakRssKiB } = await measureRender(pid(), action);
          samples.render = { status: "passed", wallMs, peakRssKiB };
          stage = "artifact-verification";
          return;
        }
        const start = performance.now();
        const value = await action();
        samples[scenario] = { status: "passed", wallMs: performance.now() - start };
        stage = "fixture-setup";
        if (scenario === "initialize" && !missing) {
          const required = ["headless.project.create", "headless.project.inspect", "headless.media.register", "headless.edit.execute", "headless.render", "headless.fcpxml.export"];
          const missingTools = required.filter(name => !value.some(tool => tool.name === name));
          if (missingTools.length) {
            samples.render = { ...unavailable(), missingTools };
            if (missingTools.includes("headless.project.inspect") || missingTools.some(name => name !== "headless.render" && name !== "headless.fcpxml.export")) {
              samples.inspect = { ...unavailable(), missingTools };
            }
            throw new Error("Package does not support the workload");
          }
        }
      },
    });
    if (samples.render) {
      samples.render.artifactVerified = true;
      samples.render.artifact = result.artifact;
    }
  } catch (error) {
    process.stderr.write(`Benchmark sample stopped at ${stage}: ${error.message}\n`);
  }
  return Object.fromEntries(scenarios.map(name => {
    const sample = samples[name];
    if (name === "render" && sample?.status === "passed" && !sample.artifactVerified) {
      return [name, { ...sample, status: "failed", stage }];
    }
    return [name, sample ?? (missing && name !== "initialize" ? unavailable(missing) : { status: "failed", stage })];
  }));
}

try {
  report.tools.npm = (await exec("npm", ["--version"], { env: npmEnv, timeout: 5_000 })).stdout.trim();
  let missing;
  for (const tool of ["ffmpeg", "ffprobe", "ps"]) {
    try {
      if (tool === "ps") {
        await exec(tool, ["-p", String(process.pid)], { timeout: 5_000 });
        report.tools.ps = "available";
      } else {
        report.tools[tool] = (await exec(tool, ["-version"], { timeout: 5_000 })).stdout.split("\n")[0];
      }
    } catch {
      missing ??= tool;
    }
  }
  const launch = {};
  for (const side of sides) launch[side] = await install(side, values[side]);
  for (let index = 0; index < repeats; index += 1) {
    const order = index % 2 ? ["candidate", "baseline"] : [...sides];
    const pair = { order };
    for (const side of order) pair[side] = await runSample(launch[side], missing);
    report.pairedRuns.push(pair);
  }
  const sourceHashes = new Set(report.pairedRuns.flatMap(pair => sides.map(side => pair[side].render.artifact?.sourceSha256)).filter(Boolean));
  if (sourceHashes.size > 1) {
    for (const pair of report.pairedRuns) {
      for (const side of sides) {
        if (pair[side].render.status === "passed") Object.assign(pair[side].render, { status: "failed", stage: "fixture-digest-mismatch" });
      }
    }
  }
  for (const name of scenarios) {
    report.scenarios[name] = summarizeScenario(name, ...sides.map(side => report.pairedRuns.map(pair => pair[side][name])));
  }
  report.scenarios.analysis = { status: "unsupported", reason: "The packaged headless workload has no local inference model." };
  await writeFile(join(output, "report.md"), summarizeReport(report), { flag: "wx" });
} catch (error) {
  report.error = String(error.message);
  process.exitCode = 1;
} finally {
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  await rm(scratch, { recursive: true, force: true });
}
