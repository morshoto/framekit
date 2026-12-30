import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { images, probeVisualStream } from "./ffmpeg-source-discovery.js";

const run = promisify(execFile);
const maxPresentations = 240;
const maxPlaybackSeconds = 2;

// Allow for outward rounding at both ends. Near either limit, align the
// request to a whole number of presentations on each side of the anchor.
// Its cadence is an estimate for VFR. The decoder checks the actual PTS.
export function suggestMotionWindow(anchor: number, frameSeconds: number, centerSeconds: number, radiusSeconds: number) {
  const halfLimit = Math.min(maxPlaybackSeconds / 2, maxPresentations / 2 * frameSeconds);
  if (radiusSeconds + frameSeconds <= halfLimit) return { centerSeconds, radiusSeconds };
  const wholeFrames = Math.floor(halfLimit / frameSeconds);
  return { centerSeconds: anchor, radiusSeconds: wholeFrames ? Math.min(radiusSeconds, wholeFrames * frameSeconds) : radiusSeconds };
}

// Keep both endpoints and the two presentations adjacent to the cut.
function selectSide(ticks: number[], limit: number) {
  if (ticks.length <= limit) return ticks;
  return Array.from({ length: limit }, (_, i) => ticks[Math.round(i * (ticks.length - 1) / (limit - 1))]!);
}

export async function decodeMotion(file: string, window: { centerSeconds: number; radiusSeconds: number }, parent: AbortSignal,
  options: { ffmpegPath?: string; ffprobePath?: string } = {}) {
  const { centerSeconds: center, radiusSeconds: radius } = window;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(30_000)]);
  signal.throwIfAborted();
  if (!Number.isFinite(center) || center < 0 || !Number.isFinite(radius) || radius <= 0 || radius > 1) {
    throw new Error("MOTION_INVALID: use a center in the video and a radius up to one second");
  }
  const path = resolve(file);
  const durations = new Map<number, number>();
  const { input, video, starts, metadata } = await probeVisualStream(path, options, signal, durations);
  if (!video) throw new Error("MOTION_UNAVAILABLE: no video stream");
  const { timebase, startPts, containerStartMicros, durationTicks } = metadata;
  const seconds = (ticks: number) => ticks * Number(timebase.value) / Number(timebase.timescale);
  const durationSeconds = seconds(durationTicks);
  if (center > durationSeconds) throw new Error("MOTION_INVALID: center outside video");
  const requested = { start: center - radius, end: center + radius };
  const clamped = { start: Math.max(0, requested.start), end: Math.min(durationSeconds, requested.end) };
  const ends = new Map<number, number>();
  const inside: number[] = [];
  let continuous = true;
  let previousEnd: number | undefined;
  for (const [i, tick] of starts.entries()) {
    if (seconds(tick) >= clamped.end - 1e-10) break;
    const next = starts[i + 1] ?? durationTicks;
    if (seconds(next) <= clamped.start + 1e-10) continue;
    const duration = durations.get(startPts + tick);
    const end = duration === undefined ? tick : Math.min(next, tick + duration);
    if (duration !== undefined && seconds(end) <= clamped.start + 1e-10) continue;
    if (!duration || (previousEnd !== undefined && previousEnd < tick)) continuous = false;
    if (inside.length === maxPresentations || next <= tick) throw new Error("MOTION_UNAVAILABLE: narrow the window or check video timestamps");
    ends.set(tick, end);
    previousEnd = end;
    inside.push(tick);
  }
  if (!inside.length) throw new Error("MOTION_UNAVAILABLE: no presentation in this window");
  const endOf = (tick: number) => ends.get(tick)!;
  const before = inside.filter(tick => seconds(tick) < center);
  const after = inside.slice(before.length);
  const selected = [...selectSide(before, Math.max(6, 12 - after.length)), ...selectSide(after, Math.max(6, 12 - before.length))];
  const firstTick = inside[0]!;
  const endTick = endOf(inside.at(-1)!);
  const decoded = { start: seconds(firstTick), end: seconds(endTick) };
  const ffmpeg = options.ffmpegPath || process.env.FFMPEG_BIN || "ffmpeg";
  const seek = Math.max(0, seconds(startPts) - containerStartMicros / 1e6 + decoded.start - 1);
  const common = ["-nostdin", "-hide_banner", "-xerror", "-copyts", ...input, "-threads", "1", "-filter_threads", "1",
    "-ss", seek.toFixed(6), "-i", path, "-map", "0:" + video.index, "-an", "-sn", "-dn", "-map_metadata", "-1"];
  const pts = selected.map(tick => startPts + tick);
  const select = pts.map(value => "eq(pts," + value + ")").join("+");
  const result = await run(ffmpeg, [...common, "-vf",
    "select='" + select + "',showinfo,scale=240:160:force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-frames:v", String(pts.length), "-fps_mode", "passthrough", "-threads", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
  { signal, encoding: "buffer", maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL" });
  const log = result.stderr.toString();
  const observed = [...log.matchAll(/\bn:\s*\d+\s+pts:\s*(-?\d+)/g)].map(match => Number(match[1]));
  const pngs = images(result.stdout, pts.length);
  if (!log.includes("config in time_base: " + video.time_base + ",") || observed.length !== pts.length ||
      pngs.length !== pts.length || pts.some((tick, i) => observed[i] !== tick)) {
    throw new Error("MOTION_UNAVAILABLE: decoded presentation timestamps differ from probe");
  }
  const gaps: Array<{ start: number; end: number }> = [];
  if (decoded.start > clamped.start) gaps.push({ start: clamped.start, end: decoded.start });
  for (let i = 1; i < inside.length; i++) {
    const previousEnd = endOf(inside[i - 1]!);
    const tick = inside[i]!;
    if (previousEnd < tick) gaps.push({ start: seconds(previousEnd), end: seconds(tick) });
  }
  const cadenceTicks: number[] = [];
  const samples = selected.map((tick, i) => {
    if (i) {
      const previous = selected[i - 1]!;
      cadenceTicks.push(tick - previous);
    }
    return { pts: observed[i]!, seconds: seconds(tick), side: seconds(tick) < center ? "before" : "after",
      data: pngs[i]!.toString("base64") };
  });
  if (decoded.end < clamped.end) gaps.push({ start: decoded.end, end: clamped.end });
  const missingSides = ["before", "after"].filter(side => !samples.some(sample => sample.side === side));
  // Encode every presentation in the window independently of the still selection.
  let playback: Buffer | undefined;
  // Rounding the endpoints independently can push an exact two seconds over the limit.
  const playbackTicks = BigInt(endTick) - BigInt(firstTick);
  if (continuous && playbackTicks * BigInt(timebase.value) <= BigInt(maxPlaybackSeconds) * BigInt(timebase.timescale)) {
    try {
      const clip = await run(ffmpeg, [...common, "-loglevel", "info", "-map_chapters", "-1", "-vf",
        `trim=start_pts=${pts[0]}:end_pts=${startPts + endTick},showinfo,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2`,
        "-fps_mode", "passthrough", "-frames:v", String(inside.length), "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p",
        "-bf", "0", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      { signal, encoding: "buffer", maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL" });
      const encoded = [...clip.stderr.toString().matchAll(/\bn:\s*\d+\s+pts:\s*(-?\d+)/g)].map(match => Number(match[1]));
      if (encoded.length === inside.length && encoded.every((tick, i) => tick === startPts + inside[i]!) &&
          clip.stdout.includes("mdat") && clip.stdout.subarray(4, 8).toString() === "ftyp") playback = clip.stdout;
    } catch {
      signal.throwIfAborted();
    }
  }
  return { requested, clamped, decoded, timebase, startPts, containerStartMicros, durationSeconds,
    centerSeconds: center, samples, cadenceTicks, gaps, missingSides, playback };
}
