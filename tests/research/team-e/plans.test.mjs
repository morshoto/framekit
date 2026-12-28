import assert from "node:assert/strict";
import test from "node:test";
import { observation, toIr } from "./mapping.mjs";
import { plan, compare } from "./plans.mjs";
import { expected } from "./oracle.mjs";

for (const id of ["micro", "silent-680", "connected"]) {
  test(id + " matches the independent baseline", () => {
    assert.equal(compare(expected(id), toIr(observation(id))).status, "match");
  });
  for (const operation of ["marker", "trim", "reorder"]) {
    if (id === "connected" && operation === "reorder") continue;
    test(id + " dry-run " + operation + " matches the independent postcondition", () => {
      const source = observation(id);
      const saved = structuredClone(source);
      const result = plan(source, { operation, revision: "r1" });
      assert.deepEqual(source, saved);
      assert.equal(result.executable, false);
      assert.ok(result.preconditions.length && result.invariants.length);
      assert.deepEqual(result.affected, operation === "marker" ? ["o1", "m1"]
        : operation === "trim" ? [id === "silent-680" ? "o9" : "o2", "Q"] : ["o1", "o2"]);
      assert.equal(compare(expected(id, operation), result.predicted).status, "match");
      assert.doesNotMatch(JSON.stringify(result), /<fcpxml|executeToken|sqlite3|UPDATE /);
    });
  }
}

for (const [name, change] of [
  ["wrong source", t => t.timeline.resources[0].sourceDigest = "f".repeat(64)],
  ["one frame", t => t.timeline.sequence.occurrences[0].durationTime.value = "23"],
  ["lost connection", t => delete t.timeline.sequence.occurrences.at(-1).attachedTo],
  ["unrelated project", t => t.raw.siblings.unrelated = "changed"],
  ["role", t => t.timeline.sequence.occurrences.at(-1).role = "audio"],
  ["unknown data", t => t.raw.opaque.unknown.pop()],
]) test("independent comparison detects " + name, () => {
  const candidate = toIr(observation("connected"));
  change(candidate);
  assert.equal(compare(expected("connected"), candidate).status, "mismatch");
});

for (const [reason, mutate] of [
  ["stale", (s, r) => r.revision = "r0"],
  ["stale", s => s.revision.sequence++],
  ["ambiguous", s => s.clips[1].id = "o1"],
  ["unsupported", (s, r) => r.operation = "delete"],
  ["unsupported", (s, r) => r.sideEffects = ["rename"]],
  ["unsupported", (s, r) => r.frames = 2],
  ["unsupported", s => s.clips[0].unknownEffect = true],
  ["unsupported", s => s.siblings.unrelated = "different"],
]) test("reject " + reason + " " + mutate, () => {
  const source = observation("micro");
  const request = { operation: "trim", revision: "r1" };
  mutate(source, request);
  assert.throws(() => plan(source, request), new RegExp(reason));
});

test("do not move a parent and implicitly move its connected clip", () => {
  assert.throws(() => plan(observation("connected"), { operation: "reorder", revision: "r1" }), /unsupported/);
});

test("matching raw and IR still fail against independent source and frame truth", () => {
  for (const change of [
    s => s.resources[0].digest = "a".repeat(64),
    s => s.clips[0].inFrame++,
    s => s.clips.pop(),
    s => s.siblings.unrelated = "changed",
  ]) {
    const s = observation("connected");
    change(s);
    const candidate = toIr(s);
    assert.ok(candidate.timeline);
    const result = compare(expected("connected"), candidate);
    assert.equal(result.status, "mismatch");
    assert.ok(!result.differences.includes("observation"));
  }
});

test("a new opaque clip field cannot be certified by the old oracle", () => {
  const s = observation("micro");
  s.clips[0].unclassified = 1;
  assert.notEqual(compare(expected("micro"), toIr(s)).status, "match");
});

test("report has internally consistent fault pairs and independent detections", async () => {
  const { execFileSync } = await import("node:child_process");
  const report = JSON.parse(execFileSync(process.execPath,
    ["--import", "tsx", "tests/research/team-e/report.mjs"]));
  assert.deepEqual(report.controls.map(c => c.differences), [["resources"], ["sequence"], ["sequence"], ["siblings"]]);
});
