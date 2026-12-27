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

for (const [name, [reason, change]] of Object.entries({
  empty: ["required-actions", p => { p.selections = []; }],
  invented: ["range", p => { p.selections[0].source = "b".repeat(64); }],
  overrun: ["range", p => { p.selections[1].end = 91; }],
  forbidden: ["forbidden", p => { p.selections[0].start--; }],
  unsupported: ["action-evidence", p => { p.selections[1].evidence[0].id = "one"; }],
  missing: ["missing-actions", p => { p.missing = []; }],
  extra: ["missing-actions", p => { p.missing.push("move"); }],
  replay: ["replay", p => { p.selections.push(p.selections[0]); }],
  order: ["action-evidence", p => { p.selections.reverse(); }],
  short: ["coverage", p => { p.selections[0].end -= 7; }],
  padding: ["boundary", p => { p.selections[1].end += 3; }],
  fractional: ["range", p => { p.selections[0].start += 0.5; }],
  unlabeled: ["unlabeled", p => { p.selections[0].evidence = []; }],
  fabricated: ["action-evidence", p => { p.selections[0].evidence.push({ action: "missing", id: "one" }); }],
})) {
  test("blind rubric rejects " + name + " even with positive review", () => {
    const changed = structuredClone(plan);
    change(changed);
    const result = score(changed, { ...review, digest: planDigest(changed) });
    assert.equal(result.creative, "rejected");
    assert.ok(result.failures.includes(reason), JSON.stringify(result.failures));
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

test("declared evidence order cannot reverse playback inside one shot", () => {
  const actions = ["prepare", "cross", "hold", "card"];
  const key = {
    ...rubric, forbidden: [], duration: [40, 40],
    required: [0, 20, 10, 30].map((start, i) => ({
      action: actions[i], ...span(start, start + 10),
    })),
  };
  const ledger = key.required.map(({ action, start }) => ({ id: action, source, frame: start + 4 }));
  const proposal = {
    ...plan,
    selections: [{ ...span(0, 40), evidence: actions.map(action => ({ action, id: action })) }],
  };
  const vote = { ...review, digest: planDigest(proposal) };
  const result = scoreEdit(key, ledger, proposal, vote);
  assert.equal(result.creative, "rejected");
  assert.ok(result.failures.includes("playback-order"));
  // Cuts may intentionally present different source ranges in a new order.
  const cut = { ...proposal, selections: key.required.map(({ action, start, end }) => ({
    ...span(start, end), evidence: [{ action, id: action }],
  })) };
  assert.equal(scoreEdit(key, ledger, cut, { ...vote, digest: planDigest(cut) }).unaided, true);
});

test("missing actions require a list of exact labels", () => {
  const key = { ...rubric, absent: ["A", "B"] };
  for (const missing of ["AB", null, ["B", "A"]]) {
    const proposal = { ...plan, missing };
    const vote = { ...review, digest: planDigest(proposal) };
    const result = scoreEdit(key, frames, proposal, vote);
    assert.deepEqual(result.failures, Array.isArray(missing) ? [] : ["missing-actions"]);
  }
});

test("coverage requires at least 80% even within boundary tolerance", () => {
  const key = {
    ...rubric, duration: [7, 10],
    required: [{ action: "move", ...span(15, 25) }],
  };
  for (const start of [15, 16]) {
    const shot = { ...span(start, 23), evidence: plan.selections[0].evidence };
    const proposal = { ...plan, selections: [shot] };
    const vote = { ...review, digest: planDigest(proposal) };
    const result = scoreEdit(key, frames, proposal, vote);
    assert.deepEqual(result.failures, start === 15 ? [] : ["coverage"]);
  }
});
