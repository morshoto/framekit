import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyInstalledPlugin } from "./verify-installed-plugin.mjs";

const exec = promisify(execFile);
const home = await mkdtemp(join(tmpdir(), "framekit-claude-"));
const source = "https://example.invalid/framekit.git";
const id = "framekit@framekit";
const env = {
  ...process.env,
  HOME: home,
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
};

async function plugin(...args) {
  const { stdout } = await exec("claude", ["plugin", ...args], { cwd: home, env, timeout: 60_000 });
  return stdout;
}

try {
  // Folder marketplaces read in place. Exercise Git packaging from the checked-out commit.
  const repository = new URL("../", import.meta.url).href;
  await exec("git", ["config", "--file", env.GIT_CONFIG_GLOBAL, `url.${repository}.insteadOf`, source]);
  await plugin("marketplace", "add", source, "--scope", "user");
  await plugin("install", id, "--scope", "user");
  const installed = JSON.parse(await plugin("list", "--json")).find((entry) => entry.id === id);
  assert.equal(installed?.enabled, true);
  assert.equal(installed.scope, "user");
  assert.ok(installed.mcpServers?.framekit);
  assert.match(await plugin("details", id), /Skills\s+\(1\)\s+framekit\b/);
  await verifyInstalledPlugin(installed.installPath);
  console.log("Framekit Claude Code plugin smoke test passed");
} finally {
  await rm(home, { recursive: true, force: true });
}
