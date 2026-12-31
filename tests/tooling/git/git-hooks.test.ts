import assert from "node:assert/strict";
import { cp, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { access, constants, stat } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { basename, dirname, resolve } from "node:path";
import { hasNativeChanges, isNativePath } from "../../../scripts/staged-native-changes.mjs";
import { installHooks } from "../../../scripts/install-git-hooks.mjs";
import { finalCutMcpEnvironment } from "../../support/final-cut/test-environment.js";

const exec = promisify(execFile);
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cleanGitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);

function git(directory: string, args: string[]) {
  return exec("git", args, { cwd: directory, env: cleanGitEnvironment });
}

test("native staged-path detection covers Swift, Xcode, and toolchain files only", () => {
  assert.equal(isNativePath("adapters/final-cut/swift-bridge/FinalCutWorkflowExtension.swift"), true);
  assert.equal(isNativePath("adapters/final-cut/swift-bridge/FramekitFinalCutWorkflow.xcodeproj/project.pbxproj"), true);
  assert.equal(isNativePath("nix/xcode-version.json"), true);
  assert.equal(isNativePath("adapters/final-cut/typescript/src/native.ts"), false);
  assert.equal(isNativePath("packages/runtime/src/runtime.ts"), false);
  assert.equal(hasNativeChanges(["README.md", "apps/mcp-server/src/server.ts"]), false);
  assert.equal(hasNativeChanges(["README.md", "nix/xcode-version.json"]), true);
});

test("hook installer configures a temporary repository idempotently", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-hooks-"));
  await mkdir(join(directory, ".githooks"), { recursive: true });
  const hookPath = join(directory, ".githooks", "pre-commit");
  await writeFile(hookPath, "#!/bin/sh\nexit 0\n");
  await chmod(hookPath, 0o755);
  await git(directory, ["init", "--quiet"]);

  const first = installHooks(directory);
  const second = installHooks(directory);
  assert.equal(first.hooksPath, ".githooks");
  assert.equal(second.hookPath, hookPath);
  assert.equal((await git(directory, ["config", "--get", "core.hooksPath"])).stdout.trim(), ".githooks");
  await access(hookPath, constants.X_OK);
  assert.notEqual((await stat(hookPath)).mode & 0o111, 0);
});

test("hook installer isolates Git config for linked worktrees", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-worktree-config-"));
  await mkdir(join(directory, ".githooks"), { recursive: true });
  const hookPath = join(directory, ".githooks", "pre-commit");
  await writeFile(hookPath, "#!/bin/sh\nexit 0\n");
  await chmod(hookPath, 0o755);
  await git(directory, ["init", "--quiet"]);
  await git(directory, ["config", "user.email", "test@example.com"]);
  await git(directory, ["config", "user.name", "Framekit Test"]);
  await writeFile(join(directory, "README.md"), "test\n");
  await git(directory, ["add", "README.md"]);
  await git(directory, ["commit", "--quiet", "-m", "init"]);

  installHooks(directory);

  assert.equal(
    (await git(directory, ["config", "--get", "extensions.worktreeConfig"])).stdout.trim(),
    "true",
  );
  assert.equal(
    (await git(directory, ["config", "--worktree", "--get", "core.bare"])).stdout.trim(),
    "false",
  );
  assert.equal(
    (await git(directory, ["config", "--worktree", "--get", "core.hooksPath"])).stdout.trim(),
    ".githooks",
  );

  const linkedWorktree = `${directory}-linked`;
  const linkedBranch = `linked-${basename(directory)}`;
  await git(directory, ["worktree", "add", "--quiet", linkedWorktree, "-b", linkedBranch]);
  try {
    await git(linkedWorktree, ["config", "core.bare", "true"]);
    assert.equal(
      (await git(directory, ["rev-parse", "--is-bare-repository"])).stdout.trim(),
      "false",
    );
  } finally {
    await git(directory, ["worktree", "remove", "--force", linkedWorktree]);
  }
});

test("pre-commit hook is executable and shell-valid", async () => {
  const hookPath = join(repository, ".githooks", "pre-commit");
  await access(hookPath, constants.X_OK);
  assert.notEqual((await stat(hookPath)).mode & 0o111, 0);
  await exec("bash", ["-n", hookPath]);
});

async function hookFixture(t: test.TestContext) {
  const root = await mkdtemp(join(os.tmpdir(), "framekit-hook-execution-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init", "--quiet"]);
  await cp(join(repository, ".githooks"), join(root, ".githooks"), { recursive: true });
  await symlink(join(repository, "scripts"), join(root, "scripts"));
  await mkdir(join(root, "bin"));
  await symlink(process.execPath, join(root, "bin/node"));
  await writeFile(join(root, "bin/pnpm"), "#!/bin/sh\nexit 17\n", { mode: 0o755 });
  installHooks(root);
  const env = { ...cleanGitEnvironment, PATH: join(root, "bin") + ":" + process.env.PATH };
  return { root, env };
}

test("complete hook checks the active index without pnpm or working tree content", async t => {
  const { root, env } = await hookFixture(t);
  const file = join(root, "odd\nname.ts");
  const index = join(root, "alternate");
  const alternate = { ...env, GIT_INDEX_FILE: index };
  await writeFile(file, ["API", "_KEY", "=hidden-value\n"].join("") + ["/", "Users", "/example/file"].join(""));
  await exec("git", ["add", "--", file], { cwd: root, env: alternate });
  await writeFile(file, "safe\n");
  await git(root, ["add", "--", file]);
  const hook = (environment: NodeJS.ProcessEnv) => exec(".githooks/pre-commit", [], { cwd: root, env: environment });
  assert.match((await hook(env)).stdout, /pre-commit checks passed/);
  await assert.rejects(hook(alternate), (error: { stderr: string }) => {
    assert.match(error.stderr, /credential/);
    assert.match(error.stderr, /user-specific path/);
    assert.doesNotMatch(error.stderr, /hidden-value|example\/file/);
    return true;
  });
  await git(root, ["config", "--worktree", "core.hooksPath", "wrong"]);
  await assert.rejects(hook(env), /Git configuration is unsafe/);
});

test("pre-push validates units before forwarding all ref updates to Git LFS", async t => {
  const { root, env } = await hookFixture(t);
  await cp(join(repository, "package.json"), join(root, "package.json"));
  await writeFile(join(root, "bin/git-lfs"), '#!/bin/sh\necho "$@" > lfs-args\ncat > lfs-input\n', { mode: 0o755 });
  const version = JSON.parse(await readFile(join(root, "package.json"), "utf8")).packageManager.slice(5);
  await writeFile(join(root, "bin/pnpm"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi
echo "$FRAMEKIT_EDITOR $FRAMEKIT_COMMIT_VALIDATION $FRAMEKIT_FINAL_CUT_HEADLESS $FRAMEKIT_FINAL_CUT_NATIVE_WRITES $FRAMEKIT_AUTO_CONNECT $@" >> commands
if [ "$2" = build ] && [ -n "$FAIL_BUILD" ]; then exit 17; fi
`);
  const zero = "0".repeat(40);
  const oid = "1".repeat(40);
  const deletion = `(delete) ${zero} refs/heads/old ${oid}\n`;
  const updates = deletion + `refs/heads/new ${oid} refs/heads/new ${zero}\n`;
  const push = (input: string, fail = "") => exec("bash", ["-c", 'printf "%s" "$UPDATES" | .githooks/pre-push origin local'], {
    cwd: root, env: { ...env, UPDATES: input, FAIL_BUILD: fail, FRAMEKIT_EDITOR: "final-cut-live" },
  });
  await push(deletion);
  assert.equal(await readFile(join(root, "lfs-input"), "utf8"), deletion);
  await assert.rejects(access(join(root, "commands")));
  await assert.rejects(push(updates, "yes"));
  assert.equal(await readFile(join(root, "lfs-input"), "utf8"), deletion);
  await push(updates);
  const commands = (await readFile(join(root, "commands"), "utf8")).trim().split("\n");
  assert.equal(commands.length, 3);
  assert.match(commands[0]!, /^fixture 1 1 0 0 run build --incremental/);
  assert.equal(commands[0], commands[1]);
  assert.match(commands[2]!, /^fixture 1 1 0 0 run test unit --file /);
  assert.doesNotMatch(commands[2]!, /package-distribution/);
  assert.equal(await readFile(join(root, "lfs-input"), "utf8"), updates);
  assert.equal(await readFile(join(root, "lfs-args"), "utf8"), "pre-push origin local\n");

  const base = (await git(root, ["write-tree"])).stdout.trim();
  const changed = "packages/runtime/test/reorder-preview.test.ts";
  await mkdir(dirname(join(root, changed)), { recursive: true });
  await writeFile(join(root, changed), "// fixture\n");
  await git(root, ["add", changed]);
  const tree = (await git(root, ["write-tree"])).stdout.trim();
  await push(`refs/heads/work ${tree} refs/heads/work ${base}\n`);
  const selected = (await readFile(join(root, "commands"), "utf8")).trim().split("\n").at(-1);
  assert.equal(selected, `fixture 1 1 0 0 run test unit --file ${changed}`);
});

test("Git configuration guard is available as a developer command", async () => {
  const manifest = JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  assert.equal(manifest.scripts?.["check:git-config"], "node scripts/check-git-config.mjs");
});

test("pinned pnpm self-management is already recorded in the lockfile", async () => {
  const manifest = JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as { packageManager?: string };
  const version = manifest.packageManager?.replace(/^pnpm@/, "");
  assert.ok(version);
  const lockfile = await readFile(join(repository, "pnpm-lock.yaml"), "utf8");
  const escapedVersion = version.replaceAll(".", "\\.");
  assert.match(lockfile, new RegExp(`(?:^|\\n)\\s+pnpm:\\n\\s+specifier: ${escapedVersion}\\n\\s+version: ${escapedVersion}`));
  assert.match(lockfile, new RegExp(`(?:^|\\n)\\s+pnpm@${escapedVersion}:`));
  assert.match(lockfile, new RegExp(`[\'\"]@pnpm/exe(?:\\.[^\'\"]+)?@${escapedVersion}[\'\"]`));
});

test("commit validation forces headless fixture isolation", () => {
  const environment = finalCutMcpEnvironment({
    FRAMEKIT_COMMIT_VALIDATION: "1",
    FRAMEKIT_EDITOR: "fixture",
    FRAMEKIT_FINAL_CUT_HEADLESS: "0",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "1",
  });
  assert.equal(environment.FRAMEKIT_EDITOR, "final-cut-live");
  assert.equal(environment.FRAMEKIT_FINAL_CUT_HEADLESS, "1");
  assert.equal(environment.FRAMEKIT_AUTO_CONNECT, "0");
  assert.equal(environment.FRAMEKIT_FINAL_CUT_NATIVE_WRITES, "0");

  assert.throws(() => finalCutMcpEnvironment({
    FRAMEKIT_COMMIT_VALIDATION: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
  }), /TEST_ISOLATION_REQUIRED/);
});

test("Final Cut MCP test environment requires isolated state", () => {
  assert.throws(() => finalCutMcpEnvironment({ FRAMEKIT_TEST_STATE_DIR: "" }), /TEST_ISOLATION_REQUIRED/);
  assert.throws(() => finalCutMcpEnvironment({ FRAMEKIT_STATE_DIR: process.env.FRAMEKIT_TEST_ORIGINAL_HOME ?? "/" }), /TEST_ISOLATION_REQUIRED/);
});

test("Final Cut MCP test state cannot escape through a symlink", async (t) => {
  if (process.platform === "win32") {
    t.skip("requires directory symlink privileges; run on POSIX or privileged Windows");
    return;
  }
  const root = await mkdtemp("/tmp/framekit-isolation-test-");
  try {
    const outside = join(root, "outside");
    await symlink("/", outside);
    assert.throws(() => finalCutMcpEnvironment({
      FRAMEKIT_COMMIT_VALIDATION: "1",
      FRAMEKIT_TEST_STATE_DIR: root,
      FRAMEKIT_STATE_DIR: outside,
    }), /TEST_ISOLATION_REQUIRED/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
