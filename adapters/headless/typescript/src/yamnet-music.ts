import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { MusicSemanticAnalyzer, MediaSourceIdentity, TimeRange } from "@framekit/runtime";

const execute = promisify(execFile);
const rate = 16000;
const maxSeconds = 30;

export class YamnetMusicAnalyzer implements MusicSemanticAnalyzer {
  constructor(private readonly python: string, private readonly script: string, private readonly model: string,
    private readonly labels: string, private readonly ffmpeg = process.env.FFMPEG_BIN || "ffmpeg") {}

  async descriptor(signal?: AbortSignal) {
    const version = await execute(this.python, ["-I", this.script, "--version"], { timeout: 8000, maxBuffer: 4096, signal });
    const decoder = await execute(this.ffmpeg, ["-version"], { timeout: 3000, maxBuffer: 65536, signal });
    const hash = createHash("sha256").update(JSON.stringify([version.stdout, decoder.stdout, maxSeconds, rate]));
    for (const file of [this.model, this.labels, this.script]) {
      const info = await stat(file);
      if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("MUSIC_MODEL_INVALID");
      hash.update(createHash("sha256").update(await readFile(file, { signal })).digest());
    }
    return { id: "framekit.music.yamnet", model: "YAMNet AudioSet", provider: "LiteRT",
      version: "1", configurationDigest: "sha256:" + hash.digest("hex") };
  }

  async analyze(source: MediaSourceIdentity, requestedRange: TimeRange, signal?: AbortSignal) {
    const started = performance.now();
    const start = Math.ceil(requestedRange.start * rate);
    const count = Math.min(maxSeconds * rate, Math.floor(requestedRange.end * rate) - start);
    if (count < 15600) throw new Error("INSUFFICIENT_COVERAGE");
    const { stdout } = await execute(this.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", "-threads", "1", "-protocol_whitelist", "file", "-format_whitelist", "wav,mp3",
      "-ss", String(start / rate), "-i", source.source, "-map", "0:a:0", "-vn", "-t", String(count / rate),
      "-ac", "1", "-ar", String(rate), "-f", "f32le", "pipe:1",
    ], { encoding: "buffer", signal, timeout: 10000, maxBuffer: maxSeconds * rate * 4, killSignal: "SIGKILL" });
    const samples = Math.min(count, Math.floor(stdout.length / 4));
    if (samples < 15600) throw new Error("INSUFFICIENT_COVERAGE");
    const result = execute(this.python, ["-I", this.script, this.model, this.labels],
      { signal, timeout: 15000, maxBuffer: 128 * 1024, killSignal: "SIGKILL" });
    result.child.stdin?.on("error", () => { /* Early provider exit rejects the process promise. */ });
    result.child.stdin?.end(stdout.subarray(0, samples * 4));
    const { classes, embedding, speechPeak, windows } = JSON.parse((await result).stdout);
    return { classes, embedding, speechPeak, sourceTimebase: { value: "1", timescale: String(rate) },
      requestedRange, coverage: { start: start / rate, end: (start + samples) / rate,
        startTime: { value: String(start), timescale: String(rate) }, durationTime: { value: String(samples), timescale: String(rate) } },
      resources: { windows, elapsedMs: performance.now() - started }, sampling: "16 kHz mono, 15600-sample windows, 7680-sample hop plus final window" };
  }
}
