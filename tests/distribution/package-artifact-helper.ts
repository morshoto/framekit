import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const exec = promisify(execFile);
export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function withPackLock<T>(fn: () => Promise<T>): Promise<T> {
  const lockDir = join(os.tmpdir(), `framekit-npm-pack-${createHash("sha256").update(repository).digest("hex").slice(0, 12)}.lock`);
  const deadline = Date.now() + 120_000;
  while (true) {
    try {
      await mkdir(lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
}

// One actual prepack/build and immutable archive serve both metadata inspection
// and independent clean local/global installs. Consumers never reuse installed state.
let artifact: Promise<{ directory: string; archive: string; files: Array<{ path: string; mode: number }> }> | undefined;

export function packageArtifact() {
  return artifact ??= (async () => {
    const directory = await mkdtemp(join(os.tmpdir(), "framekit-package-artifact-"));
    try {
      const { stdout } = await withPackLock(() => exec("npm", ["pack", "--json", "--pack-destination", directory], { cwd: repository }));
      const [packed] = JSON.parse(stdout) as Array<{ filename: string; files: Array<{ path: string; mode: number }> }>;
      assert.ok(packed);
      const archive = join(directory, packed.filename);
      await chmod(archive, 0o444);
      return { directory, archive, files: packed.files };
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  })();
}

after(async () => { const built = await artifact?.catch(() => undefined); if (built) await rm(built.directory, { recursive: true, force: true }); });
