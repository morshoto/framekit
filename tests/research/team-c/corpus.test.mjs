import assert from "node:assert/strict";
import test from "node:test";
import { corpus } from "./corpus.mjs";

const cases = corpus();
const operations = ["create", "first-append", "second-append", "trim", "split", "title",
  "bgm", "marker", "delete", "undo", "transition", "connected-clip", "reopen"];

for (const fixtureId of ["micro", "silent-680"]) {
  const group = cases.filter(c => c.fixtureId === fixtureId);
  const get = op => group.find(c => c.operation === op);
  test(fixtureId + " has E01 through E10 and isolated variants", () => {
    assert.deepEqual(group.map(c => c.operation), operations);
    assert.deepEqual(group.slice(0, 10).map(c => c.id),
      operations.slice(0, 10).map((_, i) => "E" + String(i + 1).padStart(2, "0")));
    assert.equal(get("bgm").variant, "audio");
    assert.equal(get("connected-clip").variant, "connected");
    assert.equal(get("transition").variant, "transition");
    assert.equal(new Set(group.map(c => c.id)).size, operations.length);
  });

  test(fixtureId + " create and repeated appends grow one project", () => {
    assert.equal(get("create").before.P, undefined);
    assert.deepEqual(get("create").after.P.order, []);
    assert.deepEqual(get("first-append").before, get("create").after);
    assert.deepEqual(get("second-append").before, get("first-append").after);
    const project = get("second-append").after.P;
    assert.deepEqual(project.order, ["o1", "o2"]);
    assert.equal(project.o1.sourceDigest, project.o2.sourceDigest);
    assert.notDeepEqual(project.o1.source, project.o2.source);
  });

  test(fixtureId + " trim, split and Undo preserve frame invariants", () => {
    const { before, after } = get("trim");
    const last = before.P.order.at(-1);
    assert.equal(before.P.order.length, fixtureId === "micro" ? 2 : 9);
    assert.equal(before.P[last].timeline[1], fixtureId === "micro" ? 48 : 680);
    for (const key of ["source", "timeline"]) {
      assert.equal(after.P[last][key][1], before.P[last][key][1] - 1);
      const split = get("split").after.P;
      assert.equal(split.o1[key][1], split.tail[key][0]);
      assert.equal(split.tail[key][1], before.P.o1[key][1]);
    }
    assert.deepEqual(get("delete").after, get("undo").before);
    assert.deepEqual(get("undo").after, before);
    assert.deepEqual(get("reopen").before, get("reopen").after);
  });

  test(fixtureId + " attachments preserve picture order and sibling projects", () => {
    for (const op of ["title", "bgm", "marker", "connected-clip", "transition"]) {
      const { before, after } = get(op);
      assert.deepEqual(after.P.order, before.P.order);
      assert.equal(after.P[op].anchor, "o1");
      assert.equal(after.P[op].kind, op);
      assert.deepEqual(after.adjacent, before.adjacent);
      assert.deepEqual(after.unrelated, before.unrelated);
    }
    assert.equal(get("transition").after.P.transition.to, "o2");
    assert.equal(get("bgm").after.P.bgm.lane, -1);
    assert.equal(get("connected-clip").after.P["connected-clip"].lane, 1);
  });
}
