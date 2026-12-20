import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { activityDigest, verifyLocalMediaSource, type ActivityAnalyzer, type MediaSourceIdentity, type TimeRange } from "@framekit/runtime";

const execute = promisify(execFile);
const policy = { width: 160, height: 90, mean: .25, delta: 2, fraction: .01, db: -50, minimum: .4, seconds: 60 };
const pixels = policy.width * policy.height;
const unavailable = (reason: string): never => { throw new Error("ACTIVITY_UNAVAILABLE: " + reason); };

interface Stream {
  index: number; codec_type: string; start_time: string; duration: string; avg_frame_rate: string;
  channels: number; sample_rate: string; width: number; height: number;
}
interface Packet { stream_index: number; pts_time: string; duration_time: string }

/** Independent of semantic indexing. Quiet, repeated pictures can be intentional holds. */
export class FfmpegActivityAnalyzer implements ActivityAnalyzer {
  constructor(private readonly ffmpeg = process.env.FFMPEG_BIN || "ffmpeg",
    private readonly ffprobe = process.env.FFPROBE_BIN || "ffprobe") {}

  async analyze(identity: MediaSourceIdentity, abort?: AbortSignal) {
    const source = structuredClone(identity);
    const signal = AbortSignal.any([AbortSignal.timeout(30000), ...(abort ? [abort] : [])]);
    signal.throwIfAborted();
    if (source.mediaKind !== "video" || !source.duration || !(source.duration > 0 && source.duration <= policy.seconds))
      return unavailable("expected a registered video of at most 60 seconds");
    await verifyLocalMediaSource(source, signal);
    const options = { signal, killSignal: "SIGKILL" as const, maxBuffer: 4 * 1024 * 1024 };
    const input = ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2"];
    const probe = await execute(this.ffprobe, [...input, "-show_packets", "-show_entries",
      "stream=index,codec_type,start_time,duration,avg_frame_rate,width,height,channels,sample_rate:packet=stream_index,pts_time,duration_time",
      "-of", "json", source.source], options);
    const { streams, packets } = JSON.parse(probe.stdout) as { streams: Stream[]; packets: Packet[] };
    const video = streams.filter(s => s.codec_type === "video"), audio = streams.filter(s => s.codec_type === "audio");
    const v = video[0], a = audio[0];
    if (!v || !a || video.length !== 1 || audio.length !== 1 || ![1, 2].includes(a.channels)
      || !(v.width * v.height > 0 && v.width * v.height <= 4096 * 2160)
      || Number(v.start_time) !== 0 || Number(a.start_time) !== 0) return unavailable("require one aligned video and one mono or stereo stream");
    const [num, den] = v.avg_frame_rate.split("/").map(Number) as [number, number];
    const fps = num / den, hz = Number(a.sample_rate);
    if (![num, den, hz].every(n => Number.isSafeInteger(n) && n > 0) || hz > 48000 || hz < 8000 || fps < 1 || fps > 60)
      return unavailable("unsupported media clock");
    const frames = Math.round(source.duration * fps);
    const videoPackets = packets.filter(p => p.stream_index === v.index).sort((x, y) => Number(x.pts_time) - Number(y.pts_time));
    const sound = packets.filter(p => p.stream_index === a.index);
    if (!frames || frames !== videoPackets.length || !(Math.abs(frames / fps - source.duration) < .00001)
      || videoPackets.some((p, i) => !(Math.abs(Number(p.pts_time) - i / fps) <= .000002))
      || !(Math.abs(Number(v.duration) - frames / fps) < .00001 && Number(a.duration) >= frames / fps - 1 / hz)
      || !sound.length || !(Number(sound[0]!.pts_time) <= 0)
      || sound.slice(1).some((p, i) => !(Math.abs(Number(p.pts_time) - Number(sound[i]!.pts_time) - Number(sound[i]!.duration_time)) <= .000002)))
      return unavailable("incomplete, discontinuous or variable-rate source clocks");
    const decode = async (args: string[], maxBuffer: number) => (await execute(this.ffmpeg, ["-nostdin", "-xerror",
      "-threads", "2", ...input, "-i", source.source, "-t", String(policy.seconds), ...args, "pipe:1"],
    { ...options, encoding: "buffer", maxBuffer })).stdout;
    const image = await decode(["-map", "0:v:0", "-vf", "scale=160:90:flags=area,format=gray", "-fps_mode", "passthrough",
      "-f", "rawvideo"], frames * pixels);
    const pcm = await decode(["-map", "0:a:0", "-f", "f32le"], policy.seconds * hz * a.channels * 4);
    const sample = (frame: number) => Math.round(frame * hz / fps);
    if (image.length !== frames * pixels || pcm.length < sample(frames) * a.channels * 4) return unavailable("incomplete decode");
    const repeated = new Uint8Array(frames);
    for (let i = 1; i < frames; i++) {
      let sum = 0, changed = 0;
      for (let j = i * pixels; j < (i + 1) * pixels; j++) {
        const diff = Math.abs(image[j]! - image[j - pixels]!);
        sum += diff;
        if (diff > policy.delta) changed++;
      }
      if (sum <= policy.mean * pixels && changed <= policy.fraction * pixels) repeated[i] = 1;
    }
    const time = (i: number) => ({ value: String(i * den), timescale: String(num) });
    const range = (i: number, j: number) => ({ start: i / fps, end: j / fps, startTime: time(i), durationTime: time(j - i) });
    const frozenQuiet: TimeRange[] = [];
    const quietRanges: TimeRange[] = [];
    let start = -1, quietStart = -1;
    for (let i = 0; i <= frames; i++) {
      let quiet = i < frames;
      if (quiet) {
        const from = sample(i), to = sample(i + 1);
        for (let c = 0; c < a.channels; c++) {
          let power = 0;
          for (let k = from; k < to; k++) power += pcm.readFloatLE(4 * (k * a.channels + c)) ** 2;
          if (!(power <= (to - from) * 10 ** (policy.db / 10))) quiet = false;
        }
      }
      if (quiet && quietStart < 0) quietStart = i;
      if (!quiet && quietStart >= 0) {
        if (i - quietStart >= fps * policy.minimum) quietRanges.push(range(quietStart, i));
        quietStart = -1;
      }
      // AABBCC is motion, even though every frame has one equal neighbor.
      if (start >= 0 && (!quiet || !repeated[i])) {
        if (i - start >= Math.max(2, fps * policy.minimum)) frozenQuiet.push(range(start, i));
        start = -1;
      }
      if (quiet && start < 0) start = i;
    }
    const versions = await Promise.all([this.ffmpeg, this.ffprobe].map(async command => (await execute(command, ["-version"], options)).stdout));
    await verifyLocalMediaSource(source, signal);
    signal.throwIfAborted();
    const provider = { id: "framekit.activity", provider: "ffmpeg", version: "2", model: "frozen-quiet",
      configurationDigest: "sha256:" + createHash("sha256").update(JSON.stringify({ policy, versions })).digest("hex") };
    const evidence = { source, provider, frameDuration: time(1), coverage: range(0, frames), frozenQuiet, quiet: quietRanges,
      limitations: ["Repeated pictures and low audio can be intentional. Review each interval. No removal authorized.",
        "Every frame at 160x90, at least 0.4 seconds and all channels at or below -50 dBFS RMS."] };
    return { ...evidence, digest: activityDigest(evidence) };
  }
}
