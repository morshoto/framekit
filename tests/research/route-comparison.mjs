import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { simulate } from "../../scripts/research/prior-art/assembly.mjs";
import { exercise, manifest, profiles } from "../../scripts/research/public-surface/library.mjs";
import { compare } from "./observation/readback.mjs";
import { boundRecoveryTrial } from "./same-account/client-loss.mjs";

// Only the two clean, locally generated simulations share this manifest.
// A receipt for one fixture must never seed the other fixture's recovery trial.
export async function bindProvider(run, xml) {
  assert.equal(run.native, false);
  assert.equal(run.scenario, "clean");
  assert.equal(run.target, manifest.destination);
  assert.equal(run.revision, manifest.revision);
  const cli = run.route === "fcptool-simulation";
  if (cli) {
    assert.deepEqual(run, await exercise("clean"));
    assert.equal(run.build, profiles.reported.build);
    assert.equal(run.qualification, "simulation-only");
    assert.equal(run.ownership, "released");
    assert.equal(run.lastConfirmed, "open-requested");
    assert.equal(run.contents, "fixture-match");
    const exports = run.evidence.filter(item => item.fixture === "silent-680.fcpxml");
    assert.equal(exports.length, 1);
    assert.equal(exports[0].sha256, createHash("sha256").update(xml).digest("hex"));
  } else {
    assert.equal(run.route, "xml-free");
    const reference = simulate("clean");
    assert.deepEqual(run, reference);
    assert.equal(run.lastConfirmed, "verify-undo");
    assert.deepEqual(run.assembled, manifest.occurrences);
    assert.deepEqual(run.observed, manifest.occurrences);
    assert.equal(run.priorPreserved, true);
  }
  return { route: cli ? "cli" : "ax", job: run.job, attempt: run.attempt, build: run.build,
    destination: run.target, revision: run.revision, timeline: manifest };
}

const faults = {
  disconnect: "disconnect", before: "worker-death", after: "worker-death", lost: "disconnect",
  duplicate: "duplicate-request", delayed: "disconnect", legacy: "other-active",
  restart: "restart", rollback: "restart", "rollback-both": "restart",
};

export async function replay(worker, run, xml) {
  const provider = await bindProvider(run, xml);
  const trials = [];
  for (const [fault, scenario] of Object.entries(faults)) {
    const binding = { ...provider, attempt: provider.attempt + "-" + fault };
    const row = await boundRecoveryTrial(worker, binding, fault);
    const cli = row.route === "cli";
    const envelope = { route: cli ? "closed-cli" : "ax", operation: row.job, attempt: row.attempt, sample: 1 };
    // Replay an authored export as a comparison control. The receiver does
    // not produce XML or independent active-project evidence.
    const readback = compare(manifest, envelope, cli && row.effects === 1
      ? { ...envelope, closed: true, xml } : null);
    const approved = row.evidence.filter(event => event.origin === "approved");
    trials.push({
      route: cli ? "cli" : "xml-free", scenario, fault, mode: "simulation",
      build: row.build, job: row.job, attempt: row.attempt, revision: binding.revision,
      target: row.target, elapsedMs: row.elapsedMs, focusChanges: row.focusSensitiveActions,
      interventions: row.interventions, dispatches: row.sends, effects: row.effects,
      projects: cli ? row.effects : 0, lastStage: row.stage, evidence: [row.binding],
      wrongTarget: approved.some(event => event.destination !== manifest.destination || event.xmlDigest !== manifest.revision),
      priorChanged: !row.unrelatedIntact, lateEffect: row.beforeReconnect !== row.effects,
      warnings: row.warnings, unknowns: row.unknowns, readback,
    });
  }
  return trials;
}
