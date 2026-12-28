import assert from "node:assert/strict";
import test from "node:test";
import { inventory } from "../team-a/inventory.mjs";
import { score, truth } from "./accuracy.mjs";

test("independent frame tables agree with both shared fixtures", () => {
  for (const fixture of inventory("A").fixtures) {
    const expected = truth(fixture.id);
    assert.deepEqual(expected.rows, fixture.expected);
    assert.equal(expected.duration, fixture.id === "micro" ? 48 : 680);
    assert.deepEqual(expected.missingMedia, fixture.expected.map(() => false));
    assert.deepEqual(score(expected, expected).counts, { exact: 7, mismatch: 0, unknown: 0 });
  }
});

test("a repeated-source swap and a one-frame error are mismatches", () => {
  const expected = truth("micro");
  const observed = structuredClone(expected);
  observed.order.reverse();
  observed.sourceRanges[0][1]--;
  observed.missingMedia[1] = true;
  const result = score(expected, observed);
  assert.deepEqual(result.counts, { exact: 4, mismatch: 3, unknown: 0 });
  assert.equal(result.fields.order.status, "mismatch");
  assert.equal(result.fields.sourceRanges.status, "mismatch");
  assert.equal(result.fields.missingMedia.status, "mismatch");
});

test("missing or incomplete observations stay unknown", () => {
  const expected = truth("micro");
  const result = score(expected, {
    project: "", offsets: [0], sourceRanges: [[0,24],[24,null]],
    occurrenceIds: ["o1","o1"], missingMedia: [false, null], duration: NaN,
  });
  assert.deepEqual(result.counts, { exact: 0, mismatch: 0, unknown: 7 });
  assert.ok(Object.values(result.fields).every(field => field.observed === null));
});
