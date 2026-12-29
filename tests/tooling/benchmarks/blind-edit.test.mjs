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

test("recheck sealed reviewer evidence without rescoring or disclosing paths", async t => {
  const { mkdtempSync, rmSync, writeFileSync, symlinkSync, linkSync, unlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { verifyReceipt } = await import("../../../scripts/benchmarks/ai-editing/verify-receipt.mjs");
  const root = mkdtempSync(join(tmpdir(), "blind-receipt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const identity = { commit: "a".repeat(40), tree: "b".repeat(40), sha256: "c".repeat(64) };
  const cases = [1, 2, 3, 4].map(slot => ({ slot, votes: [{ reviewer: 1 }, { reviewer: 2 }] }));
  const receipts = { private: planDigest("original") };
  const record = { commit: identity.commit, tree: identity.tree, archive: identity.sha256, cases, receipts };
  const check = (input = record, pins = {}) => verifyReceipt(root, Buffer.from(JSON.stringify(input)),
    { ...identity, receipt: planDigest(input), ...pins });
  writeFileSync(join(root, "private"), JSON.stringify("original"));
  assert.deepEqual(check(), { integrity: "PASS", cases: 4, files: 1 });
  for (const key of ["commit", "tree", "sha256", "receipt"]) {
    assert.equal(check(record, { [key]: "0".repeat(key === "tree" || key === "commit" ? 40 : 64) }).integrity, "BLOCKED");
  }
  symlinkSync("private", join(root, "alias"));
  for (const invalid of [{ cases: cases.slice(1) }, { cases: [...cases.slice(1), cases[1]] },
    { cases: [{ slot: 1, votes: [{ reviewer: 1 }, { reviewer: 1 }] }, ...cases.slice(1)] },
    { receipts: {} }, ...["missing", "../private", "alias"].map(key => ({ receipts: { [key]: receipts.private } }))]) {
    assert.equal(check({ ...record, ...invalid }).integrity, "BLOCKED");
  }
  linkSync(join(root, "private"), join(root, "hard-link"));
  assert.deepEqual(check(), { integrity: "BLOCKED" });
  unlinkSync(join(root, "hard-link"));
  assert.equal(check().integrity, "PASS");
  writeFileSync(join(root, "private"), "changed");
  assert.deepEqual(check(), { integrity: "BLOCKED" });
});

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

test("observation accounting requires complete source-bound receipts per dispatch", async () => {
  const { auditObservationTrace } = await import("../../../scripts/benchmarks/ai-editing/observation-trace.mjs");
  const revision = { id: "r", sequence: 1, timestamp: "t" };
  const mediaId = "video";
  const observation = { frameId: "sha256:" + source, pageId: "sha256:" + "b".repeat(64),
    sourceDigest: source, start: 2, end: 3, kind: "unknown", confidence: null };
  const id = "sha256:" + planDigest([observation.pageId, observation.frameId]);
  const frameReview = { expectedRevision: revision, mediaId, observation };
  const receipt = { revision, mediaId, sourceDigest: source, missingActions: ["move"],
    decisions: [{ id, frameId: observation.frameId, validation: "accepted", decision: "insufficient_context",
      mediaId, sourceDigest: source, nextAction: "Inspect motion" }],
    observationTrace: [{ id, origin: "planner", reason: "insufficient_context", disposition: "unresolved",
      source: { status: "bound", mediaId, sourceDigest: source, frameId: observation.frameId, start: 2, end: 3,
        timebase: { value: "1", timescale: "30" } } }] };
  const call = data => ({ name: "rough-cut.plan", args: { projectId: "p", frameReview },
    r: { content: [{ type: "text", text: JSON.stringify(data) }] } });
  const good = call(receipt);
  assert.deepEqual(auditObservationTrace([good]), { explained: 1, submitted: 1, pass: true });
  assert.deepEqual(auditObservationTrace([{ args: { frameReview: { supportsImages: false } } }]),
    { explained: 0, submitted: 0, pass: null });
  for (const change of [
    data => { data.observationTrace[0].id = observation.frameId; },
    data => { data.observationTrace[0].origin = "agent"; },
    data => { data.observationTrace[0].source.end++; },
    data => { data.revision.sequence++; },
    data => { delete data.missingActions; },
    data => { delete data.decisions[0].nextAction; },
    data => { data.observationTrace.push(data.observationTrace[0]); },
    data => { data.observationTrace[0].reason = "selected"; },
  ]) {
    const copy = structuredClone(receipt);
    change(copy);
    assert.equal(auditObservationTrace([call(copy)]).explained, 0);
  }
  assert.deepEqual(auditObservationTrace([good, good]), { explained: 1, submitted: 2, pass: false });
  const batchId = "sha256:" + "c".repeat(64);
  const batch = structuredClone(receipt);
  batch.batchId = batchId;
  batch.decisions[0].id = batch.observationTrace[0].id = "sha256:" + planDigest([batchId, 0]);
  const retry = { ...call(batch), args: { projectId: "p",
    frameReview: { expectedRevision: revision, mediaId, observations: [observation] } } };
  assert.deepEqual(auditObservationTrace([retry, retry]), { explained: 1, submitted: 1, pass: true });
  const unrelated = structuredClone(retry);
  unrelated.args.projectId = "other";
  assert.deepEqual(auditObservationTrace([retry, unrelated]), { explained: 1, submitted: 2, pass: false });
  assert.deepEqual(auditObservationTrace([good, { ...good, r: undefined }, { ...good, r: { isError: true } }]),
    { explained: 1, submitted: 3, pass: false });
});

test("selected traces require the submitted interpretation and source interval in the shot", async () => {
  const { auditObservationTrace } = await import("../../../scripts/benchmarks/ai-editing/observation-trace.mjs");
  const revision = { id: "r", sequence: 1, timestamp: "t" };
  const mediaId = "video";
  const observation = { frameId: "sha256:" + source, pageId: "sha256:" + "b".repeat(64),
    sourceDigest: source, start: 2, end: 3, kind: "interpretation", label: "move", confidence: 0.8 };
  const id = "sha256:" + planDigest([observation.pageId, observation.frameId]);
  const evidence = { frameId: observation.frameId, mediaId, sourceDigest: source };
  const timebase = { value: "1", timescale: "30" };
  const shot = { ...observation, mediaId, revision, timebase };
  const audit = (change, shotOrder = 1, label = observation.label) => {
    const receipt = { revision, mediaId, sourceDigest: source, missingActions: [],
      decisions: [{ ...evidence, id, validation: "accepted", decision: "selected", nextAction: "Review timing" }],
      observationTrace: [{ id, origin: "planner", reason: "selected", disposition: "selected", shotOrder,
        source: { ...evidence, status: "bound", start: 2, end: 3, timebase } }],
      shots: [{ observation: { ...shot, ...change } }] };
    return auditObservationTrace([{ name: "rough-cut.plan",
      args: { projectId: "p", frameReview: { expectedRevision: revision, mediaId, observation: { ...observation, label } } },
      r: { content: [{ type: "text", text: JSON.stringify(receipt) }] } }]);
  };
  assert.deepEqual(audit({}), { explained: 1, submitted: 1, pass: true });
  const failed = { explained: 0, submitted: 1, pass: false };
  for (const change of [{ end: 4 }, { start: undefined }, { label: "hold" }, { kind: "unknown" },
    { confidence: 0 }, { timebase: { ...timebase, timescale: "60" } }, { revision: { ...revision, sequence: 2 } }]) {
    assert.deepEqual(audit(change), failed, JSON.stringify(change));
  }
  assert.deepEqual(audit({}, "1"), failed);
  assert.deepEqual(audit({}, 1, " move "), { explained: 1, submitted: 1, pass: true });
  assert.deepEqual(audit({}, 1, "Move"), failed);
  assert.deepEqual(audit({ label: "move now" }, 1, "move  now"), failed);
});
