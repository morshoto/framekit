import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { storyboardTickBounds, verifyLocalMediaSource, visualFrameId, type MediaSourceIdentity } from "@framekit/runtime";
import { scoutScale, selectExpression, selectRepresentatives } from "./visual-sampling.js";

const run = promisify(execFile);
const frameLimit = 480;
const timeLimit = 30_000;
const stillThreshold = 0.002;
const imageFilters = "scale=240:160:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p,signalstats,metadata=mode=print,showinfo";

interface DiscoveryOptions {
  /** First-video-relative seconds. Issue only the displayed frame containing this instant. */
  targetSeconds?: number;
  /** One complete presentation nearest the middle of a source interval. */
  targetRange?: Range;
  maxFrames?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  ffmpegPath?: string;
  ffprobePath?: string;
  visualCommand?: string;
}

interface Stream {
  index: number;
  width?: number;
  height?: number;
  codec_type: string;
  disposition?: { attached_pic?: number };
  time_base?: string;
  start_pts?: number;
  duration_ts?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  side_data_list?: { rotation?: number }[];
  tags?: { rotate?: string };
}

interface Range { start: number; end: number }
interface Sample extends Range {
  png: Buffer;
  cut?: boolean;
  localized?: boolean;
  motion: number;
  contrast: number;
  black: boolean;
}

function ratio(text?: string) {
  const [n, d] = (text ?? "").split("/").map(Number);
  return Number.isSafeInteger(n) && Number.isSafeInteger(d) && n > 0 && d > 0 ? n / d : 0;
}

function packetTiming(csv: string, origin: number, streamDuration?: number, durations?: Map<number, number>) {
  const starts: number[] = [];
  let last = -Infinity;
  let length = 0;
  for (const row of csv.matchAll(/^(-?\d+),([^,\r\n]+)/gm)) {
    const pts = Number(row[1]);
    if (!Number.isSafeInteger(pts) || pts < origin) continue;
    starts.push(pts - origin);
    const duration = Number(row[2]);
    if (Number.isSafeInteger(duration) && duration > 0) durations?.set(pts, duration);
    if (pts > last) {
      last = pts;
      length = Number(row[2]);
    }
  }
  const duration = Number.isSafeInteger(length) && length > 0 ? last + length - origin : streamDuration;
  if (!starts.length || duration === undefined || duration <= last - origin) {
    throw new Error("MEDIA_PROBE_FAILED: unknown final video packet duration");
  }
  starts.sort((a, b) => a - b);
  // Encoder delay in an earlier audio stream can move the container origin
  // before the first displayed video packet. Normalize both ends together.
  const lead = starts[0]!;
  return { starts: starts.map(pts => pts - lead), duration: duration - lead, startPts: origin + lead };
}

function metadataFor(streams: Stream[], video: Stream | undefined, seconds: number) {
  const base = video?.time_base ?? "1/1000000";
  const [value, timescale] = base.split("/");
  const durationTicks = video ? video.duration_ts : Math.round(seconds / ratio(base));
  const frameRate = ratio(video?.avg_frame_rate) ? video!.avg_frame_rate! : video?.r_frame_rate;
  const rotation = video?.side_data_list?.find(s => s.rotation !== undefined)?.rotation ?? Number(video?.tags?.rotate ?? 0);
  const startPts = video?.start_pts ?? 0;
  if (!value || !timescale || !ratio(base) || durationTicks === undefined || !Number.isSafeInteger(durationTicks) || durationTicks <= 0 ||
      !Number.isSafeInteger(startPts) || !Number.isFinite(rotation) || (video && !ratio(frameRate))) {
    throw new Error("MEDIA_PROBE_FAILED: invalid video timing or rotation");
  }
  return { hasAudio: streams.some(s => s.codec_type === "audio"), hasVideo: !!video,
    frameRate, rotation, startPts, timebase: { value, timescale }, durationTicks };
}

// Seek to distributed bursts so adjacent frames can still reveal short actions.
// Visit the tail second, even if later windows exhaust the deadline.
function schedule(starts: number[], tick: number, budget: number) {
  if (starts.length <= budget) return [{ offset: 0, size: budget }];
  const windows = Math.min(12, Math.max(2, Math.floor(budget / 8)));
  const size = Math.floor(budget / windows);
  const last = starts[starts.length - size]! * tick;
  const order = [0, windows - 1, ...Array.from({ length: windows - 2 }, (_, i) => i + 1)];
  return order.map(i => ({ offset: i * last / (windows - 1), size }));
}

// PNG payloads can contain arbitrary bytes. Follow chunk lengths, never scan
// compressed data for a delimiter.
export function images(bytes: Buffer, limit: number) {
  const result: Buffer[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const start = offset;
    if (result.length >= limit || bytes.toString("hex", offset, offset + 8) !== "89504e470d0a1a0a") {
      throw new Error("invalid image stream");
    }
    offset += 8;
    for (;;) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString("ascii", offset + 4, offset + 8);
      offset += length + 12;
      if (offset > bytes.length) throw new Error("truncated PNG");
      if (type === "IEND") break;
    }
    result.push(bytes.subarray(start, offset));
  }
  return result;
}

function samples(bytes: Buffer, log: string, video: Stream, duration: number, size: number, starts: number[],
  selection?: Awaited<ReturnType<typeof selectRepresentatives>>) {
  const pngs = images(bytes, size);
  const rows = log.split(/^\[Parsed_metadata_\d+ @ [^\]]+\] frame:/m).slice(1);
  if (!pngs.length || pngs.length !== rows.length || !log.includes("config in time_base: " + video.time_base + ",")) {
    throw new Error("unmatched image timestamps");
  }
  const timing = rows.map((row, index) => {
    const match = /\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+(?:\s+duration:\s*(\d+))?/.exec(row);
    if (!match || Number(match[1]) !== index) throw new Error("invalid presentation order");
    return { start: Number(match[2]) - (video.start_pts ?? 0), length: Number(match[3]) };
  });
  if (selection && (rows.length !== selection.indices.length ||
      timing.some((t, i) => t.start !== starts[selection.indices[i]!]))) throw new Error("unaligned scout");
  return rows.flatMap((row, index): Sample[] => {
    const { start, length } = timing[index]!;
    const selected = selection?.indices[index];
    const next = selected === undefined ? timing[index + 1]?.start : starts[selected + 1] ?? duration;
    // For a burst boundary, look up the next presentation timestamp without
    // decoding an extra image. Older showinfo may not report frame duration.
    const packet = next === undefined ? starts.indexOf(start) : -1;
    const end = next ?? (packet >= 0 ? starts[packet + 1] ?? duration : start + length);
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end <= start) return [];
    function metric(key: string) {
      const value = Number(row.split("lavfi.signalstats." + key + "=")[1]?.split(/\s/)[0]);
      if (!Number.isFinite(value)) throw new Error("missing signal measurement");
      return value;
    }
    const motion = Math.max(metric("YDIF"), metric("UDIF"), metric("VDIF")) / 255;
    return [{ start, end, motion,
      ...(selection && { cut: selection.cuts.has(selected!), localized: selection.changes.has(selected!) }),
      png: pngs[index]!, black: metric("YHIGH") <= 24,
      contrast: (metric("YMAX") - metric("YMIN")) / 255 }];
  });
}

function summarize(samples: Sample[], sourceDigest: string, duration: number) {
  const ranges: Range[] = [];
  const groups: Sample[][] = [];
  const observed = new Map<number, Sample>();
  for (const sample of samples) {
    // A seek can land on a frame already measured with its predecessor.
    // The first frame after a seek has no motion baseline.
    const existing = observed.get(sample.start);
    if (!existing || sample.motion > existing.motion) observed.set(sample.start, sample);
  }
  for (const sample of [...observed.values()].sort((a, b) => a.start - b.start)) {
    const range = ranges.at(-1);
    const group = groups.at(-1);
    if (!range || sample.start !== range.end) {
      ranges.push({ start: sample.start, end: sample.end });
      sample.motion = 0;
      sample.cut = false;
    } else {
      range.end = sample.end;
      if (group && !sample.localized && sample.motion < stillThreshold && sample.black === group[0]!.black) {
        group.push(sample);
        continue;
      }
    }
    groups.push([sample]);
  }
  const frames = groups.map(group => {
    const frame = group[Math.floor(group.length / 2)]!;
    const id = visualFrameId(sourceDigest, frame, frame.png);
    return { id, start: frame.start, end: frame.end, mimeType: "image/png" as const, data: frame.png.toString("base64") };
  });
  const intervals = groups.map((group, index) => {
    const first = group[0]!;
    return { start: first.start, end: group.at(-1)!.end, frameId: frames[index]!.id,
      cut: first.cut ?? first.motion >= 0.35, motion: first.motion, black: first.black,
      frozen: group.length >= 3 && group.slice(1).every(s => s.motion < stillThreshold),
      contrast: group[Math.floor(group.length / 2)]!.contrast };
  });
  const complete = ranges.length === 1 && ranges[0]!.start === 0 && ranges[0]!.end === duration;
  const status: "complete" | "partial" | "unavailable" = complete ? "complete" : frames.length ? "partial" : "unavailable";
  return { status, coverage: { frames: observed.size, ranges }, intervals, frames };
}

export async function probeVisualStream(path: string, options: DiscoveryOptions, signal: AbortSignal, durations?: Map<number, number>) {
  // A playlist would bind the digest of a manifest to images from other files.
  const input = ["-protocol_whitelist", "file", "-max_alloc", "67108864", "-format_whitelist",
    "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,flv,ogg,mxf,asf,wav,mp3,flac,aac"];
  const probe = await Promise.resolve().then(() => run(options.ffprobePath ?? (process.env.FFPROBE_BIN || "ffprobe"), [
    "-v", "error", ...input, "-show_entries",
    "stream=index,codec_type,width,height,time_base,start_pts,duration_ts,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:stream_side_data=rotation:stream_tags=rotate:format=duration,start_time,format_name",
    "-of", "json", path,
  ], { signal, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" })).catch((error: NodeJS.ErrnoException) => {
    signal.throwIfAborted();
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new Error("DEPENDENCY_MISSING: install ffprobe on PATH");
    throw new Error("MEDIA_PROBE_FAILED: check the source and ffprobe installation");
  });
  const { streams = [], format } = JSON.parse(probe.stdout) as {
    streams?: Stream[]; format?: { duration?: string; start_time?: string; format_name?: string };
  };
  const video = streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  // Presentation timestamps anchor the final burst even when the frame rate
  // changes abruptly. Bound the packet index independently of image decoding.
  let starts: number[] = [];
  if (video) {
    const packets = await run(options.ffprobePath ?? (process.env.FFPROBE_BIN || "ffprobe"), [
      "-v", "error", ...input, "-select_streams", String(video.index), "-show_entries", "packet=pts,duration",
      "-of", "csv=p=0", path,
    ], { signal, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL" }).catch(() => {
      signal.throwIfAborted();
      throw new Error("MEDIA_PROBE_FAILED: video duration unavailable within packet budget");
    });
    // Matroska can report the entire A/V duration on the video stream.
    const streamDuration = format?.format_name?.split(",").includes("matroska") ? undefined : video.duration_ts;
    const timing = packetTiming(packets.stdout, video.start_pts ?? 0, streamDuration, durations);
    video.start_pts = timing.startPts;
    video.duration_ts = timing.duration;
    starts = timing.starts;
  }
  const metadata = { ...metadataFor(streams, video, Number(format?.duration)),
    containerStartMicros: Math.round(Number(format?.start_time ?? 0) * 1_000_000) };
  return { input, video, starts, metadata, format };
}

/** Headless local evidence only. Half-open ticks relative to the first video PTS. */
export async function discoverSourceIntervals(source: MediaSourceIdentity, options: DiscoveryOptions = {}) {
  if (options.visualCommand ?? process.env.FRAMEKIT_VISUAL_ANALYZER) {
    throw new Error("EXTERNAL_PROVIDER_SELECTED: use the configured visual analyzer");
  }
  const maxFrames = options.maxFrames ?? frameLimit;
  const timeout = options.timeoutMs ?? timeLimit;
  if (!Number.isInteger(maxFrames) || maxFrames < 2 || maxFrames > frameLimit ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > timeLimit) throw new Error("INVALID_BUDGET");
  const started = performance.now();
  const deadline = AbortSignal.timeout(timeout);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  signal.throwIfAborted();
  await verifyLocalMediaSource(source, signal);
  const sourceDigest = source.sourceDigest!.replace(/^sha256:/, "");
  const path = resolve(source.source);
  const { input, video, starts, metadata, format } = await probeVisualStream(path, options, signal);
  const provider = { backend: "ffmpeg", version: "unknown", policy: "local-visual-v1", maxFrames };
  const limitations = [
    "Motion is the largest normalized mean Y/U/V difference at interval entry. Flashes can resemble cuts.",
    "Black and freeze thresholds and scaled luma contrast are review hints. Stillness may be intentional.",
    "Unsampled gaps may contain actions. No subjects or semantic labels are inferred.",
  ];
  const decoded: Sample[] = [];
  if (!video) limitations.push("No video stream available.");
  else {
    const tick = ratio(video.time_base);
    const target = options.targetSeconds;
    if (target !== undefined && (!Number.isFinite(target) || target < 0 || target >= metadata.durationTicks * tick)) {
      throw new Error("INVALID_TARGET: choose a time within the video stream");
    }
    let targetIndex = -1;
    if (target !== undefined) while (targetIndex + 1 < starts.length && starts[targetIndex + 1]! * tick <= target) targetIndex++;
    if (options.targetRange) {
      if (target !== undefined) throw new Error("INVALID_TARGET: choose a range or a single instant");
      const bounds = storyboardTickBounds(options.targetRange, metadata.timebase);
      let distance = Infinity;
      for (const [index, start] of starts.entries()) {
        const end = starts[index + 1] ?? metadata.durationTicks;
        if (start < bounds.start || end > bounds.end) continue;
        const delta = Math.abs((start - bounds.start) - (bounds.end - end));
        if (delta < distance) { targetIndex = index; distance = delta; }
      }
      if (targetIndex < 0) throw new Error("INVALID_TARGET: no complete frame in source interval");
    }
    const targetTick = starts[targetIndex];
    if (target !== undefined && targetTick === undefined) throw new Error("INVALID_TARGET: no displayed frame");
    if (targetTick !== undefined) provider.policy = `local-target-v1-${targetTick}`;
    const ffmpeg = options.ffmpegPath ?? (process.env.FFMPEG_BIN || "ffmpeg");
    const common = ["-nostdin", "-nostats", "-xerror", "-copyts", ...input];
    const map = ["-i", path, "-map", "0:" + video.index];
    // Reserve part of the deadline for bursts if either streaming pass fails.
    const adaptive = targetTick === undefined && maxFrames === frameLimit && starts.length > maxFrames &&
      Number(video.width) * Number(video.height) <= 1920 * 1080;
    const remaining = timeout - (performance.now() - started);
    if (adaptive && remaining > 0) {
      const scanSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(remaining * 0.75))]);
      const decode = ["-threads", "12", "-filter_threads", "3", ...map];
      try {
        const scout = spawn(ffmpeg, [...common, "-loglevel", "error", ...decode,
          "-vf", "scale=" + scoutScale + ":flags=fast_bilinear,format=yuv420p",
          "-frames:v", String(starts.length + 1), "-fps_mode", "passthrough", "-threads", "1", "-f", "rawvideo", "pipe:1"],
        { stdio: ["ignore", "pipe", "ignore"], signal: scanSignal, killSignal: "SIGKILL" });
        const exited = new Promise<void>((resolve, reject) => {
          scout.once("error", reject);
          scout.once("close", code => code === 0 ? resolve() : reject(new Error("scout failed")));
        });
        const [selection] = await Promise.all([
          selectRepresentatives(scout.stdout, starts, metadata.durationTicks, maxFrames), exited,
        ]).catch(error => {
          scout.kill("SIGKILL");
          throw error;
        });
        const select = selectExpression(selection.indices);
        const output = await run(ffmpeg, [...common, "-loglevel", "info", ...decode,
          "-vf", "select='" + select + "'," + imageFilters,
          "-frames:v", String(selection.indices.length), "-fps_mode", "passthrough", "-threads", "3",
          "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
        { encoding: "buffer", signal: scanSignal, killSignal: "SIGKILL", maxBuffer: maxFrames * 128 * 1024 + 65536 });
        const log = output.stderr.toString();
        decoded.push(...samples(output.stdout, log, video, metadata.durationTicks, maxFrames, starts, selection));
        provider.version = /^ffmpeg version ([\w.+-]+)/m.exec(log)?.[1] ?? "unknown";
        provider.policy = "local-visual-v2";
        limitations.push("Low-resolution luma guides sampling and cut hints. Color-only changes can be missed. Coverage counts review samples only. Motion resets after gaps.");
      } catch (error) {
        options.signal?.throwIfAborted();
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new Error("DEPENDENCY_MISSING: install ffmpeg on PATH");
        limitations.push("Adaptive sampling unavailable. Falling back to distributed bursts.");
      }
    }
    const windows = targetTick !== undefined
      ? [{ offset: starts[Math.max(0, targetIndex - 1)]! * tick, size: 2 }]
      : decoded.length ? [] : schedule(starts, tick, maxFrames);
    for (const { offset, size } of windows) {
      options.signal?.throwIfAborted();
      if (deadline.aborted) break;
      const seek = Math.max(0, offset + metadata.startPts * tick - Number(format?.start_time ?? 0));
      // FFmpeg parses -ss at microsecond precision and rejects exponential
      // notation from rounding residue when the two origins coincide.
      const seekSeconds = seek < 0.000001 ? "0" : String(seek);
      try {
        const output = await run(ffmpeg, [
          ...common, "-loglevel", "info",
          "-threads", "1", "-filter_threads", "1", "-ss", seekSeconds, ...map,
          "-vf", "trim=end_frame=" + size + "," + imageFilters,
          "-frames:v", String(size), "-fps_mode", "passthrough", "-threads", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1",
        ], { encoding: "buffer", signal, killSignal: "SIGKILL", maxBuffer: size * 128 * 1024 + 65536 });
        const log = output.stderr.toString();
        provider.version = /^ffmpeg version ([\w.+-]+)/m.exec(log)?.[1] ?? "unknown";
        const measured = samples(output.stdout, log, video, metadata.durationTicks, size, starts);
        decoded.push(...measured.filter(frame => targetTick === undefined || frame.start === targetTick));
      } catch (error) {
        options.signal?.throwIfAborted();
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new Error("DEPENDENCY_MISSING: install ffmpeg on PATH");
        if (deadline.aborted) break;
        limitations.push("FFmpeg could not measure a window. Check source integrity and filter support.");
      }
    }
  }
  if (deadline.aborted) limitations.push("Sampling deadline reached.");
  const verification = AbortSignal.timeout(10_000);
  await verifyLocalMediaSource(source, options.signal ? AbortSignal.any([options.signal, verification]) : verification);
  // Reordered VFR packets can extend past the container duration.
  for (const frame of decoded) metadata.durationTicks = Math.max(metadata.durationTicks, frame.end);
  return { sourceDigest, provider, metadata, limitations, ...summarize(decoded, sourceDigest, metadata.durationTicks) };
}

/** Invalidate session samples when the selected binaries change, without invoking providers. */
export async function discoveryIdentity() {
  async function binary(command: string) {
    const candidates = command.includes("/") || command.includes("\\") ? [command]
      : (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).map(dir => resolve(dir, command));
    for (let path of candidates) {
      if (process.platform === "win32" && !path.toLowerCase().endsWith(".exe")) path += ".exe";
      try {
        await access(path, constants.X_OK);
        const file = await stat(path, { bigint: true });
        if (file.isFile()) return [path, file.dev, file.ino, file.size, file.ctimeNs].join(":");
      } catch { /* Continue searching PATH. */ }
    }
    return null;
  }
  const binaries = await Promise.all([binary(process.env.FFMPEG_BIN || "ffmpeg"), binary(process.env.FFPROBE_BIN || "ffprobe")]);
  return createHash("sha256").update(JSON.stringify([binaries, process.env.FRAMEKIT_VISUAL_ANALYZER])).digest("hex");
}
