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

test("exported JSON can be replayed and every original hash is checked", async () => {
  const { verify } = await import("./replay.mjs");
  const saved = JSON.parse(JSON.stringify(replay(trim, 1)));
  assert.equal(verify(trim, saved).status, "match");
  for (const phase of ["before", "after", "reopened"]) {
    const changed = structuredClone(saved);
    changed.raw[phase][0].cache = "replaced";
    assert.equal(verify(trim, changed).status, "unknown");
  }
});

test("reopen-only collateral remains visible with valid evidence hashes", async () => {
  const { verify } = await import("./replay.mjs");
  const saved = replay(trim, 1);
  saved.raw.reopened.find(p => p.project === "adjacent").rows[0].value.source[0]++;
  saved.fingerprints.reopened = hash(saved.raw.reopened);
  const result = verify(trim, saved);
  assert.equal(result.status, "mismatch");
  assert.deepEqual(result.collateral, ["adjacent"]);
  assert.equal(result.reopenChanges.length, 1);
});

test("duplicate physical or logical identities cannot be collapsed by normalization", async () => {
  const { verify } = await import("./replay.mjs");
  for (const corrupt of [
    raw => raw.push(raw[0]),
    raw => raw[0].rows.push(raw[0].rows[0]),
    raw => raw[0].rows.push({ ...raw[0].rows[0], rowId: 999 }),
    raw => raw[0].rows.push({ ...raw[0].rows[0], id: "alias" }),
    raw => { raw[0].rows[0].rowId = null; raw[0].order = [null]; },
    raw => { raw[0].rows = null; },
  ]) {
    const saved = replay(trim, 1);
    corrupt(saved.raw.after);
    saved.fingerprints.after = hash(saved.raw.after);
    assert.equal(verify(trim, saved).status, "unknown");
  }
});

test("both fixtures have a complete fault matrix and unsupported evidence remains explicit", () => {
  for (const id of ["micro", "silent-680"]) {
    const faults = matrix().controls.filter(c => c.fixtureId === id);
    assert.equal(faults.length, 6);
    assert.deepEqual(faults.map(c => c.status), ["mismatch", "mismatch", "mismatch", "unknown", "unknown", "mismatch"]);
    assert.ok(faults.every(c => c.raw && c.expected && c.fingerprints));
  }
});

test("CLI replays a complete saved matrix and rejects missing or mislabeled evidence", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = fileURLToPath(new URL("./replay.mjs", import.meta.url));
  const generated = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(generated.status, 0);
  const check = input => spawnSync(process.execPath, [script, "verify"], { input, encoding: "utf8" });
  const valid = check(generated.stdout);
  assert.equal(valid.status, 0);
  assert.deepEqual(JSON.parse(valid.stdout), { cases: 26, runs: 52, controls: 12, falseConfirmations: 0 });
  for (const corrupt of [
    m => m.cases.pop(),
    m => m.cases[0].runs.pop(),
    m => { m.cases[0].operation = "private-name"; },
    m => { m.cases[0].runs[0].observed = []; },
    m => { m.cases[0].runs[1] = m.cases[0].runs[0]; },
    m => m.controls.pop(),
    m => { m.native = "GO"; },
  ]) {
    const saved = JSON.parse(generated.stdout);
    corrupt(saved);
    const result = check(JSON.stringify(saved));
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /private-name/);
  }
  assert.equal(check("{").status, 1);
});
