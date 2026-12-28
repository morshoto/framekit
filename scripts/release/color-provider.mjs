#!/usr/bin/env node
// Local command analyzer for the 30 fps release control. Classify decoded
// pixels, never the file name or a predeclared scene boundary.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { media } = JSON.parse(readFileSync(0, 'utf8'));
const pixels = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', media.source,
  '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-']);
const scenes = [];
for (let i = 0; i < pixels.length; i += 3) {
  if (pixels[i] < 230 || pixels[i + 1] > 20 || pixels[i + 2] > 20) continue;
  const start = i / 90;
  if (scenes.at(-1)?.end !== start) {
    scenes.push({ id: 'red-' + i / 3, label: 'red', start, confidence: 1 });
  }
  scenes.at(-1).end = (i + 3) / 90;
}
process.stdout.write(JSON.stringify({
  observedRange: { start: 0, end: pixels.length / 90 }, scenes, subjects: [], keyframes: [],
}));
