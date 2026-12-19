import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";
import {
  isVisualOverlay, overlayRectangle, type FramekitRenderPlan, type FramekitRenderVerificationCheck,
  type RationalTime, type TimelineIrOccurrence,
} from "@framekit/runtime";

const run = promisify(execFile);
const seconds = (time: RationalTime) => Number(time.value) / Number(time.timescale);

/** Decode sources separately and compare composited pixels without using the renderer's filter graph. */
export async function verifyOverlayFrames(
  plan: FramekitRenderPlan, output: string, ffmpeg: string, env: NodeJS.ProcessEnv,
  digestFile: (path: string, deadline: number) => Promise<string>,
): Promise<FramekitRenderVerificationCheck[]> {
  const { sequence, resources } = plan.timeline;
  const layers = sequence.occurrences.filter(isVisualOverlay).sort((a, b) => a.track - b.track);
  if (!layers.length) return [];
  const { width, height } = plan.parameters;
  const fps = seconds(plan.parameters.frameRate);
  const deadline = Date.now() + 30000;
  const checks: FramekitRenderVerificationCheck[] = [];
  const frame = (time: RationalTime) => Math.round(seconds(time) * fps);
  const media = (item: TimelineIrOccurrence) => resources.find(r => r.id === item.mediaId)!;
  if (layers.length > 32 || width * height > 4096 * 2160) throw new Error("overlay verification bounds exceeded");
  const ids = new Set(layers.flatMap(layer => [layer.id, layer.attachedTo]));
  const inputs = new Set(sequence.occurrences.filter(clip => ids.has(clip.id)).map(media));
  async function checkInputs() {
    for (const input of inputs) {
      if (!input?.source || input.sourceKind !== "local-file" || !(await lstat(input.source)).isFile()
          || await digestFile(input.source, deadline) !== input.sourceDigest) {
        throw new Error("overlay source changed");
      }
    }
  }
  await checkInputs();
  async function decode(path: string, time: number, w: number, h: number) {
    const timeout = deadline - Date.now();
    if (timeout <= 0 || w * h > 4096 * 2160) throw new Error("overlay decode budget exceeded");
    const { stdout } = await run(ffmpeg, ["-nostdin", "-v", "error", ...(time > 0 ? ["-ss", time.toFixed(9)] : []),
      "-i", path, "-frames:v", "1", "-vf", `scale=${w}:${h},format=rgba`, "-f", "rawvideo", "pipe:1"],
    { env, timeout, encoding: "buffer", maxBuffer: w * h * 4 + 65536 });
    if (stdout.length !== w * h * 4) throw new Error("missing source or output frame");
    return stdout;
  }
  for (const item of layers) {
    const anchor = sequence.occurrences.find(clip => clip.id === item.attachedTo)!;
    const rect = overlayRectangle(item, media(item), plan.parameters);
    const first = frame(item.startTime);
    const last = first + frame(item.durationTime) - 1;
    const observations = [];
    for (const index of new Set([first, last])) {
      const at = index / fps;
      const active = layers.filter(layer => frame(layer.startTime) <= index && index < frame(layer.startTime) + frame(layer.durationTime));
      const sourceTime = (clip: TimelineIrOccurrence) => media(clip).mediaKind === "image" ? 0 :
        Math.max(0, at - seconds(clip.startTime) + (clip.sourceStartTime ? seconds(clip.sourceStartTime) : 0));
      const actual = await decode(output, at, width, height);
      const covers = active.map(layer => ({ layer, box: overlayRectangle(layer, media(layer), plan.parameters) }));
      const samples = [];
      const stride = Math.max(1, Math.ceil(Math.sqrt(rect.width * rect.height / 4096)));
      for (let y = Math.max(0, rect.y); y < Math.min(height, rect.y + rect.height); y += stride) {
        for (let x = Math.max(0, rect.x); x < Math.min(width, rect.x + rect.width); x += stride) {
          samples.push({ x, y, rgb: [0, 0, 0], visibility: 0 });
        }
      }
      const background = await decode(media(anchor).source!, sourceTime(anchor), width, height);
      for (const sample of samples) {
        const offset = (sample.y * width + sample.x) * 4;
        for (let c = 0; c < 3; c++) sample.rgb[c] = background[offset + c]!;
      }
      for (const { layer, box } of covers) {
        const pixels = await decode(media(layer).source!, sourceTime(layer), box.width, box.height);
        for (const sample of samples) {
          const x = sample.x - box.x, y = sample.y - box.y;
          if (x < 0 || x >= box.width || y < 0 || y >= box.height) continue;
          const offset = (y * box.width + x) * 4;
          const alpha = pixels[offset + 3]! / 255;
          sample.visibility = layer === item ? alpha : sample.visibility * (1 - alpha);
          for (let c = 0; c < 3; c++) sample.rgb[c] = sample.rgb[c]! * (1 - alpha) + pixels[offset + c]! * alpha;
        }
      }
      let error = 0, count = 0;
      for (const { x, y, rgb, visibility } of samples) {
        if (visibility < 0.1 || (anchor.transform && visibility < 0.99)) continue;
        const offset = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) error += Math.abs(actual[offset + c]! - rgb[c]!);
        count++;
      }
      if (!count) throw new Error("no independently visible overlay samples");
      observations.push({ index, samples: count, meanAbsoluteError: error / (count * 3) });
    }
    checks.push({ name: "overlay-appearance", detail: "Visible RGB samples at the first and last approved overlay frames",
      expected: { occurrenceId: item.id, maximumMeanAbsoluteError: 30 }, observed: observations,
      passed: observations.every(sample => sample.meanAbsoluteError <= 30) });
  }
  await checkInputs();
  return checks;
}
