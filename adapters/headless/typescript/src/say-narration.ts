import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, release } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { NarrationProvider, NarrationRequest } from "@framekit/runtime";

const execute = promisify(execFile);

export class SayNarration implements NarrationProvider {
  readonly identity;
  constructor(private readonly voice: string) {
    this.identity = { provider: "macOS say", version: release(), voice,
      license: "Apple system voice terms apply. Check usage rights before sharing." };
  }
  async synthesize(request: NarrationRequest, signal?: AbortSignal) {
    if (request.text.includes("[[") || request.text.includes("\0")) throw new Error("NARRATION_INVALID: plain text required");
    const directory = await mkdtemp(join(tmpdir(), "framekit-narration-"));
    try {
      const path = join(directory, "output.wav");
      const result = execute("/usr/bin/say", ["-v", this.voice, "-r", String(request.wordsPerMinute),
        "--file-format=WAVE", "--data-format=LEI16@48000", "-o", path, "-f", "-"],
      { signal, timeout: 30000, killSignal: "SIGKILL", maxBuffer: 8192 });
      result.child.stdin?.on("error", () => { /* The process promise reports an early exit. */ });
      result.child.stdin?.end(request.text);
      await result;
      const { stdout } = await execute(process.env.FFMPEG_BIN || "ffmpeg", ["-nostdin", "-v", "error", "-xerror",
        "-f", "wav", "-i", path, "-ar", "48000", "-ac", "1", "-f", "s16le", "pipe:1"],
      { encoding: "buffer", signal, timeout: 10000, maxBuffer: 60 * 48000 * 2, killSignal: "SIGKILL" });
      return new Int16Array(stdout.buffer, stdout.byteOffset, stdout.length / 2);
    } catch {
      signal?.throwIfAborted();
      throw new Error("NARRATION_FAILED: verify the configured voice, length and local decoder");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
