import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  STAR_PROMPT_POLICY,
  type StarPromptCachedGitHubStatus,
  type StarPromptOperationEvent,
  type StarPromptState,
} from "@framekit/runtime";
import { StarPromptStore } from "../../../packages/runtime/src/star-prompt/store.js";

const start = "2026-01-01T00:00:00.000Z";
const week = "2026-01-08T00:00:00.000Z";
const monthLater = "2026-02-07T00:00:00.000Z";
const edit: StarPromptOperationEvent = { kind: "edit_executed", outcome: "succeeded" };
const render: StarPromptOperationEvent = { kind: "render_completed", outcome: "succeeded" };

function completion(now = start, operation = edit) {
  return { now, operation, surface: "cli_interactive_tty" as const, afterSuccess: true };
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "framekit-star-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, STAR_PROMPT_POLICY.storage.stateFileName);
  const lockPath = join(dir, STAR_PROMPT_POLICY.storage.lockFileName);
  const store = new StarPromptStore(dir);
  const read = async () => JSON.parse(await readFile(statePath, "utf8")) as StarPromptState;
  return { dir, store, statePath, lockPath, read };
}

async function recordEdits(store: StarPromptStore, count: number) {
  for (let i = 0; i < count; i++) {
    assert.equal(await store.recordCompletion(completion()), undefined);
  }
}

test("the twentieth completed edit reserves exactly one display across restarts", async t => {
  const { dir, store, statePath, read } = await fixture(t);
  await recordEdits(store, 19);
  const restarted = new StarPromptStore(dir);
  const reservation = await restarted.recordCompletion(completion());
  assert.deepEqual(reservation, { promptCount: 1, promptedAt: start });
  assert.equal(await store.recordCompletion(completion()), undefined);
  const state = await read();
  assert.equal(state.successfulOperations, 21);
  assert.equal(state.successfulEditingOperations, 21);
  assert.equal(state.lastPromptedAt, start);
  if (process.platform !== "win32") assert.equal((await lstat(statePath)).mode & 0o777, 0o600);
});

test("seven elapsed days also require five meaningful successes", async t => {
  const { store, read } = await fixture(t);
  for (let i = 0; i < 3; i++) {
    assert.equal(await store.recordCompletion(completion(start, render)), undefined);
  }
  assert.equal(await store.recordCompletion(completion(week, render)), undefined);
  assert.ok(await store.recordCompletion(completion(week, { kind: "fcpxml_exported", outcome: "succeeded" })));
  const state = await read();
  assert.equal(state.successfulOperations, 5);
  assert.equal(state.successfulEditingOperations, 0);
});

test("analysis and render successes cannot trigger the edit shortcut", async t => {
  const { store, read } = await fixture(t);
  for (let i = 0; i < 20; i++) {
    assert.equal(await store.recordCompletion(completion(start, { kind: "analysis_completed", outcome: "succeeded" })), undefined);
  }
  assert.equal(await store.recordCompletion(completion("2026-01-07T23:59:59.999Z", render)), undefined);
  assert.ok(await store.recordCompletion(completion(week, render)));
  assert.equal((await read()).firstSuccessAt, start);
});

test("nonterminal outcomes and suppressed contexts never touch state", async t => {
  const { store, statePath } = await fixture(t);
  for (const operation of [
    ...(["failed", "cancelled", "uncertain"] as const).map(outcome => ({ ...edit, outcome })),
    ...(["read_only", "preview_only", "approval_pending", "connection_check"] as const)
      .map(kind => ({ ...edit, kind })),
  ]) assert.equal(await store.recordCompletion(completion(start, operation)), undefined);
  for (const surface of ["cli_json", "cli_non_interactive", "mcp_stdio", "mcp_tool_result", "docs_web",
    "final_cut_extension", "unknown"] as const) {
    assert.equal(await store.recordCompletion({ ...completion(), surface }), undefined);
  }
  for (const env of [{ CI: "1" }, { GITHUB_ACTIONS: "true" }, { FRAMEKIT_QA: "1" },
    { FRAMEKIT_COMMIT_VALIDATION: "1" }, { NODE_ENV: "test" }, { FRAMEKIT_EDITOR: "fixture" },
    { FRAMEKIT_STAR_PROMPT: "off" }, { FRAMEKIT_NO_STAR_PROMPT: "1" }]) {
    assert.equal(await store.recordCompletion({ ...completion(), env }), undefined);
  }
  assert.equal(await store.recordCompletion({ ...completion(), afterSuccess: false }), undefined);
  assert.equal(await store.recordCompletion({ ...completion(), inApprovalFlow: true }), undefined);
  await assert.rejects(readFile(statePath), { code: "ENOENT" });
});

test("deferral persists through restart and stale or repeated dismissals cannot change it", async t => {
  const { dir, store, read } = await fixture(t);
  await recordEdits(store, 19);
  const first = await store.recordCompletion(completion(week));
  assert.ok(first);
  assert.equal(await store.dismiss(first, "maybe_later", week), true);
  assert.equal(await store.dismiss(first, "dont_ask_again", week), false);
  const restarted = new StarPromptStore(dir);
  assert.equal(await restarted.recordCompletion(completion("2026-02-06T23:59:59.999Z")), undefined);
  const second = await restarted.recordCompletion(completion(monthLater));
  assert.deepEqual(second, { promptCount: 2, promptedAt: monthLater });
  assert.equal(await store.dismiss(first, "dont_ask_again", monthLater), false);
  assert.equal((await read()).preference, "none");
  assert.equal(await restarted.recordCompletion(completion(monthLater)), undefined);
});

for (const choice of ["dont_ask_again", "already_starred"] as const) {
  test(`${choice} permanently suppresses future displays`, async t => {
    const { dir, store, read } = await fixture(t);
    await recordEdits(store, 19);
    const reservation = await store.recordCompletion(completion());
    assert.ok(reservation);
    assert.equal(await store.dismiss(reservation, choice, start), true);
    assert.equal(await new StarPromptStore(dir).recordCompletion(completion(monthLater)), undefined);
    assert.equal((await read()).preference, choice);
  });
}

test("concurrent sessions reserve once and keep each completed operation", async t => {
  const { dir, store, read } = await fixture(t);
  await recordEdits(store, 19);
  const reservations = await Promise.all([
    store.recordCompletion(completion()),
    new StarPromptStore(dir).recordCompletion(completion()),
    new StarPromptStore(dir).recordCompletion(completion()),
  ]);
  assert.equal(reservations.filter(Boolean).length, 1);
  assert.equal((await read()).successfulOperations, 22);
});

test("contended or old locks are never stolen without authority to fence the writer", async t => {
  const { store, statePath, lockPath } = await fixture(t);
  await writeFile(lockPath, "other writer\n", { mode: 0o600 });
  assert.equal(await store.recordCompletion(completion()), undefined);
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);
  assert.equal(await store.recordCompletion(completion()), undefined);
  assert.equal(await readFile(lockPath, "utf8"), "other writer\n");
  await assert.rejects(readFile(statePath), { code: "ENOENT" });
  await rm(lockPath);
  await recordEdits(store, 1);
});

test("malformed, future version and clock rollback preserve original state", async t => {
  const { store, statePath, read } = await fixture(t);
  for (const bad of ["broken JSON", '{"schemaVersion":2}']) {
    await writeFile(statePath, bad, { mode: 0o600 });
    assert.equal(await store.recordCompletion(completion()), undefined);
    assert.equal(await readFile(statePath, "utf8"), bad);
  }
  await rm(statePath);
  await store.recordCompletion(completion(week));
  const before = await read();
  assert.equal(await store.recordCompletion(completion(start)), undefined);
  assert.deepEqual(await read(), before);
});

test("unavailable storage and unsafe files fail closed without replacing data", async t => {
  const { dir, store, statePath } = await fixture(t);
  await mkdir(statePath);
  assert.equal(await store.recordCompletion(completion()), undefined);
  assert.ok((await lstat(statePath)).isDirectory());
  await rm(statePath, { recursive: true });
  const data = join(dir, "unrelated");
  await writeFile(data, "keep", { mode: 0o600 });
  const invalidDirectoryStore = new StarPromptStore(data);
  assert.equal(await invalidDirectoryStore.recordCompletion(completion()), undefined);
  if (process.platform !== "win32") {
    await symlink(data, statePath);
    assert.equal(await store.recordCompletion(completion()), undefined);
    assert.ok((await lstat(statePath)).isSymbolicLink());
    await rm(statePath);
    await recordEdits(store, 1);
    await chmod(statePath, 0o644);
    const before = await readFile(statePath, "utf8");
    assert.equal(await store.recordCompletion(completion()), undefined);
    assert.equal(await readFile(statePath, "utf8"), before);
  }
  assert.equal(await readFile(data, "utf8"), "keep");
});

test("an authorized fresh starred status suppresses until the authorization no longer applies", async t => {
  const { store, read } = await fixture(t);
  await recordEdits(store, 19);
  const githubStatus: StarPromptCachedGitHubStatus = {
    authorizedCheckPermitted: true, status: "starred", checkedAt: week,
  };
  assert.equal(await store.recordCompletion({ ...completion(week), githubStatus }), undefined);
  assert.deepEqual((await read()).starStatus, githubStatus);
  assert.ok(await store.recordCompletion(completion(week)));
  assert.deepEqual((await read()).starStatus, {
    authorizedCheckPermitted: false, status: "unknown", checkedAt: null,
  });
});

test("unknown, unpermitted, expired and future statuses allow local eligibility", async t => {
  for (const githubStatus of [
    { status: "unknown", checkedAt: week, authorizedCheckPermitted: true },
    { status: "starred", checkedAt: week, authorizedCheckPermitted: false },
    { status: "starred", checkedAt: start, authorizedCheckPermitted: true },
    { status: "starred", checkedAt: monthLater, authorizedCheckPermitted: true },
    { status: "not_starred", checkedAt: week, authorizedCheckPermitted: true },
  ] satisfies StarPromptCachedGitHubStatus[]) {
    const { store } = await fixture(t);
    await recordEdits(store, 19);
    assert.ok(await store.recordCompletion({ ...completion(week), githubStatus }));
  }
});

test("a contended open that exhausts the lock budget returns before sleeping", async t => {
  const { store, statePath, lockPath } = await fixture(t);
  await writeFile(lockPath, "owner", { mode: 0o600 });
  let reads = 0;
  const clock = t.mock.method(performance, "now", () => reads++ === 0 ? 0 : STAR_PROMPT_POLICY.storage.maxLockWaitMs);
  try {
    assert.equal(await store.recordCompletion(completion()), undefined);
    assert.equal(reads, 2);
  } finally {
    clock.mock.restore();
  }
  assert.equal(await readFile(lockPath, "utf8"), "owner");
  await assert.rejects(readFile(statePath), { code: "ENOENT" });
});
