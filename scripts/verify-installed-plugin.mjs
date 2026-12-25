import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyInstalledPlugin(installPath) {
  for (const file of [
    "skills/framekit/SKILL.md",
    "references/tests/codex-video-production-e2e.md",
    ".mcp.json",
  ]) {
    const canonical = await readFile(new URL(`../plugins/framekit/${file}`, import.meta.url));
    const installed = await readFile(join(installPath, file));
    assert.ok(installed.equals(canonical), `Installed ${file} differs from the canonical plugin`);
  }
}
