import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { corpus } from "./corpus.mjs";
import { replay, matrix } from "./replay.mjs";

const cases = corpus();
const trim = cases.find(c => c.id === "E04");
const hash = raw => createHash("sha256").update(JSON.stringify(raw)).digest("hex");

for (const sample of cases) {
  test(sample.fixtureId + " " + sample.id + " replays twice with stable relationships", () => {
    const saved = structuredClone(sample);
    const a = replay(sample, 1);
    const b = replay(sample, 2);
    assert.deepEqual(sample, saved);
    assert.equal(a.status, "match");
    assert.equal(b.status, "match");
    assert.deepEqual(a.observed, a.expected);
    assert.deepEqual(a.observed, b.observed);
    assert.deepEqual(a.collateral, []);
    assert.notEqual(a.fingerprints.before, b.fingerprints.before);
    for (const key of ["before", "after", "reopened"]) {
      assert.equal(a.fingerprints[key], hash(a.raw[key]));
    }
    assert.notEqual(a.fingerprints.after, a.fingerprints.reopened);
    assert.deepEqual(a.reopenChanges, []);
    assert.equal(a.observed.length === 0, sample.id === "N01");
  });
}

for (const project of ["adjacent", "unrelated"]) {
  test("detect collateral edits to " + project, () => {
    const sample = structuredClone(trim);
    sample.after[project].order = [];
    const result = replay(sample, 1);
    assert.equal(result.status, "mismatch");
    assert.deepEqual(result.collateral, [project]);
  });
}

test("equal source digests cannot hide an occurrence swap", () => {
  const sample = structuredClone(trim);
  sample.after.P.order.reverse();
  assert.equal(replay(sample, 1).status, "mismatch");
});

test("wrong starting and ending values cannot cancel out", () => {
  const sample = structuredClone(trim);
  sample.before.P.o1.source[0]++;
  sample.after.P.o1.source[0]++;
  assert.equal(replay(sample, 1).status, "mismatch");
});

test("incomplete or ambiguous relationships cannot confirm an edit", () => {
  for (const order of [["o1", "o1"], ["o1", "missing"]]) {
    const sample = structuredClone(trim);
    sample.after.P.order = order;
    assert.equal(replay(sample, 1).status, "unknown");
  }
});

test("sanitized matrix includes confounders, negative controls and native limits", () => {
  const report = matrix();
  assert.deepEqual(report, matrix());
  assert.equal(report.cases.length, 26);
  assert.equal(report.cases.every(c => c.runs.length === 2 && c.repeatable), true);
  assert.ok(report.controls.length >= 5);
  assert.ok(report.controls.every(c => c.status !== "match"));
  assert.equal(report.native, "BLOCKED");
  assert.equal(report.canonical, false);
  assert.deepEqual(report.confounders, ["rowId", "timestamp", "cache"]);
  assert.doesNotMatch(JSON.stringify(report), /\/Users\/|file:|\.fcpbundle|\/tmp\//);
});
