import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compare, inventory } from "./inventory.mjs";

const a = inventory("A");
const b = inventory("B");
const run = (...args) => JSON.parse(execFileSync(process.execPath,
  [fileURLToPath(new URL("./inventory.mjs", import.meta.url)), ...args]));

test("publish only fixture DDL and sanitized observations", () => {
  assert.deepEqual(run("inventory", "A"), a);
  assert.deepEqual(run("inventory", "B"), b);
  assert.equal(a.schema.tables.length, 8);
  assert.match(a.schema.tables.find(sql => sql.startsWith("CREATE TABLE ZCOLLECTION ")), /ZFLAGS INTEGER/);
  assert.equal(a.schema.indexes, null);
  assert.deepEqual(a.metadata.map(row => [row.collectionId, row.bytes]), [[4,19282],[3,389]]);
  assert.deepEqual(a.collections.find(row => row.primaryKey === 65).metadataId, 25);
  assert.equal(a.metadata.some(row => row.primaryKey === 25), false);
  assert.deepEqual(a.scopes.map(s => s.kind), ["flexolibrary", "fcpevent", null]);
  assert.ok(a.scopes.every(s => s.capture === null));
  assert.equal(a.crossBuildStability, "BLOCKED");
  assert.doesNotMatch(JSON.stringify(a), /\/Users\/|file:|payload|base64/i);
});

test("shared silent fixtures have contiguous integer frame ranges and repeated sources", () => {
  for (const [i, length, frames] of [[0,2,48],[1,9,680]]) {
    const fixture = a.fixtures[i];
    assert.equal(fixture.fps, 24);
    assert.equal(fixture.audio, false);
    assert.equal(fixture.expected.length, length);
    assert.deepEqual(fixture.observed, fixture.expected);
    assert.ok(new Set(fixture.expected.map(r => r.sourceDigest)).size < length);
    let offset = 0;
    for (const row of fixture.expected) {
      const [start,end] = row.source;
      assert.ok([start,end,...row.timeline].every(Number.isSafeInteger) && end > start);
      assert.deepEqual(row.timeline, [offset, offset += end-start]);
    }
    assert.equal(offset, frames);
  }
});

test("diff separates label, layout, semantics and incomplete evidence", () => {
  assert.deepEqual(run("diff"), {
    recapture:"UNCHANGED", label:"LABEL_ONLY", layout:"LAYOUT_DIFF",
    swap:"SEMANTIC_DIFF", trim:"SEMANTIC_DIFF", unknownModel:"BLOCKED_MODEL",
    staleWal:"BLOCKED_SNAPSHOT",
  });
  assert.equal(compare(a,b), "LABEL_ONLY");
});

for (const [name, change, result] of [
  ["missing WAL fingerprint", x => delete x.snapshot.wal, "BLOCKED_SNAPSHOT"],
  ["unknown baseline model", x => x.model = null, "BLOCKED_MODEL"],
  ["different model", x => x.model = "other", "BLOCKED_MODEL"],
  ["index drift", x => x.schema.indexes = ["toy"], "LAYOUT_DIFF"],
  ["missing observation", x => x.fixtures[0].observed = [], "BLOCKED_EVIDENCE"],
  ["changed oracle and observation", x => {
    for (const rows of [x.fixtures[1].expected,x.fixtures[1].observed]) rows[0].source = [1,81];
  }, "BLOCKED_EVIDENCE"],
  ["same digest range swap", x => {
    const [p,q] = x.fixtures[0].observed;
    [p.source,q.source] = [q.source,p.source];
  }, "SEMANTIC_DIFF"],
  ["project drift", x => x.fixtures[1].observed[0].project = "Q", "SEMANTIC_DIFF"],
]) test(name, () => {
  const changed = structuredClone(b);
  change(changed);
  assert.equal(compare(a,changed), result);
  assert.equal(compare(changed,a), result);
});

function diffPair(pair) {
  return JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(new URL("./inventory.mjs", import.meta.url)), "diff", "-"],
    { input: JSON.stringify(pair) }));
}

test("compare a JSON pair from stdin without echoing input", () => {
  const candidate = structuredClone(b);
  candidate.fixtures[1].observed[0].sourceDigest = "different";
  assert.equal(diffPair([a,candidate]), "SEMANTIC_DIFF");
  assert.equal(diffPair([a,b]), "LABEL_ONLY");
});

for (const key of ["fcp", "macOS", "baselineRevision", "schema", "metadata", "scopes", "relationships"]) {
  test("missing " + key + " cannot confirm a label change", () => {
    const candidate = structuredClone(b);
    delete candidate[key];
    assert.equal(compare(a,candidate), "BLOCKED_EVIDENCE");
  });
}

test("changes to sampled metadata remain separate from layout", () => {
  const candidate = structuredClone(b);
  candidate.metadata[0].bytes++;
  assert.equal(compare(a,candidate), "OBSERVATION_DIFF");
});

test("missing keys and malformed pairs fail closed", () => {
  for (const pair of [[a], [null,b], [a,{...b,fixtures:[null,null]}], [a,b,a]]) {
    assert.equal(diffPair(pair), "BLOCKED_EVIDENCE");
  }
});

for (const [field, change] of [
  ["null observation", x => x.fixtures[0].observed[0] = null],
  ["missing binding", x => delete x.fixtures[0].observed[0].occurrenceId],
  ["fractional frame", x => x.fixtures[0].observed[0].source[0] = 0.5],
  ["missing endpoint", x => x.fixtures[1].observed[0].timeline.pop()],
  ["null metadata", x => x.metadata = [null]],
  ["missing archive size", x => delete x.metadata[0].bytes],
  ["missing collection key", x => delete x.collections[0].primaryKey],
  ["empty relationship", x => x.relationships[0].fields = " "],
  ["null table", x => x.schema.tables = [null]],
  ["invalid index", x => x.schema.indexes = [42]],
]) test("block incomplete evidence in both interfaces: " + field, () => {
  const candidate = structuredClone(b);
  change(candidate);
  assert.equal(compare(a, candidate), "BLOCKED_EVIDENCE");
  assert.equal(diffPair([candidate, a]), "BLOCKED_EVIDENCE");
});

test("missing fixture slots cannot confirm recapture or a build label change", () => {
  for (const label of ["A", "B"]) {
    const candidate = inventory(label);
    delete candidate.fixtures[1];
    assert.equal(compare(a, candidate), "BLOCKED_EVIDENCE");
    assert.equal(compare(candidate, a), "BLOCKED_EVIDENCE");
    assert.equal(diffPair([a, candidate]), "BLOCKED_EVIDENCE");
  }
});

test("unrecognized inventory claims cannot pass as unchanged toy evidence", () => {
  const candidate = { ...a, canonical: true };
  assert.equal(compare(a, candidate), "BLOCKED_EVIDENCE");
  assert.equal(diffPair([candidate, a]), "BLOCKED_EVIDENCE");
});

test("sparse evidence cannot establish a layout, observation or semantic change", () => {
  for (const rows of [
    x => x.metadata, x => x.collections, x => x.relationships, x => x.schema.tables,
    x => x.schema.indexes = ["index"], x => x.fixtures[0].observed,
  ]) {
    const candidate = inventory("A");
    delete rows(candidate)[0];
    assert.equal(compare(a, candidate), "BLOCKED_EVIDENCE");
    assert.equal(compare(candidate, a), "BLOCKED_EVIDENCE");
    assert.equal(diffPair([candidate, a]), "BLOCKED_EVIDENCE");
  }
});
