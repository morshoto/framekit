import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyInstalledPlugin(installPath) {
  const git = (...args) => execFileSync("git", args, { cwd: new URL("../", import.meta.url) });
  const commit = git("rev-parse", "HEAD").toString().trim();
  const tree = commit + ":plugins/framekit";
  const files = git("ls-tree", "-rz", "--name-only", tree).toString().split("\0").filter(Boolean);
  assert.ok(files.includes(".codex-plugin/plugin.json"), "Missing Codex plugin manifest in " + commit);
  for (const file of files) {
    const canonical = git("show", tree + "/" + file);
    const installed = await readFile(join(installPath, file));
    assert.ok(installed.equals(canonical), `Installed plugin ${file} differs from commit ${commit}`);
  }
}
