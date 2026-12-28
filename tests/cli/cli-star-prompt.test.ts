import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { STAR_PROMPT_POLICY, type StarPromptState } from "@framekit/runtime";

const pty = fileURLToPath(new URL("./star-prompt-pty.py", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));

const workflow = `
  import { createCliStarPromptCompletion } from "./apps/cli/src/star-prompt.ts";
  const [mode] = process.argv.slice(1);
  globalThis.fetch = () => { process.stderr.write("unexpected network\\n"); throw new Error("offline"); };
  const operation = { kind: "edit_executed", outcome: mode === "failed" ? "failed" : "succeeded" };
  process.exitCode = mode === "failed" ? 23 : 0;
  process.stdout.write(mode === "json" ? '{"status":"completed"}\\n' : 'Workflow finished\\n');
  const finish = createCliStarPromptCompletion({
    json: mode === "json", now: () => "2026-01-08T00:00:00.000Z", promptTimeoutMs: process.env.STAR_TEST_ESCAPE ? 8_000 : 1_200,
  });
  await Promise.all([finish(operation, mode === "approval"), finish(operation, mode === "approval")]);
`;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "framekit-star-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, STAR_PROMPT_POLICY.storage.stateFileName);
  const original = JSON.stringify({
    schemaVersion: 1,
    firstSuccessAt: "2026-01-01T00:00:00.000Z",
    lastSuccessAt: "2026-01-01T00:00:00.000Z",
    successfulOperations: 19,
    successfulEditingOperations: 19,
    promptCount: 0,
    lastPromptedAt: null,
    preference: "none",
    lastDismissedAt: null,
    starStatus: { status: "unknown", checkedAt: null, authorizedCheckPermitted: false },
  } satisfies StarPromptState);
  await writeFile(path, original, { mode: 0o600 });
  return { directory, path, original };
}

function run(directory: string, mode = "terminal", reply = "", envOverride = {}) {
  const excluded = [
    ...STAR_PROMPT_POLICY.suppressionEnvVars.ciIndicators,
    ...STAR_PROMPT_POLICY.suppressionEnvVars.qaIndicators,
    ...STAR_PROMPT_POLICY.suppressionEnvVars.optOutVars,
  ];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !excluded.includes(key)));
  const result = spawnSync("python3", [
    pty, mode, reply, process.execPath, "--import", "tsx", "--input-type=module", "--eval", workflow, mode,
  ], { cwd: root, env: { ...env, ...envOverride, TERM: "dumb", FRAMEKIT_STATE_DIR: directory, STAR_TEST_ESCAPE: reply === "escape" ? "1" : "" }, encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.stderr, "");
  assert.equal(result.status, mode === "failed" ? 23 : 0, result.stdout);
  return result.stdout.replaceAll("\r", "");
}

const unix = { skip: process.platform === "win32" ? "Requires a POSIX pseudo-terminal" : false };

test("interactive workflow renders normal output before a single prompt and persists each choice", unix, async t => {
  for (const [reply, preference] of [["1", "maybe_later"], ["2", "dont_ask_again"], ["3", "already_starred"]]) {
    const { directory, path } = await fixture(t);
    const output = run(directory, "terminal", reply);
    assert.ok(output.startsWith("Workflow finished\n"));
    assert.ok(output.includes(STAR_PROMPT_POLICY.promptCopy));
    assert.ok(output.includes(STAR_PROMPT_POLICY.repositoryUrl));
    assert.match(output, /Maybe later.*Don't ask again.*Already starred/s);
    const stored = JSON.parse(await readFile(path, "utf8")) as StarPromptState;
    assert.equal(stored.preference, preference);
    assert.equal(stored.promptCount, 1);
    assert.equal(stored.successfulOperations, 20, "redelivered completion must not count again");
  }
});

test("a terminal timeout or Escape consumes the display and preserves success", unix, async t => {
  for (const reply of ["", "escape"]) {
    const { directory, path } = await fixture(t);
    assert.ok(run(directory, "terminal", reply).includes(STAR_PROMPT_POLICY.promptCopy));
    const stored = JSON.parse(await readFile(path, "utf8")) as StarPromptState;
    assert.equal(stored.preference, "none");
    assert.equal(stored.promptCount, 1);
    assert.equal(stored.lastDismissedAt, null);
    assert.equal(run(directory), "Workflow finished\n");
  }
});

test("terminal suppression preserves normal output, exit code and eligible local state", unix, async t => {
  const { directory, path, original } = await fixture(t);
  for (const mode of ["redirect-input", "redirect-output", "failed", "approval"]) {
    assert.equal(run(directory, mode), "Workflow finished\n");
  }
  assert.equal(run(directory, "json"), '{"status":"completed"}\n');
  for (const env of [{ CI: "1" }, { FRAMEKIT_QA: "1" }, { FRAMEKIT_STAR_PROMPT: "off" }, { FRAMEKIT_NO_STAR_PROMPT: "1" }]) {
    assert.equal(run(directory, "terminal", "", env), "Workflow finished\n");
  }
  assert.equal(await readFile(path, "utf8"), original);
});

test("malformed local state leaves an offline terminal workflow unchanged", unix, async t => {
  const { path, directory } = await fixture(t);
  await writeFile(path, "unparseable");
  assert.equal(run(directory), "Workflow finished\n");
  assert.equal(await readFile(path, "utf8"), "unparseable");
});
