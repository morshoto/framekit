import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Extract bounded visual review images from an already-rendered artifact. */
export class FfmpegRenderFrameExtractor {
  constructor(private readonly options: { ffmpegPath?: string; ffprobePath?: string } = {}) {}

  async extract(path: string, times: number[], signal?: AbortSignal): Promise<Array<{ data: string; mimeType: "image/png" }>> {
    const result: Array<{ data: string; mimeType: "image/png" }> = [];
    let total = 0;
    // Resolve presentation timestamps rather than asking input seeking to round a
    // fractional time forward. Keep the probe bounded and fail closed if its
    // timestamps cannot identify a unique containing frame.
    let frames: Array<{ pts: number; duration: number }>;
    let timeBase: number;
    try {
      const probe = await execFileAsync(this.options.ffprobePath ?? process.env.FFPROBE_BIN ?? "ffprobe", [
        "-v", "error", "-select_streams", "v:0", "-show_frames", "-show_streams",
        "-show_entries", "stream=time_base:frame=best_effort_timestamp,duration,pkt_duration", "-of", "json", path,
      ], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30000, signal });
      const parsed = JSON.parse(probe.stdout) as { streams?: Array<{ time_base?: string }>; frames?: Array<{ best_effort_timestamp?: number; duration?: number; pkt_duration?: number }> };
      const match = /^(\d+)\/(\d+)$/.exec(parsed.streams?.[0]?.time_base ?? "");
      if (!match) throw new Error("missing video time base");
      timeBase = Number(match[1]) / Number(match[2]);
      frames = (parsed.frames ?? []).map((frame) => ({ pts: Number(frame.best_effort_timestamp ?? NaN), duration: Number(frame.duration ?? frame.pkt_duration ?? NaN) }));
      if (!Number.isFinite(timeBase) || timeBase <= 0 || !frames.length || frames.some((frame, index) => !Number.isSafeInteger(frame.pts) || !Number.isSafeInteger(frame.duration) || frame.duration <= 0 || (index > 0 && frame.pts <= frames[index - 1]!.pts))) throw new Error("invalid frame timestamps");
    } catch (error) {
      if ((error as Error).name === "AbortError") throw error;
      throw new Error("HEADLESS_RENDER_FRAMES_FAILED: could not establish presentation timestamps", { cause: error });
    }
    for (const time of times) {
      signal?.throwIfAborted();
      const frame = frames.find((candidate, index) => {
        const end = index + 1 < frames.length ? frames[index + 1]!.pts : candidate.pts + candidate.duration;
        return time >= candidate.pts * timeBase && time < Math.min(end, candidate.pts + candidate.duration) * timeBase;
      });
      if (!frame) throw new Error("HEADLESS_RENDER_FRAMES_FAILED: no frame contains the requested time");
      let bytes: Buffer;
      try {
        const output = await execFileAsync(this.options.ffmpegPath ?? process.env.FFMPEG_BIN ?? "ffmpeg", [
          "-hide_banner", "-loglevel", "info", "-nostdin", "-copyts", "-ss", String(Math.max(0, frame.pts * timeBase - 1)), "-i", path,
          "-map", "0:v:0", "-vf", `select=eq(pts\\,${frame.pts}),showinfo,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2`,
          "-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1",
        ], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 30000, signal });
        const observed = /\bn:\s*0\s+pts:\s*(-?\d+)/.exec(output.stderr.toString());
        if (!observed || Number(observed[1]) !== frame.pts) throw new Error("decoded frame timestamp differs from probe");
        bytes = output.stdout;
      } catch (error) {
        if ((error as Error).name === "AbortError") throw error;
        throw new Error("HEADLESS_RENDER_FRAMES_FAILED: could not decode the requested frame", { cause: error });
      }
      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      total += bytes.length;
      if (bytes.length < png.length || !bytes.subarray(0, png.length).equals(png) || total > 8 * 1024 * 1024) {
        throw new Error("HEADLESS_RENDER_FRAMES_FAILED: decoded image is invalid or exceeds the size limit");
      }
      result.push({ data: bytes.toString("base64"), mimeType: "image/png" });
    }
    return result;
  }
}
