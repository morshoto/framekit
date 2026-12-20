import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { MediaSourceIdentity, MusicRhythm, RhythmAnalyzer } from "@framekit/runtime";

const execute = promisify(execFile);
const rate = 16_000;
const hop = 80;
const limit = 120;
const tolerance = 0.025;

/** Positive energy changes, adaptive threshold and refractory interval, followed
 * by a conservative phase-consistency test. Beats are never interpolated. */
export function detectPulse(samples: Int16Array): MusicRhythm {
  const started = performance.now();
  const events: { sample: number; strength: number }[] = [];
  let previous = 0, background = 0, peak = 0;
  for (let offset = 0; offset < samples.length; offset += hop) {
    let power = 0;
    for (let i = offset; i < Math.min(offset + hop, samples.length); i++) power += samples[i]! ** 2;
    const rms = Math.sqrt(power / hop);
    const increase = Math.max(0, rms - previous);
    if (increase > Math.max(50, 3 * background, 0.24 * rms)) {
      const last = events.at(-1);
      if (!last || offset - last.sample >= rate * 0.08) events.push({ sample: offset, strength: increase });
      else if (increase > last.strength) Object.assign(last, { sample: offset, strength: increase });
      peak = Math.max(peak, increase);
    }
    previous = rms;
    background = 0.95 * background + 0.05 * increase;
  }
  const onsets = events.filter(e => e.strength >= peak * 0.07).map(e => ({
    time: { value: String(e.sample), timescale: String(rate) }, confidence: e.strength / peak,
  }));
  const active = onsets.filter(e => e.confidence >= 0.28);
  let best: typeof active = [], quality = 0, period = 0;
  // Test candidate periods observed between early strong attacks. Limit
  // seeds and duration so noisy tracks do not cause quadratic growth.
  for (const [i, first] of active.slice(0, 12).entries()) {
    const origin = Number(first.time.value);
    for (const next of active.slice(i + 1, i + 13)) {
      for (const beats of [1, 2, 3, 4]) {
        const step = (Number(next.time.value) - origin) / beats;
        if (step < rate * 0.30 || step > rate * 1.0) continue;
        const matching = active.filter(e => {
          const delta = Number(e.time.value) - origin;
          return Math.abs(delta - Math.round(delta / step) * step) <= rate * tolerance;
        });
        const slots = 1 + Math.round((Number(active.at(-1)!.time.value) - Number(active[0]!.time.value)) / step);
        // Syncopation adds off-beat attacks. Permit a denser backing only
        // with a longer, sharply concentrated periodic sequence.
        const precise = matching.filter(e => {
          const delta = Number(e.time.value) - origin;
          return Math.abs(delta - Math.round(delta / step) * step) <= rate * 0.0125;
        }).length;
        const support = precise >= 12 ? 0.33 : precise >= 8 ? 0.5 : 0.8;
        const score = Math.min(1, matching.length / slots, 0.8 * matching.length / (active.length * support));
        if (matching.length >= 6 && score > quality) {
          quality = score; best = matching; period = step;
        }
      }
    }
  }
  const reliable = quality >= 0.8;
  return {
    sourceTimebase: { value: "1", timescale: String(rate) },
    coverage: { start: 0, end: samples.length / rate, startTime: { value: "0", timescale: String(rate) },
      durationTime: { value: String(samples.length), timescale: String(rate) } },
    onsets, beats: reliable ? best.map(event => ({ ...event, confidence: quality })) : [],
    confidence: quality, ...(reliable ? { tempoBpm: 60 * rate / period } : {}),
    sampling: "Mono 16 kHz, 5 ms RMS windows, 80 ms refractory, ±25 ms phase tolerance",
    limitations: [...(reliable ? [] : ["NO_STABLE_PULSE"]), "Regular transients only; meter, downbeats and musical intent unknown"],
    resources: { decodedSamples: samples.length, elapsedMs: performance.now() - started },
  };
}

export class FfmpegRhythmAnalyzer implements RhythmAnalyzer {
  constructor(private readonly executable = process.env.FFMPEG_BIN || "ffmpeg") {}

  async descriptor(signal?: AbortSignal) {
    const { stdout } = await execute(this.executable, ["-version"], { signal, timeout: 3000, maxBuffer: 65536 });
    return { id: "framekit.rhythm", provider: "ffmpeg", model: "energy-pulse", version: "2",
      configurationDigest: "sha256:" + createHash("sha256").update(JSON.stringify({ stdout, rate, hop, limit, tolerance })).digest("hex") };
  }

  async analyze(source: MediaSourceIdentity, signal?: AbortSignal) {
    const started = performance.now();
    const { stdout } = await execute(this.executable, [
      "-nostdin", "-v", "error", "-xerror", "-threads", "1", "-protocol_whitelist", "file",
      "-format_whitelist", "wav,mp3", "-i", source.source, "-map", "0:a:0", "-vn", "-t", String(limit),
      "-ac", "1", "-ar", String(rate), "-f", "s16le", "pipe:1",
    ], { encoding: "buffer", signal, timeout: 20000, maxBuffer: limit * rate * 2, killSignal: "SIGKILL" });
    signal?.throwIfAborted();
    if (!source.duration || !stdout.length || stdout.length % 2) throw new Error("RHYTHM_DECODE_FAILED");
    const samples = Math.min(stdout.length / 2, Math.floor(source.duration * rate));
    const rhythm = detectPulse(new Int16Array(stdout.buffer, stdout.byteOffset, samples));
    rhythm.resources.elapsedMs = performance.now() - started;
    if (source.duration - rhythm.coverage.end > 1 / rate) rhythm.limitations.push("PARTIAL_DECODE");
    return rhythm;
  }
}
