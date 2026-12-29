import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";

test("publish a complete toy recovery matrix without native authorization", () => {
  const report = JSON.parse(execFileSync(process.execPath, ["tests/research/team-d/report.mjs"],
    { stdio: "pipe", encoding: "utf8" }));
  assert.equal(report.build, "toy-A");
  assert.equal(report.macOS, "toy-os");
  assert.equal(report.fps, 24);
  assert.equal(report.decisions.nativeClone, "BLOCKED");
  assert.equal(report.decisions.production, "NO-GO");
  assert.equal(report.decisions.toy, "GO");
  assert.deepEqual(report.totals, { "verified-toy": 4, restored: 24, denied: 15 });
  assert.ok(report.cases.every(c => c.discarded && c.originalAfter === c.baselineRevision));
  assert.equal(report.cases.filter(c => c.status === "restored" && c.attempts === 0).length, 8);
  assert.doesNotMatch(JSON.stringify(report), /\/Users\/|\/tmp\/|\.fcpbundle|\/var\//);
});
