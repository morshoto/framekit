import assert from "node:assert/strict";
import test from "node:test";
import { plan } from "../../../scripts/hooks/tasks.mjs";
import { schedule } from "../../../scripts/hooks/scheduler.mjs";

const tasks = (paths, options) => plan(paths.map(path => ({ status: "M", path })), { platform: "linux", ...options });
const ids = list => list.map(task => task.id);
const commands = list => list.find(task => task.id === "tests")?.command;

test("prose skips compilation, docs components keep their ordered checks", async () => {
  assert.deepEqual(ids(await tasks(["README.md"])), ["config", "sanitize", "docs"]);
  const docs = await tasks(["apps/docs/src/components/Button/index.ts"]);
  assert.ok(docs.find(task => task.id === "docs-tests").after.includes("components"));
  assert.ok(!ids(docs).includes("build"));
});

test("reviewed tests are selected exactly and mixed changes retain downstream coverage", async () => {
  const file = "tests/tooling/git/git-hooks.test.ts";
  const one = await tasks([file]);
  assert.deepEqual(commands(one), ["pnpm", "run", "test", "--file", file]);
  assert.ok(one.find(task => task.id === "build").command.includes("--incremental"));
  const mixed = await tasks([file, "packages/testkit/src/index.ts", "apps/docs/src/page.tsx"]);
  assert.ok(ids(mixed).includes("docs-tests"));
  assert.ok(commands(mixed).includes(file));
  assert.ok(commands(mixed).length > 5);
});

test("unknown, deleted, unreviewed and shared inputs force full validation", async () => {
  for (const list of [await tasks(["pnpm-lock.yaml"]), await tasks(["tests/new.test.ts"]),
    await tasks(["other"]), await plan([{status: "D", path: "README.md"}], {platform: "linux"}),
    await tasks(["README.md"], {full: true})]) {
    assert.deepEqual(commands(list), ["pnpm", "run", "test"]);
    assert.ok(ids(list).includes("docs-tests"));
    assert.ok(ids(list).includes("boundaries"));
  }
});

test("native checks require macOS and successful toolchain validation", async () => {
  const files = ["adapters/final-cut/swift-bridge/a.swift"];
  assert.ok(!ids(await tasks(files)).includes("xcode"));
  const list = await tasks(files, {platform: "darwin"});
  assert.deepEqual(list.find(task => task.id === "project").after, ["xcode"]);
  assert.ok(commands(list).includes("--file"));
});

test("scheduler caps concurrency and suppresses dependents of failed tasks", async () => {
  let running = 0, peak = 0;
  const seen = [];
  const list = ["a","b","c","d"].map(id => ({id, after: []}));
  list.push({id: "blocked", after: ["a"]}, {id: "child", after: ["blocked"]});
  const code = await schedule(list, async ({id}) => {
    seen.push(id);
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setImmediate(resolve));
    running--;
    return id === "a" ? 17 : 0;
  });
  assert.equal(peak, 3);
  assert.equal(code, 17);
  assert.deepEqual(seen, ["a","b","c","d"]);
  await assert.rejects(schedule([{id: "a", after: ["a"]}], async () => 0), /dependency/);
});

test("pre-push runs full checks without inspecting the staged payload", async () => {
  const list = await tasks([], { push: true, platform: "darwin" });
  assert.deepEqual(commands(list), ["pnpm", "run", "test"]);
  assert.ok(!ids(list).includes("sanitize"));
  assert.deepEqual(list.find(task => task.id === "build").after, ["config"]);
  assert.ok(ids(list).includes("project"));
});
