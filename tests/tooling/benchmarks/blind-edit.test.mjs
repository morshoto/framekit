import assert from "node:assert/strict";
import test from "node:test";
import { scoreEdit, planDigest } from "../../../scripts/benchmarks/ai-editing/blind-edit.mjs";

const source = "a".repeat(64);
const span = (start, end) => ({ source, start, end });
const rubric = {
  sources: { [source]: 90 }, duration: [45, 65], absent: ["missing"],
  forbidden: [span(0, 10), span(40, 50)],
  required: [{ action: "move", ...span(10, 40) }, { action: "hold", ...span(50, 80) }],
};
const frames = [
  { id: "one", source, frame: 20 }, { id: "two", source, frame: 60 },
];
const plan = {
  stage: "first", interventions: 0, missing: ["missing"],
  selections: [
    { ...span(10, 40), evidence: [{ action: "move", id: "one" }] },
    { ...span(50, 80), evidence: [{ action: "hold", id: "two" }] },
  ],
};
const review = { digest: planDigest(plan), order: true, pacing: true, fit: true };
const score = (p, r = review) => scoreEdit(rubric, frames, p, r);

test("blind editorial review is bound to the exact proposal and independent of rendering", () => {
  assert.equal(score(plan).unaided, true);
  assert.equal(score(plan, null).creative, "unreviewed");
  assert.equal(score(plan, { ...review, pacing: false }).creative, "rejected");
  const shortened = structuredClone(plan);
  shortened.selections[1].end -= 2;
  assert.equal(score(shortened).creative, "unreviewed");
  assert.equal(score(shortened, { ...review, digest: planDigest(shortened) }).unaided, true);
});

for (const [name, change] of Object.entries({
  empty: p => { p.selections = []; },
  invented: p => { p.selections[0].source = "b".repeat(64); },
  overrun: p => { p.selections[1].end = 91; },
  forbidden: p => { p.selections[0].start--; },
  unsupported: p => { p.selections[1].evidence[0].id = "one"; },
  missing: p => { p.missing = []; },
  extra: p => { p.missing.push("move"); },
  replay: p => { p.selections.push(p.selections[0]); },
  order: p => { p.selections.reverse(); },
  short: p => { p.selections[0].end -= 7; },
  padding: p => { p.selections[1].end += 3; },
  fractional: p => { p.selections[0].start += 0.5; },
  unlabeled: p => { p.selections[0].evidence = []; },
  fabricated: p => { p.selections[0].evidence.push({ action: "missing", id: "one" }); },
})) {
  test("blind rubric rejects " + name + " even with positive review", () => {
    const changed = structuredClone(plan);
    change(changed);
    assert.equal(score(changed, { ...review, digest: planDigest(changed) }).creative, "rejected");
  });
}

test("a continuous shot may support both actions without a shot count target", () => {
  const continuous = { ...plan, selections: [{ ...span(10, 70), evidence: plan.selections.flatMap(s => s.evidence) }] };
  const key = { ...rubric, forbidden: [], required: [rubric.required[0], { action: "hold", ...span(40, 70) }] };
  assert.equal(scoreEdit(key, frames, continuous, { ...review, digest: planDigest(continuous) }).unaided, true);
});

test("revision and rescue never supply first-pass credit", () => {
  for (const stage of ["revision", "rescue"]) {
    const changed = { ...plan, stage, interventions: 1 };
    const result = score(changed, { ...review, digest: planDigest(changed) });
    assert.equal(result.creative, "accepted");
    assert.equal(result.unaided, false);
  }
  assert.throws(() => score({ ...plan, interventions: 1 }), /intervention/);
  assert.throws(() => scoreEdit(rubric, [...frames, frames[0]], plan), /frame/);
});
