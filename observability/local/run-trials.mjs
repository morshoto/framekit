import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { captureTrial } from "./qa-capture.mjs";
import { compareTrials } from "./qa-trials.mjs";
import { runWorkload } from "./qa-workload.mjs";

const { values } = parseArgs({ options: {
  baseline: { type: "string" }, candidate: { type: "string" },
  observations: { type: "string" }, output: { type: "string" },
} });
assert.ok(values.baseline && values.candidate && values.output,
  "Provide --baseline PACKAGE_ROOT --candidate PACKAGE_ROOT --output NEW_FILE [--observations FILE]");
const json = async path => JSON.parse(await readFile(path, "utf8"));
const fixtures = [
  { caseId: "render", revision: 1, initializeMs: 15_000 },
  { caseId: "deadline", revision: 1, initializeMs: 1 },
];

async function runBuild(root, scratch) {
  const entry = resolve(root, "dist-package/apps/mcp-server/src");
  const { commit } = await json(join(entry, "build-identity.json"));
  const trials = [];
  for (const { caseId, revision, initializeMs } of fixtures) {
    trials.push(await captureTrial({ caseId, revision, buildCommit: commit }, options =>
      runWorkload({ ...options, initializeMs, scratch, canary: "qa-trial-synthetic",
        launch: { args: [join(entry, "main.js")] } })));
  }
  return trials;
}

const scratch = await mkdtemp(join(tmpdir(), "framekit-trials-"));
try {
  const baseline = await runBuild(values.baseline, scratch);
  const candidate = await runBuild(values.candidate, scratch);
  const observations = values.observations ? await json(values.observations) : [];
  const report = compareTrials(baseline, candidate, observations);
  await writeFile(values.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  if ([baseline, candidate].some(([render, deadline]) =>
    render.state !== "completed" || deadline.state !== "timeout")) process.exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
