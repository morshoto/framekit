import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { analyzeWorkspaceBoundaries, FRAMEKIT_PACKAGES, FRAMEKIT_BOUNDARY_POLICY } from "../../../scripts/boundary-policy.mjs";
import { decide } from "./policy.mjs";

const ready = {
  build: "toy-A", os: "toy-os", model: "toy-1", operation: "marker",
  ownership: "closed-exclusive", independent: true, alias: false,
  sidecars: "absent", baseline: "a".repeat(64), source: "a".repeat(64), backup: "a".repeat(64),
};

test("only two operations on the exact toy build are eligible", () => {
  for (const operation of ["marker", "trim-one-frame"]) {
    assert.equal(decide({ ...ready, operation }), "simulate");
  }
  for (const key of Object.keys(ready)) {
    const incomplete = { ...ready };
    delete incomplete[key];
    assert.notEqual(decide(incomplete), "simulate", key);
  }
  assert.notEqual(decide(null), "simulate");
  assert.notEqual(decide({ ...ready, source: "", backup: "", baseline: "" }), "simulate");
});

for (const [key, value, reason] of [
  ["build", "10.7.1", "build"], ["os", "other", "build"], ["model", "unknown", "model"],
  ["operation", "trim", "operation"], ["operation", "undo", "operation"],
  ["ownership", "open", "ownership"], ["ownership", "uncertain", "ownership"],
  ["independent", false, "shared"], ["alias", true, "alias"],
  ["sidecars", "inconsistent", "sidecars"], ["sidecars", "unknown", "sidecars"],
  ["source", "b".repeat(64), "baseline"], ["backup", null, "backup"],
  ["backup", "b".repeat(64), "backup"],
]) test("deny " + key + "=" + value, () => {
  assert.equal(decide({ ...ready, [key]: value }), reason);
});

test("production entrypoints cannot select the research writer", async () => {
  const policy = FRAMEKIT_BOUNDARY_POLICY;
  const result = await analyzeWorkspaceBoundaries({ rootDir: process.cwd(), packages: FRAMEKIT_PACKAGES, policy });
  assert.equal(result.violations.length, 0);
  assert.ok(result.edges.length > 0);
  assert.ok(result.edges.every(e => !e.target?.includes("tests/research/team-d")));
  for (const name of ["sqlite-experiment.ts", "sqlite-materialization.ts"]) {
    assert.ok(policy.experimentalModules.includes("adapters/final-cut/typescript/src/" + name));
  }
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  assert.deepEqual(pkg.files, ["bin", "dist-package", "NOTICE"]);
  assert.doesNotMatch(JSON.stringify(pkg.exports), /team-d|research/);
});
