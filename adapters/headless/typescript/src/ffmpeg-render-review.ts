import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";

const run = promisify(execFile);

/** Small, bounded buffers for offline straight-cut comparisons. No image or
 * audio bytes are returned over MCP. A missing audio stream is not silence. */
export async function decodeReviewMedia(path: string, fps: number, first: number, frames: number, signal: AbortSignal) {
  if (
    !isAbsolute(path) ||
    !Number.isInteger(fps) ||
    fps < 1 ||
    fps > 60 ||
    !Number.isSafeInteger(first) ||
    first < 0 ||
    !Number.isSafeInteger(frames) ||
    frames < 1 ||
    frames > 62 * fps
  )
    throw new Error("Invalid review window");
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const common = [
    "-nostdin",
    "-v",
    "error",
    "-threads",
    "2",
    "-protocol_whitelist",
    "file,pipe",
    "-format_whitelist",
    "mov,matroska,webm,avi,mpegts",
    "-i",
    path,
    ...(first ? ["-ss", String(first / fps)] : []),
    "-t",
    String(frames / fps),
  ];
  const options = { signal, timeout: 15_000, killSignal: "SIGKILL" as const, maxBuffer: 8 * 1024 * 1024 };
  const { stdout } = await run(ffmpeg, ["-version"], { ...options, maxBuffer: 64 * 1024 });
  const version = /^ffmpeg version (\S+)/.exec(stdout)?.[1];
  if (!version) throw new Error("FFmpeg version unavailable");
  const { stdout: pixels } = await run(
    ffmpeg,
    [...common, "-map", "0:v:0", "-vf", `fps=${fps},scale=32:18:flags=area`, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
    { ...options, encoding: "buffer" },
  );
  if (pixels.length !== frames * 32 * 18 * 3) throw new Error("Incomplete review picture");
  let pcm: Float32Array | undefined;
  try {
    const { stdout: bytes } = await run(ffmpeg, [...common, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"], {
      ...options,
      encoding: "buffer",
    });
    const decoded = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    if (Math.abs(decoded.length - Math.round((frames * 16000) / fps)) <= 2 && decoded.every(Number.isFinite)) pcm = decoded;
  } catch {
    signal.throwIfAborted();
  }
  return { pixels, pcm, version };
}
