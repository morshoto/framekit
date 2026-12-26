import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { attemptId, binding, fixture, ready, uncertain } from "./single-use-fixture.js";

function store(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "single-use-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  ready(root);
  return root;
}

test("claim survives lost response and duplicate calls", async t => {
  const root = store(t);
  const result = await fixture(root, { open: async () => { throw Error("lost"); } }).execute(binding, attemptId);
  assert.deepEqual(result, { ...uncertain, phase: "possibly-dispatched" });
  assert.deepEqual(await fixture(root).execute(binding, attemptId), result);
});

test("only acknowledged delivery permits same-attempt verification", async t => {
  const root = store(t);
  assert.equal((await fixture(root).execute(binding, attemptId)).phase, "acknowledged");
  assert.equal((await fixture(root).verify(binding, attemptId)).phase, "verified");
  assert.equal((await fixture(root).execute(binding, attemptId)).phase, "verified");
  assert.equal(readFileSync(join(root, "opens"), "utf8"), "1");
});
