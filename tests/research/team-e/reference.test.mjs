import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { observation } from "./mapping.mjs";
import { plan } from "./plans.mjs";
import { reference, compareXml } from "./reference.mjs";

for (const id of ["micro", "silent-680"]) {
  for (const operation of ["marker", "trim", "reorder"]) {
    test(id + " " + operation + " agrees with the independent XML projection", () => {
      const { predicted } = plan(observation(id), { operation, revision: "r1" });
      const xml = reference(id, operation);
      const result = compareXml(predicted.timeline, xml);
      assert.equal(result.status, "match");
      assert.equal(result.coverage.sourceIdentity, "ambiguous");
      assert.equal(result.coverage.roles, "unsupported");
      assert.equal(result.coverage.time, "exact");
      assert.equal(compareXml(predicted.timeline, xml.replace("S.mov", "wrong.mov")).status, "mismatch");
      assert.equal(compareXml(predicted.timeline, xml.replace('offset="0s"', 'offset="1/24s"')).status, "mismatch");
    });
  }
}

test("XML readback does not certify the connection from a lane alone", () => {
  const result = compareXml(plan(observation("connected"), { operation: "marker", revision: "r1" }).predicted.timeline,
    reference("connected", "marker"));
  assert.notEqual(result.status, "match");
  assert.notEqual(result.coverage.connections, "exact");
});

test("report separates XML-free comparisons, partial reference and native limits", () => {
  const report = JSON.parse(execFileSync(process.execPath,
    ["--import", "tsx", "tests/research/team-e/report.mjs"]));
  assert.equal(report.cases.length, 8);
  assert.ok(report.cases.every(c => c.comparison.status === "match" && c.plan.executable === false));
  assert.deepEqual(report.controls.map(c => c.status), Array(4).fill("mismatch"));
  assert.equal(report.native, "BLOCKED");
  assert.equal(report.canonical, false);
  assert.doesNotMatch(JSON.stringify(report), /\/Users\/|\.fcpbundle|\/tmp\/|<fcpxml/);
});
