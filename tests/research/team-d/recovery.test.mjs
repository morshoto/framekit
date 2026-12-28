import assert from "node:assert/strict";
import test from "node:test";
import { simulate } from "./recovery.mjs";

function preserved(result) {
  assert.equal(result.originalAfter, result.baselineRevision);
  assert.equal(result.backup, result.baselineRevision);
  assert.deepEqual(result.siblingsAfter, result.siblingsBefore);
  assert.deepEqual(Object.keys(result.siblingsBefore), ["adjacent", "unrelated"]);
  assert.equal(result.discarded, true);
  assert.doesNotMatch(JSON.stringify(result), /\/Users\/|\/tmp\/|\.fcpbundle|\/var\//);
}

for (const id of ["micro", "silent-680"]) {
  for (const op of ["marker", "trim-one-frame"]) {
    test(id + " " + op + " changes exactly one target on an independent copy", () => {
      const result = simulate(id, op);
      preserved(result);
      assert.equal(result.status, "verified-toy");
      assert.equal(result.attempts, 1);
      assert.notEqual(result.cloneDigest, result.baselineRevision);
      assert.deepEqual(result.observed, result.expected);
      assert.equal(result.observed.length, id === "micro" ? 2 : 9);
      const last = result.observed.at(-1);
      assert.equal(last.endFrame, (id === "micro" ? 48 : 680) - Number(op === "trim-one-frame"));
      assert.equal(last.sourceOut, (id === "micro" ? 48 : 808) - Number(op === "trim-one-frame"));
      assert.equal(result.observed[0].marker, op === "marker" ? 6 : null);
    });

    for (const [fault, reason, attempts] of [
      ["crash", "SIGKILL", 1], ["disk-full", "SQLITE_FULL", 1],
      ["interrupted-copy", "incomplete-copy", 0], ["concurrent", "changed-copy", 0],
      ["invalid-relationship", "SQLITE_CONSTRAINT_FOREIGNKEY", 1],
      ["sibling-drift", "collateral", 1],
    ]) test(id + " " + op + " restores without replay after " + fault, () => {
      const result = simulate(id, op, fault);
      preserved(result);
      assert.equal(result.status, "restored");
      assert.equal(result.failure, reason);
      assert.equal(result.attempts, attempts);
      assert.equal(result.restoredDigest, result.baselineRevision);
      assert.deepEqual(result.restored, result.before);
      assert.equal(result.observed, null);
      if (fault === "crash") assert.equal(result.hotJournal, true);
      if (fault === "sibling-drift") assert.notDeepEqual(result.cloneSiblings, result.siblingsBefore);
    });
  }
}

for (const [fault, reason] of [
  ["alias", "alias"], ["hardlink", "shared"], ["sidecar", "sidecars"],
  ["stale", "baseline"], ["missing-backup", "backup"], ["bad-backup", "backup"],
  ["open", "ownership"], ["uncertain", "ownership"], ["unknown-model", "model"],
]) test(fault + " blocks before any dispatch", () => {
  const result = simulate("micro", "marker", fault);
  assert.equal(result.status, "denied");
  assert.equal(result.failure, reason);
  assert.equal(result.attempts, 0);
  assert.equal(result.originalAfter, result.baselineRevision);
  assert.deepEqual(result.siblingsAfter, result.siblingsBefore);
});

test("unknown inputs cannot choose a path or untested operation", () => {
  assert.throws(() => simulate("../outside", "marker"));
  assert.throws(() => simulate("micro", "marker", "typo"));
  assert.equal(simulate("micro", "delete").status, "denied");
});

for (const [fault, failure] of [
  ["late-alias", "alias"], ["late-hardlink", "shared"], ["late-backup", "backup"],
  ["late-wal", "sidecars"], ["late-shm", "sidecars"], ["late-journal", "sidecars"],
]) test("recheck " + fault + " immediately before dispatch", () => {
  const result = simulate("silent-680", "trim-one-frame", fault);
  assert.equal(result.status, "denied");
  assert.equal(result.failure, failure);
  assert.equal(result.attempts, 0);
  assert.equal(result.discarded, true);
  assert.equal(result.originalAfter, result.baselineRevision);
  assert.deepEqual(result.siblingsAfter, result.siblingsBefore);
});

test("interrupted copy stops before a complete database exists", () => {
  const result = simulate("micro", "marker", "interrupted-copy");
  assert.equal(result.copiedBytes, 128);
  assert.ok(result.copiedBytes < result.originalBytes);
});
