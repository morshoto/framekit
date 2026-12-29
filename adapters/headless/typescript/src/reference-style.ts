import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { verifyLocalMediaSource, type MediaSourceIdentity } from "@framekit/runtime";
import { probeVisualStream } from "./ffmpeg-source-discovery.js";

const width = 36;
const height = 20;
const bytes = width * height * 3;
const hz = 10;

// Use horizontal RGB edge energy as a composition hint, never a subject detector.
function framingBand(frame: Buffer) {
  const energy = [0, 0, 0];
  for (let i = 3; i < frame.length; i++) {
    const x = Math.floor(i / 3) % width;
    if (x === 0) continue;
    const band = Math.floor(x * 3 / width);
    energy[band] = energy[band]! + Math.abs(frame[i]! - frame[i - 3]!);
  }
  const peak = Math.max(...energy);
  if (peak < 1000 || peak < energy.reduce((a, b) => a + b) / 2) return "unknown";
  return (["left", "center", "right"] as const)[energy.indexOf(peak)]!;
}

/** Decode only the authorized video. Return aggregate measurements, never samples or paths. */
export async function analyzeReferenceStyle(source: MediaSourceIdentity, cancel?: AbortSignal) {
  const deadline = AbortSignal.timeout(30_000);
  const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
  await verifyLocalMediaSource(source, signal);
  const path = resolve(source.source);
  const { input, video, metadata } = await probeVisualStream(path, {}, signal);
  const duration = metadata.durationTicks * Number(metadata.timebase.value) / Number(metadata.timebase.timescale);
  if (!video || duration < 0.2 || duration > 120) throw new Error("REFERENCE_UNSUPPORTED: supply 0.2 to 120 seconds of video");
  const { stdout } = await promisify(execFile)(process.env.FFMPEG_BIN || "ffmpeg", [
    "-v", "error", "-nostdin", ...input, "-i", path, "-map", "0:" + video.index, "-an",
    "-vf", `setpts=PTS-STARTPTS,fps=${hz},scale=${width}:${height},format=rgb24`, "-frames:v", "1201", "-f", "rawvideo", "pipe:1",
  ], { encoding: "buffer", signal, killSignal: "SIGKILL", maxBuffer: 1201 * bytes }).catch(() => {
    signal.throwIfAborted();
    throw new Error("REFERENCE_UNSUPPORTED: local video decode failed");
  });
  await verifyLocalMediaSource(source, signal);
  const count = stdout.length / bytes;
  if (!Number.isInteger(count) || count < 2 || count > 1200 || Math.abs(count / hz - duration) > 0.11) {
    throw new Error("REFERENCE_UNSUPPORTED: incomplete video decode");
  }
  const framing = { left: 0, center: 0, right: 0, unknown: 0 };
  const shotSeconds: number[] = [];
  let last = 0;
  for (let i = 0; i < count; i++) {
    const frame = stdout.subarray(i * bytes, (i + 1) * bytes);
    framing[framingBand(frame)]++;
    if (!i) continue;
    let change = 0;
    for (let j = 0; j < bytes; j++) change += Math.abs(frame[j]! - stdout[(i - 1) * bytes + j]!);
    if (change > bytes * 255 * 0.2) {
      shotSeconds.push((i - last) / hz);
      last = i;
    }
  }
  shotSeconds.push((count - last) / hz);
  const sorted = [...shotSeconds].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const medianSeconds = (sorted[middle]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
  const uncertainty = ["10 Hz RGB change estimates can mistake flashes or motion for cuts and miss fades or short shots.",
    "Framing counts dominant edge thirds per sample, not subjects or camera distance."];
  if (sorted.length === 1) uncertainty.push("No cut detected. The hold length is weak pacing evidence.");
  return { shotSeconds, medianSeconds, cutsPerMinute: (sorted.length - 1) * 60 * hz / count, framing, uncertainty };
}
