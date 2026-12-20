import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const exec = promisify(execFile);
export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const LOCK_STALE_MS = 180_000;

function sharedLockRoot(): string {
  // run-tests-with-isolated-home.mjs overrides TMPDIR per run, so use /tmp on POSIX
  // to serialize concurrent npm pack builds targeting the same repository dist-package/.
  return process.platform === "win32" ? os.tmpdir() : "/tmp";
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function clearIfStale(lockDir: string): Promise<void> {
  try {
    const owner = JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8")) as { pid?: number; startedAt?: number };
    const ageMs = Date.now() - (owner.startedAt ?? 0);
    if ((owner.pid !== undefined && !isProcessAlive(owner.pid)) || ageMs > LOCK_STALE_MS) {
      await rm(lockDir, { recursive: true, force: true });
    }
  } catch {
    const info = await stat(lockDir).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
      await rm(lockDir, { recursive: true, force: true });
    }
  }
}

export async function withPackLock<T>(fn: () => Promise<T>, targetRepo = repository): Promise<T> {
  const lockDir = join(sharedLockRoot(), `framekit-npm-pack-${createHash("sha256").update(targetRepo).digest("hex").slice(0, 12)}.lock`);
  const deadline = Date.now() + 120_000;
  while (true) {
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
      await clearIfStale(lockDir);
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
