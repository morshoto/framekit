import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { exercise, manifest } from "../../scripts/research/public-surface/library.mjs";
import { simulate } from "../../scripts/research/prior-art/assembly.mjs";
import { routeMatrix } from "../../scripts/benchmarks/first-light-two.ts";
import { compileWorker } from "./same-account/client-loss.mjs";
import { bindProvider, replay } from "./route-comparison.mjs";

const xml = readFileSync(new URL("../../scripts/research/public-surface/silent-680.fcpxml", import.meta.url), "utf8");

test("only the matching export or complete ordered assembly can enter the joint replay", async () => {
  const cli = await exercise("clean");
  const direct = simulate("clean");
  assert.equal((await bindProvider(cli, xml)).route, "cli");
  assert.equal((await bindProvider(direct)).route, "ax");
  for (const row of [cli, direct]) {
    for (const change of [{ target: "other" }, { revision: "other" }, { native: true }]) {
      await assert.rejects(() => bindProvider({ ...row, ...change }, xml));
    }
  }
  await assert.rejects(() => bindProvider({ ...direct, identity: { ...direct.identity, project: "old" } }));
  await assert.rejects(() => bindProvider({ ...cli, build: "unknown" }, xml));
  await assert.rejects(() => bindProvider(cli, xml.replace("96/24s", "97/24s")));
  const drift = await exercise("drift");
  await assert.rejects(() => bindProvider(drift, xml));
  await assert.rejects(() => bindProvider({ ...direct, observed: direct.observed.toReversed() }));
});

test("a substituted job, attempt or conflicting evidence cannot seed recovery", async () => {
  const cli = await exercise("clean");
  for (const row of [cli, simulate("clean")]) {
    for (const change of [{ job: "other" }, { attempt: undefined }, { warnings: ["ambiguous"] }, { evidence: [] }]) {
      await assert.rejects(() => bindProvider({ ...row, ...change }, xml));
    }
  }
  await assert.rejects(bindProvider({ ...cli, events: [], reason: "mismatch" }, xml));
  await assert.rejects(bindProvider({ ...simulate("clean"), status: "blocked", reason: "wrong-project" }));
  const changed = xml.replace("96/24s", "97/24s");
  cli.evidence.find(item => item.fixture === "silent-680.fcpxml").sha256 =
    createHash("sha256").update(changed).digest("hex");
  await assert.rejects(() => bindProvider(cli, changed));
});

test("both providers retain the same timeline across recovery trials and authored readback controls", {
  skip: process.platform !== "darwin" && "requires macOS Swift and SQLite",
}, async t => {
  const worker = compileWorker(t);
  for (const provider of [await exercise("clean"), simulate("clean")]) {
    const trials = await replay(worker, provider, xml);
    assert.equal(trials.length, 10);
    const matrix = routeMatrix(trials);
    assert.ok(matrix.every(row => !row.unattended && !row.automatic && !row.assisted));
    assert.deepEqual(trials.filter(row => row.lateEffect || row.priorChanged || row.dispatches > 1)
      .map(row => row.fault), ["delayed", "legacy", "rollback-both"]);
    for (const trial of trials) {
      assert.equal(trial.revision, manifest.revision);
      assert.equal(trial.target, manifest.destination);
      assert.equal(trial.wrongTarget, false);
      assert.equal(trial.readback.terminal, false);
      assert.equal(trial.readback.active, "unknown");
      assert.equal(trial.readback.fields.sourceDigest, "unknown");
      assert.equal(trial.readback.fields.order, trial.route === "cli" && trial.effects === 1 ? "match" : "unknown");
    }
    t.diagnostic(JSON.stringify({ route: trials[0].route, rows: matrix.filter(row => row.trials) }));
  }
});
