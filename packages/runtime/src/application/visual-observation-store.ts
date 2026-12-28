import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function observationDigest(value: unknown) {
  return "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Immutable, private records. The link is the single winner across concurrent processes. */
export class VisualObservationStore {
  constructor(private readonly directory: string) {}

  private path(id: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("VISUAL_INVALID: invalid record reference");
    return join(this.directory, id.slice(7) + ".json");
  }

  async read(id: string): Promise<unknown> {
    let raw: string;
    try { raw = await readFile(this.path(id), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const record = JSON.parse(raw);
      if (record?.digest === observationDigest([id, record.value]) && record.value) return record.value;
    } catch { /* Never include private input in diagnostics. */ }
    throw new Error("VISUAL_CORRUPT: damaged observation record");
  }

  async publish(id: string, value: unknown, recheck: () => Promise<void>): Promise<boolean> {
    const destination = this.path(id);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, randomUUID() + ".tmp");
    const bytes = JSON.stringify({ digest: observationDigest([id, value]), value });
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    try {
      await recheck();
      try { await link(temporary, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
      return true;
    } finally {
      await unlink(temporary);
    }
  }

  async localImage(data: string) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const name = randomUUID() + ".png";
    await writeFile(join(this.directory, name), Buffer.from(data, "base64"), { mode: 0o600, flag: "wx" });
    return name;
  }
}
