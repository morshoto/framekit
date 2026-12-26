import { verifyOverlayFrames } from "./overlay-verification.js";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { HEADLESS_AUDIO_CHANNELS, HEADLESS_AUDIO_CODEC, HEADLESS_AUDIO_SAMPLE_RATE } from "./audio-output.js";
import type {
  FramekitRenderArtifactMetadata,
  FramekitRenderArtifactStream,
  FramekitRenderPlan,
  FramekitRenderProviderResult,
  FramekitRenderVerificationCheck,
  FramekitRenderVerificationResult,
  FramekitRenderArtifactVerifier,
  RationalTime,
} from "@framekit/runtime";

const execFileAsync = promisify(execFile);

export interface FfmpegRenderVerifierOptions {
  ffprobePath?: string;
  ffmpegPath?: string;
  durationToleranceSeconds?: number;
  env?: NodeJS.ProcessEnv;
}

/** Independently verifies the committed output; it does not trust provider metadata. */
export class FfmpegRenderVerifier implements FramekitRenderArtifactVerifier {
  private readonly ffprobePath: string;
  private readonly ffmpegPath: string;
  private readonly durationToleranceSeconds?: number;
  private readonly environment: NodeJS.ProcessEnv;

  public constructor(options: FfmpegRenderVerifierOptions = {}) {
    this.ffprobePath = options.ffprobePath ?? process.env.FFPROBE_BIN ?? "ffprobe";
    this.ffmpegPath = options.ffmpegPath ?? process.env.FFMPEG_BIN ?? "ffmpeg";
    this.durationToleranceSeconds = options.durationToleranceSeconds;
    this.environment = { ...process.env, ...options.env };
  }

  public async inspectReadiness(): Promise<void> {
    for (const binary of [this.ffprobePath, this.ffmpegPath]) {
      await execFileAsync(binary, ["-version"], { env: this.environment, timeout: 3000 });
    }
  }

  public async verify(plan: FramekitRenderPlan, result: FramekitRenderProviderResult): Promise<FramekitRenderVerificationResult> {
    const outputPath = resolve(result.output.path);
    const checks: FramekitRenderVerificationCheck[] = [];
    let details;
    try {
      details = await lstat(outputPath);
    } catch {
      return failed([], `render output does not exist: ${outputPath}`, "RENDER_OUTPUT_MISSING");
    }
    if (!details.isFile() || details.isSymbolicLink()) {
      return failed(checks, "render output is not a regular file", "RENDER_OUTPUT_INVALID");
    }

    const fileStats = await stat(outputPath);
    const fileDigest = await digestFile(outputPath);
    const fileIdentity = { device: fileStats.dev, inode: fileStats.ino, size: fileStats.size };
    checks.push({ name: "output-exists", passed: true, detail: "render output is a regular file", observed: { path: outputPath } });
    checks.push({ name: "output-digest", passed: /^[a-f0-9]{64}$/.test(fileDigest), detail: "render output has a SHA-256 digest", observed: fileDigest });

    let probe: ProbeResult;
    try {
      probe = await this.probe(outputPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error instanceof Error && /spawn ffprobe ENOENT/.test(error.message))) {
        return unavailable("DEPENDENCY_MISSING: ffprobe is required; install FFmpeg and ensure ffprobe is on PATH", "DEPENDENCY_MISSING");
      }
      return failed(checks, "could not inspect rendered output; check the media and FFmpeg installation", "RENDER_OUTPUT_UNPLAYABLE");
    }
    if (probe.streams.some((stream) => stream.codec_type === "audio")) {
      try {
        const peak = await this.truePeak(outputPath);
        // FFmpeg reports tenths of a dB; reject a rounded 0.0 conservatively.
        const passed = peak === "-inf" || peak < 0;
        checks.push({ name: "audio-true-peak", passed, detail: passed
          ? `decoded audio true peak is ${peak} dBFS (ceiling: below 0 dBFS)`
          : `decoded audio true peak is ${peak} dBFS; reduce mix gain below 0 dBFS and render again`, expected: "below 0 dBFS", observed: peak });
      } catch (error) {
        const detail = (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "DEPENDENCY_MISSING: ffmpeg is required; install FFmpeg and ensure ffmpeg is on PATH"
          : "measurement failed; check the rendered audio and FFmpeg installation";
        checks.push({ name: "audio-true-peak", passed: false, detail: `could not measure decoded audio true peak: ${detail}` });
      }
    }
    const video = probe.streams.find((stream) => stream.codec_type === "video");
    if (!video || video.width === undefined || video.height === undefined || !video.r_frame_rate) {
      return failed(checks, "render output has no complete video stream", "RENDER_OUTPUT_UNPLAYABLE");
    }
    const expectedFrameRate = parseRational(plan.parameters.frameRate);
    const expectedAudio = expectedAudioStream(plan);
    const audio = probe.streams.find((stream) => stream.codec_type === "audio");
    const observedFrameRate = parseFfmpegRate(video.r_frame_rate);
    const averageFrameRate = parseFfmpegRate(video.avg_frame_rate);
    const expectedDuration = rationalSeconds(plan.timeline.sequence.durationTime);
    const outputRate = rationalSeconds(expectedFrameRate);
    const frameTolerance = Number.isFinite(outputRate) && outputRate > 0 ? 1 / outputRate : 0;
    const tolerance = this.durationToleranceSeconds === undefined ? frameTolerance : Math.min(frameTolerance, this.durationToleranceSeconds);
    const durationPassed = Number.isFinite(probe.format.duration)
      && Math.abs(probe.format.duration - expectedDuration) <= tolerance;
    const frameRatePassed = observedFrameRate !== undefined && sameRational(observedFrameRate, expectedFrameRate)
      && averageFrameRate !== undefined
      && Math.abs(rationalSeconds(averageFrameRate) - rationalSeconds(expectedFrameRate)) * probe.format.duration <= 1.01;
    const decodedFrames = video.nb_read_frames && /^\d+$/.test(video.nb_read_frames) ? Number(video.nb_read_frames) : undefined;
    const expectedFrames = expectedDuration * rationalSeconds(expectedFrameRate);
    const countNumerator = BigInt(plan.timeline.sequence.durationTime.value) * BigInt(expectedFrameRate.value);
    const countDenominator = BigInt(plan.timeline.sequence.durationTime.timescale) * BigInt(expectedFrameRate.timescale);
    const floorCount = countNumerator / countDenominator;
    const ceilCount = (countNumerator + countDenominator - 1n) / countDenominator;
    const frameCountPassed = decodedFrames !== undefined && Number.isSafeInteger(decodedFrames)
      && decodedFrames > 0 && Number.isFinite(expectedFrames)
      && BigInt(decodedFrames) >= floorCount && BigInt(decodedFrames) <= ceilCount;
    const formatPassed = probe.format.format_name.split(",").some((format) => format === plan.parameters.format);
    checks.push({ name: "playable", passed: true, detail: "ffprobe read the output streams and duration" });
    checks.push({ name: "format", passed: formatPassed, detail: "output container matches the explicit request", expected: plan.parameters.format, observed: probe.format.format_name });
    checks.push({ name: "dimensions", passed: video.width === plan.parameters.width && video.height === plan.parameters.height, detail: "output dimensions match the explicit request", expected: { width: plan.parameters.width, height: plan.parameters.height }, observed: { width: video.width, height: video.height } });
    checks.push({ name: "frame-rate", passed: frameRatePassed, detail: "nominal and average output frame rates match the explicit request within one frame", expected: expectedFrameRate, observed: averageFrameRate });
    checks.push({ name: "frame-count", passed: frameCountPassed, detail: "decoded video frame count matches the canonical duration and requested frame rate, rounded only for fractional frames", expected: expectedFrames, observed: decodedFrames });
    const audioPassed = expectedAudio === undefined || (
      audio !== undefined
      && (expectedAudio.sampleRate === undefined || Number(audio.sample_rate) === expectedAudio.sampleRate)
      && (expectedAudio.channels === undefined || audio.channels === expectedAudio.channels)
      && (expectedAudio.codec === undefined || audio.codec_name === expectedAudio.codec)
    );
    checks.push({ name: "audio-stream", passed: audioPassed, detail: "audio stream matches the expected output contract", expected: expectedAudio ?? { kind: "none" }, observed: audio ?? { kind: "none" } });
    checks.push({ name: "duration", passed: durationPassed, detail: `output duration is within ${tolerance} seconds of the canonical sequence`, expected: expectedDuration, observed: probe.format.duration });
    if (checks.every((check) => check.passed)) {
      try {
        checks.push(...await verifyOverlayFrames(plan, outputPath, this.ffmpegPath, this.environment, digestFile));
      } catch {
        return unavailable("could not independently sample visible overlay frames", "RENDER_VISUAL_CHECK_UNAVAILABLE");
      }
      const source = untransformedSources(plan);
      if (source) {
        try {
          const deadline = Date.now() + 30000;
          const outputIntervals = await this.blackIntervals(outputPath, 0, source.duration, 0.999, deadline);
          const candidates = outputIntervals.filter(({ start, end }) => end - start >= 0.2 - 1e-7);
          if (candidates.length) {
            const pieces = candidates.flatMap((interval) => source.clips.flatMap((clip) => {
              const start = Math.max(interval.start, clip.timelineStart); const end = Math.min(interval.end, clip.timelineStart + clip.duration);
              return end > start ? [{ start, end, clip }] : [];
            }));
            if (pieces.length > 8) {
              return unavailable("black intervals cannot be compared within the visual verification bounds", "RENDER_VISUAL_CHECK_UNAVAILABLE");
            }
            const shortPiece = pieces.some((piece) => piece.end - piece.start < 0.2 - 1e-7);
            const comparable = pieces.filter((piece) => piece.end - piece.start >= 0.2 - 1e-7);
            if (!comparable.length) return unavailable("black intervals cannot be compared within the visual verification bounds", "RENDER_VISUAL_CHECK_UNAVAILABLE");
            const identities = new Map<string, string>();
            for (const { clip } of comparable) {
              if (identities.has(clip.path) && identities.get(clip.path) !== clip.digest) return unavailable("conflicting registered source identities", "RENDER_SOURCE_CHANGED");
              identities.set(clip.path, clip.digest);
            }
            for (const [path, digest] of identities) if (await digestFile(path, deadline) !== digest) return unavailable("registered source changed during visual verification", "RENDER_SOURCE_CHANGED");
            let mismatch: { start: number; end: number } | undefined;
            for (const piece of comparable) {
              const duration = piece.end - piece.start;
              const sourceIntervals = await this.blackIntervals(piece.clip.path, piece.clip.sourceStart + piece.start - piece.clip.timelineStart, duration, 0.5, deadline);
              const blackSource = sourceIntervals.reduce((sum, item) => sum + item.end - item.start, 0);
              if (blackSource < duration / 2) { mismatch = { start: piece.start, end: piece.end }; break; }
            }
            for (const [path, digest] of identities) if (await digestFile(path, deadline) !== digest) return unavailable("registered source changed during visual verification", "RENDER_SOURCE_CHANGED");
            if (mismatch) {
              checks.push({ name: "unexpected-black", passed: false, detail: "A black output interval corresponds to a substantially non-black bound, untransformed source range; review the rendered content.", observed: mismatch });
            } else if (shortPiece) return unavailable("black intervals cannot be compared within the visual verification bounds", "RENDER_VISUAL_CHECK_UNAVAILABLE");
          }
        } catch {
          return unavailable("could not inspect output and source for unexpected black intervals", "RENDER_VISUAL_CHECK_UNAVAILABLE");
        }
      }
    }
    let finalDetails;
    try {
      finalDetails = await lstat(outputPath);
    } catch {
      return failed(checks, `render output changed during verification: ${outputPath}`, "RENDER_OUTPUT_CHANGED");
    }
    if (!finalDetails.isFile() || finalDetails.isSymbolicLink()) {
      return failed(checks, "render output changed into a non-regular file during verification", "RENDER_OUTPUT_CHANGED");
    }
    const finalDigest = await digestFile(outputPath);
    if (finalDetails.dev !== fileIdentity.device || finalDetails.ino !== fileIdentity.inode || finalDetails.size !== fileIdentity.size || finalDigest !== fileDigest) {
      return failed(checks, "render output bytes or file identity changed during verification", "RENDER_OUTPUT_CHANGED");
    }
    checks.push({ name: "output-stability", passed: true, detail: "the verified metadata and digest refer to one unchanged output file" });
    const artifact: FramekitRenderArtifactMetadata = {
      path: result.output.path,
      format: probe.format.format_name,
      sizeBytes: fileStats.size,
      fileDigest,
      durationSeconds: probe.format.duration,
      width: video.width,
      height: video.height,
      frameRate: observedFrameRate ?? expectedFrameRate,
      streams: probe.streams.map(toArtifactStream),
    };
    const passed = checks.every((check) => check.passed);
    return { status: passed ? "passed" : "failed", checks, artifact };
  }

  private async blackIntervals(path: string, start: number, duration: number, pictureThreshold: number, deadline: number): Promise<Array<{ start: number; end: number }>> {
    const filter = `trim=start=${start}:duration=${duration},setpts=PTS-STARTPTS,blackdetect=d=0:pix_th=0.01:pic_th=${pictureThreshold},metadata=mode=print:key=lavfi.black_end`;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("visual verification deadline exceeded");
    const result = await execFileAsync(this.ffmpegPath, ["-hide_banner", "-nostats", "-v", "info", "-i", path, "-map", "0:v:0", "-an", "-vf", filter, "-progress", "pipe:1", "-f", "null", "-"], { env: this.environment, timeout: remaining, maxBuffer: 4 * 1024 * 1024 });
    const times = [...result.stdout.matchAll(/^out_time_us=(\d+)$/gm)].map((match) => Number(match[1]) / 1_000_000);
    if (!times.length || Math.max(...times) < duration - 0.1) throw new Error("incomplete visual decode");
    const intervals: Array<{ start: number; end: number }> = [];
    // blackdetect emits black_end metadata only when a later non-black frame closes the interval.
    // An interval still open at EOF includes the duration of its final decoded frame.
    const closedEnds = [...result.stderr.matchAll(/lavfi\.black_end=([\d.]+)/g)].map((match) => Number(match[1]));
    const decodedEnd = Math.min(duration, Math.max(...times));
    for (const match of result.stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)) {
      const begin = Number(match[1]); const end = Number(match[2]);
      if (!Number.isFinite(begin) || !Number.isFinite(end) || end < begin) throw new Error("invalid black interval");
      const closedByFrame = closedEnds.some((closed) => Math.abs(closed - end) < 1e-5);
      intervals.push({ start: begin, end: closedByFrame ? end : decodedEnd });
    }
    return intervals;
  }

  private async truePeak(path: string): Promise<number | "-inf"> {
    const stderr = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(this.ffmpegPath, ["-hide_banner", "-nostats", "-v", "info", "-i", path, "-map", "0:a:0", "-af", "ebur128=peak=true", "-f", "null", "-"], { env: this.environment, stdio: ["ignore", "ignore", "pipe"] });
      let tail = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { tail = (tail + chunk).slice(-32768); });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolvePromise(tail) : reject(new Error(`ffmpeg peak measurement exited with code ${code}`)));
    });
    const match = stderr.match(/True peak:\s*\n\s*Peak:\s*(-inf|[+-]?(?:\d+(?:\.\d+)?))\s*dBFS/i);
    if (!match) throw new Error("ffmpeg returned no true peak measurement");
    if (match[1]!.toLowerCase() === "-inf") return "-inf";
    const peak = Number(match[1]);
    if (!Number.isFinite(peak)) throw new Error("ffmpeg returned an invalid true peak measurement");
    return peak;
  }

  private async probe(path: string): Promise<ProbeResult> {
    const result = await execFileAsync(this.ffprobePath, [
      "-v", "error",
      "-count_frames",
      "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,sample_rate,channels",
      "-show_entries", "format=format_name,duration",
      "-of", "json",
      path,
    ], { env: this.environment, maxBuffer: 2 * 1024 * 1024 });
    const parsed = JSON.parse(result.stdout) as Partial<ProbeResult>;
    if (!Array.isArray(parsed.streams) || !parsed.format || typeof parsed.format.duration !== "string" || !Number.isFinite(Number(parsed.format.duration))) {
      throw new Error("ffprobe returned incomplete output metadata");
    }
    return {
      streams: parsed.streams as ProbeStream[],
      format: { format_name: String(parsed.format.format_name ?? ""), duration: Number(parsed.format.duration) },
    };
  }
}

interface ProbeStream {
  codec_type: "video" | "audio";
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  nb_read_frames?: string;
  sample_rate?: string;
  channels?: number;
}

interface ProbeResult {
  streams: ProbeStream[];
  format: { format_name: string; duration: number };
}

/** Compare black intervals only when no supported visual edit can explain them. */
function untransformedSources(plan: FramekitRenderPlan): { duration: number; clips: Array<{ path: string; digest: string; timelineStart: number; sourceStart: number; duration: number }> } | undefined {
  if (plan.renderer.id !== "ffmpeg-headless" || plan.timeline.sequence.titles?.length || plan.timeline.sequence.transitions?.length) return undefined;
  if (plan.timeline.sequence.occurrences.some(item => item.track > 0 && item.role === "video")) return undefined;
  const clips = plan.timeline.sequence.occurrences.filter((item) => item.track === 0 && (item.role === undefined || item.role === "video"));
  if (clips.length === 0 || clips.length > 32) return undefined;
  const sequenceDuration = rationalSeconds(plan.timeline.sequence.durationTime);
  if (!Number.isFinite(sequenceDuration) || sequenceDuration < 0.2 || sequenceDuration > 120) return undefined;
  const mapped: Array<{ path: string; digest: string; timelineStart: number; sourceStart: number; duration: number }> = [];
  let nextStart = 0;
  for (const clip of clips.sort((left, right) => rationalSeconds(left.startTime) - rationalSeconds(right.startTime))) {
    if (clip.enabled === false || clip.attachedTo || clip.transform) return undefined;
    const resource = plan.timeline.resources.find((item) => item.id === clip.mediaId);
    if (resource?.mediaKind !== "video" || resource.sourceKind !== "local-file" || !resource.source || !resource.sourceDigest) return undefined;
    const timelineStart = rationalSeconds(clip.startTime); const sourceStart = clip.sourceStartTime ? rationalSeconds(clip.sourceStartTime) : 0;
    const duration = rationalSeconds(clip.durationTime);
    if (!Number.isFinite(timelineStart) || Math.abs(timelineStart - nextStart) > 1e-7 || !Number.isFinite(sourceStart) || sourceStart < 0
      || !Number.isFinite(duration) || duration <= 0) return undefined;
    mapped.push({ path: resolve(resource.source), digest: resource.sourceDigest, timelineStart, sourceStart, duration });
    nextStart = timelineStart + duration;
  }
  if (Math.abs(nextStart - sequenceDuration) > 1e-7) return undefined;
  return { duration: sequenceDuration, clips: mapped };
}

function expectedAudioStream(plan: FramekitRenderPlan): { sampleRate?: number; channels?: number; codec?: string } | undefined {
  const resources = new Map(plan.timeline.resources.map((resource) => [resource.id, resource]));
  for (const occurrence of plan.timeline.sequence.occurrences) {
    const resource = occurrence.mediaId ? resources.get(occurrence.mediaId) : undefined;
    const stream = resource?.metadata?.streams.find((candidate) => candidate.kind === "audio");
    if (stream) {
      return plan.renderer.id === "ffmpeg-headless"
        ? { sampleRate: HEADLESS_AUDIO_SAMPLE_RATE, channels: HEADLESS_AUDIO_CHANNELS, codec: HEADLESS_AUDIO_CODEC }
        : { sampleRate: stream.sampleRate, channels: stream.channels };
    }
  }
  return undefined;
}

function toArtifactStream(stream: ProbeStream): FramekitRenderArtifactStream {
  return {
    kind: stream.codec_type,
    ...(stream.codec_name ? { codec: stream.codec_name } : {}),
    ...(stream.width !== undefined ? { width: stream.width } : {}),
    ...(stream.height !== undefined ? { height: stream.height } : {}),
    ...(stream.r_frame_rate ? { frameRate: parseFfmpegRate(stream.r_frame_rate) } : {}),
    ...(stream.sample_rate ? { sampleRate: Number(stream.sample_rate) } : {}),
    ...(stream.channels !== undefined ? { channels: stream.channels } : {}),
  };
}

function parseFfmpegRate(value: string | undefined): RationalTime | undefined {
  if (!value || !/^\d+\/\d+$/.test(value)) return undefined;
  const [numerator, denominator] = value.split("/").map(BigInt);
  if (denominator <= 0n) return undefined;
  const divisor = gcd(numerator, denominator);
  return { value: String(numerator / divisor), timescale: String(denominator / divisor) };
}

function parseRational(value: RationalTime): RationalTime {
  const numerator = BigInt(value.value);
  const denominator = BigInt(value.timescale);
  const divisor = gcd(numerator < 0n ? -numerator : numerator, denominator);
  return { value: String(numerator / divisor), timescale: String(denominator / divisor) };
}

function sameRational(left: RationalTime, right: RationalTime): boolean {
  return left.value === right.value && left.timescale === right.timescale;
}

function rationalSeconds(value: RationalTime): number {
  return Number(BigInt(value.value)) / Number(BigInt(value.timescale));
}

function gcd(left: bigint, right: bigint): bigint {
  while (right !== 0n) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left || 1n;
}

async function digestFile(path: string, deadline?: number): Promise<string> {
  const digest = createHash("sha256");
  const remaining = deadline === undefined ? undefined : deadline - Date.now();
  if (remaining !== undefined && remaining <= 0) throw new Error("visual verification deadline exceeded");
  // A source may be replaced after rendering; never block opening a substituted FIFO.
  const flags = deadline === undefined ? "r" : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  const stream = createReadStream(path, { flags: flags as string });
  const timer = remaining === undefined ? undefined : setTimeout(() => stream.destroy(new Error("visual verification deadline exceeded")), remaining);
  try {
    for await (const chunk of stream) digest.update(chunk as Buffer);
    if (deadline !== undefined && Date.now() >= deadline) throw new Error("visual verification deadline exceeded");
  } finally {
    if (timer) clearTimeout(timer);
    stream.destroy();
  }
  return digest.digest("hex");
}

function failed(checks: FramekitRenderVerificationCheck[], message: string, code: string): FramekitRenderVerificationResult {
  return { status: "failed", checks: [...checks, { name: code.toLowerCase(), passed: false, detail: message }], error: { code, message } };
}

function unavailable(message: string, code: string): FramekitRenderVerificationResult {
  return { status: "unavailable", checks: [{ name: code.toLowerCase(), passed: false, detail: message }], error: { code, message } };
}
