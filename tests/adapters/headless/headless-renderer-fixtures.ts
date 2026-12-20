import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { after } from "node:test";
import { type FramekitRenderParameters, type TimelineIr } from "@framekit/runtime";
import { createMediaFixturePool } from "../../support/headless/media-fixtures.js";

export const execFileAsync = promisify(execFile);
export const mediaFixtures = createMediaFixturePool();
export const repositoryRoot = process.cwd();
after(() => mediaFixtures.dispose());

export async function timeline(redPath: string, bluePath: string): Promise<TimelineIr> {
  return {
    ...timelineWithoutMedia(),
    resources: [
      resource("media-red", redPath, await digest(redPath)),
      resource("media-blue", bluePath, await digest(bluePath)),
    ],
  };
}

export function timelineWithoutMedia(): TimelineIr {
  return {
    schemaVersion: 1,
    project: { id: "project-headless-render", name: "Headless render" },
    sequence: {
      id: "sequence-headless-render",
      name: "Master",
      durationTime: { value: "2", timescale: "1" },
      frameDuration: { value: "1", timescale: "30" },
      occurrences: [
        {
          id: "occurrence-red",
          name: "Red",
          startTime: { value: "0", timescale: "1" },
          durationTime: { value: "1", timescale: "1" },
          sourceStartTime: { value: "1", timescale: "4" },
          track: 0,
          role: "video",
          mediaId: "media-red",
          gainDb: 6,
          transform: { scaleX: 1.25, scaleY: 1.25 },
        },
        {
          id: "occurrence-blue",
          name: "Blue",
          startTime: { value: "1", timescale: "1" },
          durationTime: { value: "1", timescale: "1" },
          sourceStartTime: { value: "1", timescale: "2" },
          track: 0,
          role: "video",
          mediaId: "media-blue",
        },
      ],
      storyElements: [],
      markers: [],
      captions: [],
      titles: [
        {
          id: "title-opening",
          text: "OPEN",
          startTime: { value: "0", timescale: "1" },
          durationTime: { value: "1", timescale: "2" },
          lane: 1,
          style: { fontSize: 24, color: "white", alignment: "center" },
          position: { x: 0, y: 0 },
        },
        {
          id: "title-closing",
          text: "CLOSE",
          startTime: { value: "3", timescale: "2" },
          durationTime: { value: "1", timescale: "2" },
          lane: 1,
          position: { x: -0.5, y: 0.5 },
        },
      ],
      transitions: [{
        id: "transition-red-blue",
        kind: "cross-dissolve",
        beforeOccurrenceId: "occurrence-red",
        afterOccurrenceId: "occurrence-blue",
        durationTime: { value: "1", timescale: "4" },
      }],
    },
    resources: [
      resource("media-red", "/tmp/framekit-red.mp4", "0".repeat(64)),
      resource("media-blue", "/tmp/framekit-blue.mp4", "0".repeat(64)),
    ],
    revision: { id: "revision-headless-render", sequence: 1, timestamp: "2026-10-05T00:00:00.000Z" },
  };
}

export function resource(id: string, source: string, sourceDigest: string) {
  return {
    id,
    name: id,
    mediaKind: "video" as const,
    source,
    sourceKind: "local-file" as const,
    sourceDigest,
    metadata: {
      durationTime: { value: "2", timescale: "1" },
      streams: [
        { kind: "video" as const, width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
        { kind: "audio" as const, sampleRate: 48000, channels: 1 },
      ],
    },
  };
}

export function audioResource(id: string, source: string, sourceDigest: string) {
  return {
    id,
    name: "Music bed",
    mediaKind: "audio" as const,
    source,
    sourceKind: "local-file" as const,
    sourceDigest,
    metadata: {
      durationTime: { value: "2", timescale: "1" },
      streams: [{ kind: "audio" as const, sampleRate: 48_000, channels: 1 }],
    },
  };
}

export function frequencyAmplitude(samples: Buffer, frequency: number, sampleRate: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / sampleRate);
  let previous = 0;
  let previous2 = 0;
  const sampleCount = Math.floor(samples.length / 4);
  for (let index = 0; index < sampleCount; index += 1) {
    const current = samples.readFloatLE(index * 4) + coefficient * previous - previous2;
    previous2 = previous;
    previous = current;
  }
  const power = previous2 ** 2 + previous ** 2 - coefficient * previous * previous2;
  return Math.sqrt(Math.max(0, power)) / sampleCount;
}

export function parameters(outputPath: string): FramekitRenderParameters {
  return { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } };
}

export async function digest(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function frameAt(videoPath: string, seconds: number, directory: string, label: string): Promise<Buffer> {
  const framePath = join(directory, `${label}.ppm`);
  await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
    "-v", "error", "-i", videoPath, "-ss", String(seconds), "-frames:v", "1", "-f", "image2", framePath,
  ], { cwd: repositoryRoot, env: process.env });
  return readFile(framePath);
}

export function ppmPixel(contents: Buffer, x: number, y: number): { r: number; g: number; b: number } {
  const headerEnd = contents.indexOf(Buffer.from("\n255\n")) + "\n255\n".length;
  const header = contents.subarray(0, headerEnd).toString("ascii").trim().split(/\s+/);
  assert.equal(header[0], "P6");
  const width = Number(header[1]);
  const height = Number(header[2]);
  assert.ok(x >= 0 && x < width && y >= 0 && y < height);
  const offset = headerEnd + (y * width + x) * 3;
  return { r: contents[offset]!, g: contents[offset + 1]!, b: contents[offset + 2]! };
}

export function frameDigest(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

export function countBrightPixels(contents: Buffer, left: number, right: number, top: number, bottom: number): number {
  const headerEnd = contents.indexOf(Buffer.from("\n255\n")) + "\n255\n".length;
  const header = contents.subarray(0, headerEnd).toString("ascii").trim().split(/\s+/);
  const width = Number(header[1]);
  let count = 0;
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const offset = headerEnd + (y * width + x) * 3;
      if (contents[offset]! > 180 && contents[offset + 1]! > 180 && contents[offset + 2]! > 180) count += 1;
    }
  }
  return count;
}

export async function meanVolume(videoPath: string, directory: string, label: string): Promise<number> {
  const result = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
    "-v", "info", "-ss", "0.1", "-t", "0.5", "-i", videoPath, "-af", "volumedetect", "-f", "null", "-",
  ], { cwd: repositoryRoot, env: process.env, maxBuffer: 8 * 1024 * 1024 });
  const match = result.stderr.match(/mean_volume:\s*(-?[0-9.]+) dB/);
  assert.ok(match, `volumedetect did not produce mean volume for ${label}`);
  return Number(match[1]);
}
