import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { compareSamples } from "./qa-evidence.mjs";
import { queryEvidence, withRelay, withStack } from "./qa-stack.mjs";
import { execIsolated, runIsolatedWorkload } from "./qa-network.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const exec = promisify(execFile);
const { values } = parseArgs({ options: { output: { type: "string" }, published: { type: "string" } } });
assert.ok(values.output, "Usage: pnpm run qa:observability --output NEW_DIRECTORY [--published EXACT_VERSION]");
assert.ok(!values.published || /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(values.published), "Provide an exact published npm version");
const output = resolve(values.output);
const runId = randomUUID();
const repeats = 3;
const simulationTest = "simulated-native: lost reply retains a reservation through MCP reconnect";
const simulationPath = "tests/mcp/sessions/materialization-job-mcp.test.ts";

async function command(bin, args, options = {}) {
  return (await exec(bin, args, { cwd: root, timeout: 180_000, maxBuffer: 4 * 1024 * 1024, ...options })).stdout.trim();
}

const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const git = (...args) => command("git", args);
const commit = await git("rev-parse", "HEAD");
const verifyCheckout = async () => {
  assert.equal(await git("status", "--porcelain", "--untracked-files=all"), "", "QA requires a clean checkout");
  assert.equal(await git("rev-parse", "HEAD"), commit, "QA checkout changed during the run");
};
await verifyCheckout();
await mkdir(output);
const scratch = await mkdtemp(join(tmpdir(), "framekit-observability-qa-"));
const version = (await json(join(root, "package.json"))).version;
const report = {
  schemaVersion: 1, runId, commit, version, startedAt: new Date().toISOString(), status: "failed",
  command: "pnpm run qa:observability --output NEW_DIRECTORY" + (values.published ? ` --published ${values.published}` : ""),
  toolchain: { node: process.version, platform: process.platform, arch: process.arch },
  baseline: "Same executable and workload with telemetry off",
  repeats, headless: [], published: { status: "not-tested", reason: "No exact published version supplied" },
  simulatedNative: { status: "not-tested", evidenceMode: "simulated-native", headedNative: false },
};
let stage = "preflight";

async function installedPackage(tarball, label) {
  const digest = createHash("sha256").update(await readFile(tarball)).digest("hex");
  const prefix = join(scratch, label);
  await mkdir(prefix);
  await npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", prefix, tarball]);
  const packageRoot = join(prefix, "node_modules", "@morshoto", "framekit");
  const entry = join(packageRoot, "dist-package", "apps", "mcp-server", "src");
  const packageVersion = (await json(join(packageRoot, "package.json"))).version;
  const identity = join(entry, "build-identity.json");
  return { digest, version: packageVersion, identity, packageRoot, args: [join(entry, "main.js")] };
}

function npm(args) {
  return command("npm", [...args, "--registry", "https://registry.npmjs.org"], { cwd: scratch, env: {
    PATH: process.env.PATH ?? "", HOME: scratch, npm_config_cache: join(scratch, "npm-cache"),
  } });
}

async function checkChannel(launch, channel, label) {
  stage = label;
  console.log(`Checking ${label.toLowerCase()}`);
  const evidence = {
    label, channel, version: launch.version, tarballSha256: launch.digest, buildCommit: launch.commit,
    evidenceMode: "headless", headedNative: false, scenarios: {}, baseline: [], candidate: [],
  };
  report.headless.push(evidence);
  const canaries = [];
  await withStack(async ({ endpoint, query }) => {
    async function scenario(mode, fault) {
      const canary = `framekit-qa-canary-${randomUUID()}`;
      canaries.push(canary);
      return withRelay({ canary, fault, endpoint: mode === "local" && !fault ? endpoint : undefined },
        (relayPort) => runIsolatedWorkload({
          launch, scratch, mode, relayPort, canary, fault,
        }));
    }
    for (let index = 0; index < repeats; index++) {
      const sides = index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
      for (const side of sides) {
        const { value, requests } = await scenario(side === "baseline" ? "off" : "local");
        evidence[side].push({ ...value, requests });
      }
    }
    evidence.scenarios.success = "passed";
    evidence.scenarios.validationFailure = "INPUT_INVALID";
    const production = await scenario("production");
    evidence.scenarios.productionMode = { requests: production.requests, rejectedEdit: production.value.rejectedEdit, subprocessEgressBlocked: production.value.subprocessEgressBlocked };
    for (const fault of ["outage", "timeout"]) {
      const { requests, value } = await scenario("local", fault);
      evidence.scenarios[fault] = { requests, rejectedEdit: value.rejectedEdit, mcpAfterFault: "ready", subprocessEgressBlocked: value.subprocessEgressBlocked, artifact: value.artifact };
    }
    evidence.comparison = compareSamples(evidence.baseline, evidence.candidate);
    evidence.queries = await queryEvidence(query, channel, launch.version, repeats, canaries);
  });
  evidence.status = "passed";
}

async function checkSimulation() {
  stage = "simulated-native lost reply";
  const evidenceDir = join(scratch, "simulation");
  await execIsolated(process.execPath, ["scripts/run-tests-with-isolated-home.mjs",
    "--file", simulationPath, "--test-name-pattern", `^${simulationTest}$`], { cwd: root, env: {
    PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", FRAMEKIT_TEST_OFFLINE: "1",
    FRAMEKIT_SIMULATION_EVIDENCE_DIR: evidenceDir, FRAMEKIT_SIMULATION_CANDIDATE_SHA: commit,
  } });
  const observed = await json(join(evidenceDir, "lost-reply.json"));
  assert.equal(observed.candidate, commit);
  assert.equal(observed.tier, "simulated-native");
  assert.deepEqual(observed.events.map(({ kind }) => kind), ["dispatch", "response-lost"]);
  assert.deepEqual(observed.outcomes, {
    failed: true, noReplay: true, reservationRetained: true,
    telemetryUncertain: true, telemetryVerified: false, headedNative: false,
  });
  Object.assign(report.simulatedNative, { status: "passed", file: simulationPath, test: simulationTest, observed });
}

function markdown() {
  const lines = [
    "# Framekit observability QA", "", `Run \`${runId}\` on \`${commit}\` (${version}) — **${report.status}**.`, "",
    `Reproduce with \`${report.command}\` on the pinned checkout.`, "",
    "The tables compare the same local workload with telemetry off and on. Times exclude setup, telemetry flush and independent artifact verification. CPU and peak RSS cover the MCP process lifetime only. P95 is the nearest-rank observation of three samples.", "",
  ];
  for (const result of report.headless) {
    lines.push(`## ${result.label}`, "",
      `Headless evidence, version \`${result.version}\`.` + (result.tarballSha256 ? ` npm tarball SHA-256 \`${result.tarballSha256}\`.` : ""), "");
    if (!result.comparison) continue;
    lines.push("| Measurement | Baseline median | Candidate median | Baseline p95 | Candidate p95 |",
      "|---|---:|---:|---:|---:|");
    for (const [name, row] of Object.entries(result.comparison)) {
      lines.push(`| ${name} | ${row.baselineMedian.toFixed(2)} | ${row.candidateMedian.toFixed(2)} | ${row.baselineP95.toFixed(2)} | ${row.candidateP95.toFixed(2)} |`);
    }
    lines.push("", "Independent artifact checks read FFmpeg-decoded video and audio and verified the FCPXML clip's duration and source binding. The JSON report includes artifact hashes, fault outcomes, exact PromQL and complete Framekit query results.", "");
  }
  lines.push(`Published npm comparison **${report.published.status}**. ${report.published.reason ?? ""}`, "",
    `Simulated-native lost-reply case **${report.simulatedNative.status}**. This evidence is supplementary to #590, #635 and #637. Headed verification requires a separately authorized native run.`, "");
  if (report.status === "failed") lines.push(`Failed during **${report.failedStage}**.`, "");
  return lines.join("\n");
}

try {
  report.toolchain.pnpm = await command("pnpm", ["--version"]);
  report.toolchain.ffmpeg = (await command("ffmpeg", ["-version"])).split("\n")[0];
  report.toolchain.ffprobe = (await command("ffprobe", ["-version"])).split("\n")[0];
  report.toolchain.compose = await command("docker", ["compose", "version", "--short"]);
  await checkSimulation();
  stage = "pack candidate";
  const tarballName = (await command("pnpm", ["pack", "--pack-destination", scratch])).split("\n").at(-1);
  const packed = await installedPackage(resolve(root, tarballName), "candidate");
  assert.deepEqual(await json(packed.identity), { schemaVersion: 1, version, commit });
  assert.equal(packed.version, version);
  await checkChannel({ version, commit, args: ["--import", import.meta.resolve("tsx"), join(root, "apps/mcp-server/src/main.ts")] },
    "source", "Source candidate");
  await checkChannel({ ...packed, commit }, "npm", "Packed npm candidate");
  if (values.published) {
    stage = "resolve published npm package";
    report.published = { status: "failed", version: values.published };
    const destination = join(scratch, "published-tarball");
    await mkdir(destination);
    const [tarball] = JSON.parse(await npm(["pack", `@morshoto/framekit@${values.published}`, "--json", "--pack-destination", destination]));
    const published = await installedPackage(join(destination, tarball.filename), "published");
    assert.equal(published.version, values.published);
    Object.assign(report.published, { integrity: tarball.integrity, tarballSha256: published.digest });
    const telemetryModule = join(published.packageRoot, "dist-package/packages/runtime/src/telemetry/instrumentation.js");
    const supported = await access(telemetryModule).then(() => true, (error) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (supported) {
      const publishedIdentity = await json(published.identity);
      await checkChannel({ ...published, commit: publishedIdentity.commit }, "npm", "Published npm baseline");
      report.published.status = "passed";
      report.published.comparisonToPacked = compareSamples(report.headless.at(-1).candidate, report.headless[1].candidate);
    } else {
      report.published.status = "unsupported";
      report.published.reason = "The published tarball predates the telemetry instrumentation.";
    }
  }
  stage = "recheck exact candidate";
  await verifyCheckout();
  report.status = "passed";
  console.log(`Passed observability QA for ${commit}`);
} catch (error) {
  report.failedStage = stage;
  throw error;
} finally {
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  await writeFile(join(output, "report.md"), markdown(), { flag: "wx" });
  await rm(scratch, { recursive: true, force: true });
}
