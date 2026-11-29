import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Extract bounded visual review images from an already-rendered artifact. */
export class FfmpegRenderFrameExtractor {
  constructor(private readonly options: { ffmpegPath?: string } = {}) {}

  async extract(path: string, times: number[], signal?: AbortSignal): Promise<Array<{ data: string; mimeType: "image/png" }>> {
    const result: Array<{ data: string; mimeType: "image/png" }> = [];
    let total = 0;
    for (const time of times) {
      signal?.throwIfAborted();
      let bytes: Buffer;
      try {
        const output = await execFileAsync(this.options.ffmpegPath ?? process.env.FFMPEG_BIN ?? "ffmpeg", [
          "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", String(time), "-i", path,
          "-map", "0:v:0", "-vf", "scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2",
          "-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1",
        ], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 30000, signal });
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
