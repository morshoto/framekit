import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { verifyLocalMediaSource, type MediaSourceIdentity, type RationalTime } from "@framekit/runtime";

const execFileAsync = promisify(execFile);
const MAX_BYTES = 32 * 1024 * 1024;

export interface SourceSignalRequest {
  source: MediaSourceIdentity;
  startTime: RationalTime;
  durationTime: RationalTime;
  sampleRate: number;
  channels: number;
}

/** Point-in-time source-range signal check; this never measures output audibility. */
export async function inspectSourceSignal(request: SourceSignalRequest, options: { ffmpegPath?: string; ffprobePath?: string } = {}): Promise<"silent" | "nonzero" | "unavailable"> {
  try {
    const { source, startTime, durationTime, sampleRate, channels } = request;
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || sampleRate > 192_000
      || !Number.isSafeInteger(channels) || channels < 1 || channels > 2) return "unavailable";
    const samples = (time: RationalTime): bigint | undefined => {
      if (!/^\d+$/.test(time.value) || !/^[1-9]\d*$/.test(time.timescale)) return undefined;
      const numerator = BigInt(time.value) * BigInt(sampleRate); const denominator = BigInt(time.timescale);
      return numerator % denominator === 0n ? numerator / denominator : undefined;
    };
    const start = samples(startTime); const duration = samples(durationTime);
    if (start === undefined || duration === undefined || duration <= 0n || start + duration > BigInt(Number.MAX_SAFE_INTEGER)) return "unavailable";
    const expectedBytes = duration * BigInt(channels) * 4n;
    if (expectedBytes > BigInt(MAX_BYTES)) return "unavailable";
    await verifyLocalMediaSource(source);
    const probe = await execFileAsync(options.ffprobePath || process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-show_entries",
      "stream=codec_type,sample_rate,channels,start_time:format=start_time,format_name", "-of", "json", source.source],
    { timeout: 10_000, maxBuffer: 1024 * 1024 });
    const metadata = JSON.parse(probe.stdout) as { streams?: { codec_type?: string; sample_rate?: string; channels?: number; start_time?: string }[];
      format?: { start_time?: string; format_name?: string } };
    const audio = metadata.streams?.filter((stream) => stream.codec_type === "audio") ?? [];
    if (audio.length !== 1 || Number(audio[0]!.sample_rate) !== sampleRate || audio[0]!.channels !== channels) return "unavailable";
    const offset = audio[0]!.start_time ?? metadata.format?.start_time;
    if (offset === undefined ? metadata.format?.format_name !== "wav" : !Number.isFinite(Number(offset)) || Number(offset) !== 0) return "unavailable";
    const { stdout } = await execFileAsync(options.ffmpegPath || process.env.FFMPEG_BIN || "ffmpeg", [
      "-hide_banner", "-nostdin", "-v", "error", "-i", source.source, "-map", "0:a:0", "-vn",
      "-af", `atrim=start_sample=${start}:end_sample=${start + duration},asetpts=PTS-STARTPTS`,
      "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1",
    ], { encoding: "buffer", maxBuffer: MAX_BYTES, timeout: 30_000 });
    await verifyLocalMediaSource(source);
    const data = stdout as unknown as Buffer;
    if (data.length !== Number(expectedBytes)) return "unavailable";
    let nonzero = false;
    for (let byteOffset = 0; byteOffset < data.length; byteOffset += 4) {
      const sample = data.readFloatLE(byteOffset);
      if (!Number.isFinite(sample)) return "unavailable";
      if (sample !== 0) nonzero = true;
    }
    return nonzero ? "nonzero" : "silent";
  } catch { return "unavailable"; }
}
