import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const exec = promisify(execFile);
export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const ORPHAN_DIR_GRACE_MS = 30_000;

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

async function readOwner(lockDir: string): Promise<{ pid?: number; token?: string; startedAt?: number } | undefined> {
  try {
    return JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8")) as { pid?: number; token?: string; startedAt?: number };
  } catch {
    return undefined;
  }
}

async function clearIfStale(lockDir: string): Promise<void> {
  const owner = await readOwner(lockDir);
  if (owner?.pid !== undefined) {
    // Never evict a verified live owner regardless of age.
    if (isProcessAlive(owner.pid)) return;
  } else {
    const info = await stat(lockDir).catch(() => undefined);
    if (!info || Date.now() - info.mtimeMs <= ORPHAN_DIR_GRACE_MS) return;
  }
  const staleDir = `${lockDir}.stale-${randomUUID()}`;
  try {
    await rename(lockDir, staleDir);
  } catch {
    return;
  }
  // Re-verify after atomic rename in case a live owner replaced the directory concurrently.
  const movedOwner = await readOwner(staleDir);
  if (movedOwner?.pid !== undefined && isProcessAlive(movedOwner.pid)) {
    await rename(staleDir, lockDir).catch(() => undefined);
    return;
  }
  await rm(staleDir, { recursive: true, force: true });
}

export async function withPackLock<T>(
  fn: () => Promise<T>,
  targetRepo = repository,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const lockDir = join(sharedLockRoot(), `framekit-npm-pack-${createHash("sha256").update(targetRepo).digest("hex").slice(0, 12)}.lock`);
  const token = randomUUID();
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  while (true) {
    try {
      await mkdir(lockDir);
      const tmpOwner = join(lockDir, `owner.${token}.tmp`);
      await writeFile(tmpOwner, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }));
      await rename(tmpOwner, join(lockDir, "owner.json"));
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
    const current = await readOwner(lockDir);
    if (current?.token === token) {
      await rm(lockDir, { recursive: true, force: true });
    }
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
