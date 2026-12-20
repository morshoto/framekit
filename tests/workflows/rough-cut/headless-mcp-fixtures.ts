import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { chmod, copyFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type TimelineIr } from "@framekit/runtime";

export const execFileAsync = promisify(execFile);

export function emptyTimeline(): TimelineIr {
  return {
    schemaVersion: 1,
    project: { id: "mcp-headless-project", name: "MCP Headless Project" },
    sequence: { id: "mcp-headless-sequence", name: "Master", durationTime: { value: "0", timescale: "1" }, frameDuration: { value: "1", timescale: "30" }, occurrences: [], storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
    resources: [],
    revision: { id: "mcp-revision-0", sequence: 0, timestamp: "2026-10-05T00:00:00.000Z" },
  };
}

export function occurrence(id: string, mediaId: string) {
  return { id, name: id, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, track: 0, role: "video" as const, mediaId };
}

export function payload(result: unknown): any {
  const value = result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
  assert.equal(value.isError, undefined);
  assert.equal(value.content?.[0]?.type, "text");
  return JSON.parse(value.content?.[0]?.text ?? "null");
}

export function toolErrorText(result: unknown): string {
  const value = result as { content?: Array<{ type?: string; text?: string }> };
  return value.content?.[0]?.type === "text" ? value.content[0].text ?? "" : "";
}

export async function connectProductionClient(here: string, environment: Record<string, string>): Promise<{ client: Client; transport: StdioClientTransport }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT
      ? [process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT]
      : ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
    env: environment,
    stderr: "pipe",
  });
  const client = new Client({ name: "headless-project-production-stdio-test", version: "0.1.0" });
  await client.connect(transport);
  return { client, transport };
}

export async function makeHeadlessSpeechAnalyzer(directory: string): Promise<string> {
  const analyzerPath = join(directory, "speech-analyzer.mjs");
  await writeFile(analyzerPath, [
    "#!/usr/bin/env node",
    'let input = "";',
    'for await (const chunk of process.stdin) input += chunk;',
    "const request = JSON.parse(input);",
    "const range = request.range ?? { start: 0, end: request.media.duration };",
    "process.stdout.write(JSON.stringify({",
    "  schemaVersion: 1,",
    "  mediaId: request.media.mediaId,",
    "  sourceIdentity: request.media,",
    "  requestedRange: range,",
    "  observedRange: range,",
    "  revision: request.revision,",
    '  provider: { id: "command.speech", provider: "command", version: "test-vad@1" },',
    '  words: [{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }],',
    '  vadSegments: [{ start: 0, end: 2, kind: "speech", confidence: 0.99 }],',
    '  sourceTimebase: { value: "1", timescale: "1000" },',
    "}));",
  ].join("\n"));
  await chmod(analyzerPath, 0o755);
  return analyzerPath;
}

export async function makeFixedAnalyzer(directory: string, name: string, output: string): Promise<string> {
  const analyzerPath = join(directory, `${name}-analyzer.mjs`);
  await writeFile(analyzerPath, [
    "#!/usr/bin/env node",
    `process.stdout.write(${JSON.stringify(output)});`,
  ].join("\n"));
  await chmod(analyzerPath, 0o755);
  return analyzerPath;
}

let mediaCacheDirectory: string | undefined;
const segmentedSourceCache = new Map<string, Promise<string>>();

function getMediaCacheDirectory(): string {
  if (!mediaCacheDirectory) {
    mediaCacheDirectory = mkdtempSync(join(tmpdir(), "framekit-media-cache-"));
    process.once("exit", () => rmSync(mediaCacheDirectory!, { recursive: true, force: true }));
  }
  return mediaCacheDirectory;
}

export async function generateSegmentedSource(
  path: string,
  segments: Array<{ color: string; duration: number }>,
  frequency: number,
  quietWindow?: [number, number],
): Promise<void> {
  const key = createHash("sha256")
    .update(JSON.stringify({ segments, frequency, quietWindow: quietWindow ?? null }))
    .digest("hex");
  let cached = segmentedSourceCache.get(key);
  if (!cached) {
    cached = (async () => {
      const target = join(getMediaCacheDirectory(), `${key}.mp4`);
      const args = ["-hide_banner", "-loglevel", "error", "-y"];
      for (const segment of segments) {
        args.push("-f", "lavfi", "-i", `color=c=${segment.color}:s=320x180:r=30:d=${segment.duration}`);
      }
      const audioIndex = segments.length;
      const duration = segments.reduce((total, segment) => total + segment.duration, 0);
      args.push("-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`);
      args.push(
        "-filter_complex", `${segments.map((_, index) => `[${index}:v]`).join("")}concat=n=${segments.length}:v=1:a=0[outv]`,
        "-map", "[outv]", "-map", `${audioIndex}:a`, "-t", String(duration),
        ...(quietWindow ? ["-af", `volume=0:enable='between(t,${quietWindow[0]},${quietWindow[1]})'`] : []),
        "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", target,
      );
      await execFileAsync("ffmpeg", args);
      return target;
    })();
    segmentedSourceCache.set(key, cached);
  }
  await copyFile(await cached, path);
}

export async function generateVideoAtFrameRate(path: string, frameRate: number, duration: number): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=red:s=320x180:r=${frameRate}:d=${duration}`,
    "-an", "-t", String(duration), "-c:v", "libx264", "-preset", "ultrafast",
    "-threads", "1", "-pix_fmt", "yuv420p", path,
  ]);
}

export async function readVideoFrame(path: string, seconds: number): Promise<Buffer> {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-ss", String(seconds), "-i", path,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { encoding: "buffer", maxBuffer: 320 * 180 * 3 + 1024 });
  return stdout as unknown as Buffer;
}

export async function readAudioWindow(path: string, seconds: number): Promise<Float32Array> {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-ss", String(seconds), "-t", "0.5", "-i", path,
    "-vn", "-f", "f32le", "-ac", "1", "-ar", "48000", "pipe:1",
  ], { encoding: "buffer", maxBuffer: 48_000 * 4 + 1024 });
  const buffer = stdout as unknown as Buffer;
  return new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));
}

export function assertPixelDominates(frame: Buffer, color: "red" | "blue" | "green" | "yellow"): void {
  assert.equal(frame.length, 320 * 180 * 3);
  const offset = (10 * 320 + 10) * 3;
  const [red, green, blue] = [frame[offset]!, frame[offset + 1]!, frame[offset + 2]!];
  if (color === "red") assert.ok(red > blue + 100 && red > green + 100, `expected red source content, got RGB ${red},${green},${blue}`);
  if (color === "blue") assert.ok(blue > red + 100 && blue > green + 100, `expected blue source content, got RGB ${red},${green},${blue}`);
  if (color === "green") assert.ok(green > red + 50 && green > blue + 20, `expected green source content, got RGB ${red},${green},${blue}`);
  if (color === "yellow") assert.ok(red > blue + 100 && green > blue + 100, `expected yellow source content, got RGB ${red},${green},${blue}`);
}

export function countBrightPixels(frame: Buffer): number {
  let count = 0;
  for (let offset = 0; offset < frame.length; offset += 3) {
    if (frame[offset]! > 160 && frame[offset + 1]! > 160 && frame[offset + 2]! > 160) count += 1;
  }
  return count;
}

export function assertAudioMix(samples: Float32Array, sourceFrequency: number): void {
  assert.ok(samples.length >= 20_000);
  const sourceAmplitude = toneAmplitude(samples, sourceFrequency);
  const musicAmplitude = toneAmplitude(samples, 1760);
  assert.ok(sourceAmplitude > 0.01, `source audio at ${sourceFrequency} Hz is present (${sourceAmplitude})`);
  assert.ok(musicAmplitude > 0.002, `independent music at 1760 Hz is present (${musicAmplitude})`);
  const ratio = musicAmplitude / sourceAmplitude;
  assert.ok(ratio > 0.17 && ratio < 0.34, `music gain is approximately -12 dB (amplitude ratio ${ratio})`);
}

export function toneAmplitude(samples: Float32Array, frequency: number, sampleRate = 48_000): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / sampleRate);
  let previous = 0;
  let previousPrevious = 0;
  for (const sample of samples) {
    const current = sample + coefficient * previous - previousPrevious;
    previousPrevious = previous;
    previous = current;
  }
  const power = previous * previous + previousPrevious * previousPrevious - coefficient * previous * previousPrevious;
  return (2 * Math.sqrt(Math.max(0, power))) / samples.length;
}

export function rationalSeconds(time: { value: string; timescale: string }): number {
  return Number(time.value) / Number(time.timescale);
}
