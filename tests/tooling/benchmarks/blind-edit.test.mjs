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

const measure = async calls => {
  const { measureBlindRun } = await import("../../../scripts/benchmarks/ai-editing/blind-run.mjs");
  return measureBlindRun(calls);
};
function call(t, frameReview, result = {}, images = 0) {
  const content = [{ type: "text", text: JSON.stringify(result) }];
  for (let i = 0; i < images; i++) content.push({ type: "image", data: "YWJj" });
  return { name: "rough-cut.plan", args: { frameReview }, t, ms: 10, r: { content } };
}

test("blind trace counts failed attempts, page calls and first returned image", async () => {
  const failed = call(100, { indexOnly: true }, { message: "失敗" });
  failed.r.isError = true;
  const calls = [failed, call(200, { indexOnly: true, cursor: "next" }),
    call(300, { positions: [{}] }, {}, 2)];
  const result = await measure(calls);
  assert.equal(result.firstImageMs, 210);
  assert.equal(result.indexCalls, 2);
  assert.equal(result.calls, 3);
  assert.equal(result.errors, 1);
  assert.equal(result.images, 2);
  assert.equal(result.requestBytes, calls.reduce((n, { name, args }) =>
    n + Buffer.byteLength(JSON.stringify({ name, arguments: args })), 0));
  assert.equal(result.responseBytes, calls.reduce((n, c) => n + Buffer.byteLength(JSON.stringify(c.r)), 0));
  assert.equal(result.explainedFraction, null);
  assert.equal((await measure([failed])).firstImageMs, null);
  await assert.rejects(measure([]), /empty/i);
});

test("each observation needs its own matching decision in its submission", async () => {
  const observations = [{ frameId: "a" }, { frameId: "b" }];
  const a = { frameId: "a", decision: "selected", nextAction: "review" };
  const b = { ...a, frameId: "b", decision: "redundant" };
  const submit = decisions => call(0, { observations }, { decisions });
  assert.equal((await measure([submit([a, b])])).explainedFraction, 1);
  assert.equal((await measure([submit([a, a])])).explainedFraction, 0.5);
  assert.equal((await measure([submit([a, { ...b, decision: "" }])])).explainedFraction, 0.5);
  assert.equal((await measure([submit([a, b, b])])).explainedFraction, 0);
  assert.equal((await measure([submit([]), call(20, { replan: true }, { decisions: [a, b] })])).explainedFraction, 0);
});

test("image pagination does not consume the index budget", async () => {
  const result = await measure([call(0, { cursor: "images" }, {}, 1),
    call(20, { cursor: "index", indexOnly: true })]);
  assert.equal(result.indexCalls, 1);
});

test("receipt replay counts as traffic but cannot dilute unexplained submissions", async () => {
  const review = { observations: [{ frameId: "a" }] };
  const decisions = [{ frameId: "a", decision: "selected", nextAction: "review" }];
  const failed = call(0, review);
  failed.r.isError = true;
  const batch = (t, batchId) => call(t, review, { batchId, decisions });
  const calls = [failed, batch(10, "one"), batch(20, "one")];
  const result = await measure(calls);
  assert.equal(result.calls, 3);
  assert.equal(result.explainedFraction, 1 / 2);
  assert.equal(result.replayedBatches, 1);
  assert.equal((await measure([...calls, batch(30, "two")])).explainedFraction, 2 / 3);
});

test("follow-up targets distinguish exact boundaries and unavailable evidence", async () => {
  const fast = await measure([call(0, { indexOnly: true }), call(29990, { indexOnly: true }, {}, 1)]);
  assert.deepEqual(fast.targets, { firstImage: true, index: true, calls: true, explanations: null });
  const late = await measure(Array.from({ length: 30 }, (_, i) =>
    call(i * 1100, { indexOnly: true }, {}, i === 29 ? 1 : 0)));
  assert.deepEqual(late.targets, { firstImage: false, index: false, calls: false, explanations: null });
  assert.equal((await measure([call(0, {})])).targets.firstImage, false);
});

test("frozen review scores creative and UX axes independently for matching artifacts", async () => {
  const { scoreBlindReview } = await import("../../../scripts/benchmarks/ai-editing/blind-run.mjs");
  const artifact = { plan: "p", mp4: "m" };
  const yes = [true, true, true, true, true];
  const vote = { ...artifact, beats: yes.slice(1), order: true, missing: true, clean: true,
    pacing: 4, continuity: 4, fit: 4, schema: yes, visual: [false, ...yes.slice(1)] };
  const result = scoreBlindReview(artifact, vote);
  assert.deepEqual(result.creative, { score: 100, pass: true });
  assert.deepEqual(result.schema, { score: 10, pass: true });
  assert.deepEqual(result.visual, { score: 8, pass: false });
  assert.equal(result.planning, null);
  assert.deepEqual(scoreBlindReview(artifact, { ...vote, pacing: 1 }).creative, { score: 85, pass: false });
  assert.equal(scoreBlindReview(artifact, { ...vote, mp4: "other" }), null);
  assert.equal(scoreBlindReview(artifact, { ...vote, plan: "other" }), null);
  assert.equal(scoreBlindReview(artifact, { ...vote, fit: undefined }).creative, null);
  assert.equal(scoreBlindReview(artifact, { ...vote, beats: Array(4) }).creative, null);
  assert.equal(scoreBlindReview(artifact, { ...vote, pacing: 5 }).creative, null);
});

test("a recycled receipt cannot hide a different submission", async () => {
  const batch = (t, frameId) => call(t, { observations: [{ frameId }] }, {
    batchId: "same", decisions: [{ frameId, decision: "selected", nextAction: "review" }],
  });
  const result = await measure([batch(0, "a"), batch(10, "b")]);
  assert.equal(result.submitted, 2);
  assert.equal(result.explained, 1);
  assert.equal(result.targets.explanations, false);
});

test("a missing receipt body leaves observations unexplained", async () => {
  const empty = call(0, { observation: { frameId: "a" } });
  empty.r.content = [];
  assert.equal((await measure([empty])).explainedFraction, 0);
});

test("elapsed time covers overlapping calls and rejects invalid clocks", async () => {
  const slow = { ...call(0, {}, {}, 1), ms: 40000 };
  const result = await measure([slow, call(100, {}, {}, 1)]);
  assert.equal(result.firstImageMs, 110);
  assert.equal(result.elapsedMs, 40000);
  await assert.rejects(measure([call(-1, {})]), /timing/);
  await assert.rejects(measure([call(0, {}), call(Number.MAX_SAFE_INTEGER, {})]), /timing/);
});

test("qualification requires assigned independent votes on the pinned installed run", async () => {
  const { scoreQualifiedReview } = await import("../../../scripts/benchmarks/ai-editing/blind-run.mjs");
  const pin = { archive: "a".repeat(64), commit: "b".repeat(40), tree: "c".repeat(40),
    version: "0.3.5", caseId: "opaque", stage: "first", reviewer: "independent" };
  const run = { archive: pin.archive, commit: pin.commit, tree: pin.tree, version: pin.version,
    caseId: pin.caseId, stage: pin.stage, generators: ["editor"], installedMatch: true,
    runtimeCommit: pin.commit, plan: "d".repeat(64), mp4: "e".repeat(64), log: "f".repeat(64) };
  const vote = { ...pin, plan: run.plan, mp4: run.mp4, log: run.log,
    beats: [true, true, true, true], order: true, clean: true, missing: true,
    pacing: 4, continuity: 4, fit: 4, planning: Array(5).fill(true) };
  assert.equal(scoreQualifiedReview(pin, run, vote).creative.score, 100);
  for (const change of [{ archive: run.mp4 }, { commit: run.tree }, { tree: run.archive },
    { version: "0.3.4" }, { caseId: "other" }, { stage: "revision" }, { installedMatch: false },
    { runtimeCommit: "old" }, { generators: [] }, { generators: ["editor", pin.reviewer] },
    { plan: run.mp4 }, { mp4: run.plan }, { log: run.plan }]) {
    assert.equal(scoreQualifiedReview(pin, { ...run, ...change }, vote), null);
  }
  for (const stage of ["replay", "control"]) {
    assert.equal(scoreQualifiedReview({ ...pin, stage }, { ...run, stage }, { ...vote, stage }), null);
  }
  assert.equal(scoreQualifiedReview(pin, run, { ...vote, reviewer: "other" }), null);
  assert.equal(scoreQualifiedReview(pin, { ...run, mp4: "x" }, { ...vote, mp4: "x" }), null);
});

import { measureBlindRun, measureBlindRunV2 } from "../../../scripts/benchmarks/ai-editing/blind-run.mjs";
// Public synthetic scoring projections, #1356 issuecomment-8151487659.
// Ordinal times are only for correlating the requests.
import transcripts from "./blind-transcripts.json" with { type: "json" };

test("both versions reproduce Team A's negative and positive receipts", () => {
  for (const measure of [measureBlindRun, measureBlindRunV2]) {
    for (const [trace, count] of [[transcripts.negative, 0], [transcripts.positive, 3]]) {
      const result = measure(trace);
      assert.equal(result.submitted, 3);
      assert.equal(result.explained, count);
    }
  }
});

test("v2 includes ordinary pages and cursors in the frozen index budget", () => {
  const trace = [{}, { cursor: "next" }, { indexOnly: true }, { positions: [] },
    { targetSeconds: 0 }, { replan: true }, { motion: {} }].map((review, i) => call(i, review));
  assert.equal(measureBlindRun(trace).indexCalls, 1);
  const result = measureBlindRunV2(trace);
  assert.equal(result.indexCalls, 3);
  assert.equal(result.targets.index, false);
  assert.equal(result.targets.explanations, null);
});

test("v2 retains unanswered dispatches and retries without inventing responses", () => {
  const good = transcripts.positive[0];
  const { name, args } = good;
  const result = measureBlindRunV2([{ name, args, t: 0, cancelled: true }, good,
    { name, args, t: 2 }]);
  assert.equal(result.calls, 3);
  assert.equal(result.cancelled, 1);
  assert.equal(result.unanswered, 2);
  assert.equal(result.unansweredObservations, 2);
  assert.equal(result.elapsedLowerBoundMs, 2);
  assert.equal(result.targets.firstImage, null);
  assert.equal(result.targets.explanations, null);
  assert.equal(result.errors, 0);
  assert.equal(result.elapsedMs, null);
  assert.equal(result.responseBytes, Buffer.byteLength(JSON.stringify(good.r)));
  assert.equal(result.explainedFraction, 1);
  assert.equal(measureBlindRunV2([{ ...good, r: {} }]).explained, 0);
});

test("v2 rejects incomplete or mismatched evidence and stale batch retries", () => {
  const good = transcripts.positive[0];
  const receipt = JSON.parse(good.r.content[0].text);
  for (const key of ["id", "frameId", "validation", "mediaId", "sourceDigest", "decision", "nextAction"]) {
    const copy = structuredClone(receipt);
    delete copy.decisions[0][key];
    assert.equal(measureBlindRunV2([call(0, good.args.frameReview, copy)]).explained, 0, key);
  }
  for (const patch of [{ mediaId: "other" }, { expectedRevision: { id: "other" } }, { targetSeconds: 0 }]) {
    assert.equal(measureBlindRunV2([call(0, { ...good.args.frameReview, ...patch }, receipt)]).explained, 0);
  }
  const { mediaId, sourceDigest, ...row } = receipt.decisions[0];
  const batch = { ...receipt, batchId: "batch", decisions: [row] };
  const request = { mediaId, observations: [good.args.frameReview.observation] };
  const retry = call(0, request, batch);
  const result = measureBlindRunV2([retry, retry, call(2, { ...request, mediaId: "other" }, batch)]);
  assert.equal(result.explainedFraction, 1 / 2);
  assert.equal(result.replayedBatches, 2);
});

test("v2 retains changed seek targets on repeated batch receipts", () => {
  const good = transcripts.positive[0];
  const receipt = JSON.parse(good.r.content[0].text);
  const request = { observations: [good.args.frameReview.observation] };
  const batch = { ...receipt, batchId: "same" };
  const first = call(0, request, batch);
  const changed = call(1, { ...request, targetSeconds: 100 }, batch);
  const result = measureBlindRunV2([first, first, changed]);
  assert.equal(result.submitted, 2);
  assert.equal(result.explained, 1);
  assert.equal(result.targets.explanations, false);
});

test("v2 never assigns an image latency to a missing first dispatch clock", () => {
  const unknown = { name: "rough-cut.plan", args: {}, cancelled: true };
  const result = measureBlindRunV2([unknown, call(15, {}, {}, 1)]);
  assert.equal(result.images, 1);
  assert.equal(result.firstImageMs, null);
  assert.equal(result.targets.firstImage, null);
  assert.equal(result.elapsedLowerBoundMs, null);
  assert.throws(() => measureBlindRunV2([{ ...unknown, t: -1 }]), /timing/);
});

test("v2 requires distinct batch decisions even for repeated frames", () => {
  const good = transcripts.positive[0];
  const item = good.args.frameReview.observation;
  const receipt = JSON.parse(good.r.content[0].text);
  const [row] = receipt.decisions;
  const batch = second => call(0, { observations: [item, item] },
    { ...receipt, batchId: "batch", decisions: [row, second] });
  assert.equal(measureBlindRunV2([batch(row)]).explained, 1);
  assert.equal(measureBlindRunV2([batch({ ...row, id: "distinct" })]).explained, 2);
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
  const changed = structuredClone(retry);
  const conflicting = structuredClone(batch);
  conflicting.observationTrace[0].source.end++;
  changed.r.content[0].text = JSON.stringify(conflicting);
  assert.deepEqual(auditObservationTrace([retry, changed, retry]), { explained: 0, submitted: 1, pass: false });
  assert.deepEqual(auditObservationTrace([changed, retry]), { explained: 0, submitted: 1, pass: false });
  const unrelated = structuredClone(retry);
  unrelated.args.projectId = "other";
  assert.deepEqual(auditObservationTrace([retry, unrelated]), { explained: 1, submitted: 2, pass: false });
  assert.deepEqual(auditObservationTrace([good, { ...good, r: undefined }, { ...good, r: { isError: true } }]),
    { explained: 1, submitted: 3, pass: false });
});

test("v2 counts singular replay traffic without increasing explanation credit", () => {
  const good = transcripts.positive[0];
  const trace = [{ ...transcripts.negative[1], t: 0 }, good];
  const replay = [...trace, { ...good, t: 2 }];
  const before = measureBlindRunV2(trace);
  const after = measureBlindRunV2(replay);
  assert.equal(before.explainedFraction, 1 / 2);
  assert.equal(after.explainedFraction, 1 / 2);
  assert.equal(after.submitted, 2);
  assert.equal(after.calls, 3);
  assert.equal(after.replayedBatches, 0);
  assert.equal(after.requestBytes - before.requestBytes, Buffer.byteLength(JSON.stringify({ name: good.name, arguments: good.args })));
  assert.equal(after.responseBytes - before.responseBytes, Buffer.byteLength(JSON.stringify(good.r)));
  assert.equal(measureBlindRun(replay).explainedFraction, 2 / 3);

  const changed = { ...good, t: 2, args: { ...good.args, projectId: "other" } };
  assert.equal(measureBlindRunV2([...trace, changed]).explainedFraction, 1 / 3);
  const receipt = JSON.parse(good.r.content[0].text);
  receipt.decisions[0].id = "distinct";
  assert.equal(measureBlindRunV2([...trace, call(2, good.args.frameReview, receipt)]).explainedFraction, 2 / 3);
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

test("first-attempt matrix preserves eight votes and seals each production trace", async () => {
  const { firstAttemptMatrix } = await import("../../../scripts/benchmarks/ai-editing/blind-run.mjs");
  const { createHash } = await import("node:crypto");
  const freeze = { archive: "a".repeat(64), commit: "b".repeat(40), tree: "c".repeat(40), version: "0.3.6",
    cases: ["alpha", "beta", "gamma", "delta"], reviewers: ["one", "two"] };
  const { cases, reviewers, ...build } = freeze;
  const inputs = cases.map((caseId, i) => {
    const logBytes = Buffer.from(JSON.stringify([call(0, { indexOnly: true, mediaId: caseId }, {}, 1)]));
    const run = { ...build, caseId, stage: "first", runtimeCommit: build.commit, installedMatch: true,
      generators: ["editor-" + i], plan: String(i).repeat(64), mp4: String(i + 4).repeat(64),
      log: createHash("sha256").update(logBytes).digest("hex") };
    const votes = reviewers.map(reviewer => ({ ...run, reviewer, beats: [true, true, true, true],
      order: true, clean: true, missing: true, pacing: 4, continuity: 4, fit: 4,
      visual: Array(5).fill(true), planning: Array(5).fill(true), schema: Array(5).fill(false) }));
    return { run, votes, logBytes };
  });
  inputs[1].votes[1].pacing = 0;
  inputs[2].votes.pop();
  inputs[3].votes.reverse();
  const result = firstAttemptMatrix(freeze, inputs.toReversed());
  assert.deepEqual(result.map(row => row.caseNumber), [1, 2, 3, 4]);
  assert.equal(result[0].trace.pass, null);
  assert.equal(result[0].metrics.calls, 1);
  assert.equal(result[0].votes[0].schema.score, 0);
  assert.deepEqual(result[1].votes.map(vote => vote.creative.score), [100, 80]);
  assert.equal(result[2].votes[1], null);
  assert.equal(result[3].votes[0].visual.score, 10);
  assert.doesNotMatch(JSON.stringify(result), /alpha|editor-|mediaId|reviewer/);
  const bad = changes => firstAttemptMatrix(freeze, [{ ...inputs[0], ...changes }, ...inputs.slice(1)]);
  const firstVote = inputs[0].votes[0];
  assert.throws(() => bad({ votes: [{ ...firstVote, mp4: inputs[1].run.mp4 }] }), /assignment/);
  assert.throws(() => bad({ votes: [{ ...firstVote, reviewer: "unassigned" }] }), /reviewer/);
  assert.throws(() => bad({ votes: [], run: { ...inputs[0].run, installedMatch: false } }), /assignment/);
  assert.throws(() => bad({ logBytes: Buffer.from("[]") }), /trace/);
  assert.throws(() => bad({ votes: Array(2).fill(inputs[0].votes[0]) }), /reviewer/);
  for (const patch of [{ stage: "revision" }, { archive: "e".repeat(64) }, { caseId: "beta" },
    { installedMatch: false }, { generators: ["two"] }]) {
    assert.throws(() => bad({ run: { ...inputs[0].run, ...patch } }), /assignment/);
  }
  assert.throws(() => firstAttemptMatrix(freeze, inputs.slice(1)), /four/);
  assert.throws(() => firstAttemptMatrix({ ...freeze, reviewers: ["one", "one"] }, inputs), /reviewer/);
});
