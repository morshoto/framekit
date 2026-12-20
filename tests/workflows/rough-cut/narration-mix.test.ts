import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const exec = promisify(execFile);
const time = (value: number, timescale = 30) => ({ value: String(value), timescale: String(timescale) });

test("a reviewed narration mix renders measured attack, hold, release and a timed chime", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-audio-mix-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT ? [process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT] : ["--import", "tsx", "apps/mcp-server/src/main.ts"],
    env: { PATH: process.env.PATH!, HOME: directory, FRAMEKIT_STATE_DIR: state, FRAMEKIT_AUTO_CONNECT: "0",
      FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" },
  });
  const client = new Client({ name: "audio-mix", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  const projectId = "audio-mix", sequenceId = "sequence";
  const target = { projectId, sequenceId };
  let expectedRevision = { id: "r0", timestamp: new Date().toISOString(), sequence: 0 };
  await call("headless.project.create", { timeline: { schemaVersion: 1, project: { id: projectId, name: projectId },
    sequence: { id: sequenceId, name: "test", frameDuration: time(1), durationTime: time(0), occurrences: [], storyElements: [],
      markers: [], captions: [], titles: [], transitions: [] }, resources: [], revision: expectedRevision } });
  const ids: Record<string, string> = {};
  const register = async (name: string, sourcePath: string, expectedDigest?: string) => {
    const result = await call("headless.media.register", { projectId, sourcePath, expectedRevision, expectedDigest });
    expectedRevision = result.project.timeline.revision;
    ids[name] = result.resource.id;
    return result.resource.sourceDigest;
  };
  const unavailable = await call("audio.generate", { kind: "narration", text: "Test", wordsPerMinute: 160 });
  assert.equal(unavailable.status, "UNAVAILABLE");
  await assert.rejects(call("audio.generate", { kind: "narration" }), /INPUT_INVALID/);
  await assert.rejects(call("audio.generate", { kind: "chime", text: "Unexpected" }), /INPUT_INVALID/);
  const video = join(directory, "video.mp4");
  await exec(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "color=navy:s=320x180:r=30:d=6",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=6", "-c:a", "aac", video]);
  await register("video", video);
  for (const [name, frequency] of [["voice", 880], ["music", 220]] as const) {
    const path = join(directory, name + ".wav");
    await exec(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=f=" + frequency + ":r=48000:d=6", path]);
    await register(name, path);
  }
  const chime = await call("audio.generate", { kind: "chime" });
  assert.equal(chime.registered, false);
  await assert.rejects(register("chime", chime.sourcePath, "0".repeat(64)), /MEDIA_CHANGED/);
  assert.equal(await register("chime", chime.sourcePath, chime.outputDigest), chime.outputDigest);
  const targetTime = (start: number, duration: number, track: number, id: string, role: string) => ({
    type: "insert-occurrence", occurrence: { id, name: id, mediaId: ids[id], role, track, startTime: time(start),
      sourceStartTime: time(0), durationTime: time(duration),
      ...(role === "music" ? { ducking: { narrationId: "voice", attackMs: 400, holdMs: 200, releaseMs: 500, reductionDb: 12 } } : {}) },
  });
  const operations = [targetTime(0, 180, 0, "video", "video"), targetTime(60, 60, 1, "voice", "audio"),
    targetTime(0, 180, 2, "music", "music"), targetTime(150, 15, 3, "chime", "audio")];
  const preview = () => call("headless.edit.approved-preview", { ...target, expectedRevision, operations });
  const execute = (previewToken: string) => call("headless.edit.approved-execute", { ...target, previewToken, approved: true });
  await assert.rejects(call("headless.edit.execute", { ...target, expectedRevision, operations }), /APPROVAL_REQUIRED/);
  const stale = await preview();
  const original = await readFile(chime.sourcePath);
  await writeFile(chime.sourcePath, "changed");
  await assert.rejects(execute(stale.previewToken));
  await writeFile(chime.sourcePath, original);
  const plan = await preview();
  const applied = await execute(plan.previewToken);
  await assert.rejects(call("headless.edit.execute", { ...target, expectedRevision: applied.after.timeline.revision,
    operations: [{ type: "set-gain", occurrenceId: "voice", gainDb: -10 }] }), /APPROVAL_REQUIRED/);
  const outputPath = join(directory, "mix.mp4");
  const result = await call("headless.render", { ...target, expectedRevision: applied.after.timeline.revision,
    parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: time(30, 1) } });
  assert.equal(result.status, "passed", JSON.stringify(result).slice(0, 1000));
  const { stdout } = await exec(ffmpeg, ["-loglevel", "error", "-i", outputPath, "-map", "0:a:0", "-ac", "1", "-ar", "48000",
    "-f", "f32le", "pipe:1"], { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 });
  const pcm = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.length / 4);
  assert.ok(pcm.every(x => Math.abs(x) < 1));
  function tone(center: number, hz: number) {
    let a = 0, b = 0;
    const start = Math.round(center * 48000) - 1200;
    for (let i = start; i < start + 2400; i++) {
      a += pcm[i]! * Math.cos(i * 2 * Math.PI * hz / 48000);
      b += pcm[i]! * Math.sin(i * 2 * Math.PI * hz / 48000);
    }
    return Math.hypot(a, b) / 1200;
  }
  const base = tone(1, 220);
  assert.ok(base > 0.04);
  for (const [at, db] of [[1.8, -6], [2.5, -12], [4.1, -12], [4.45, -6], [4.8, 0]]) {
    const measured = 20 * Math.log10(tone(at!, 220) / base);
    assert.ok(Math.abs(measured - db!) < 1, JSON.stringify({ at, db, measured }));
    assert.ok(Math.abs(20 * Math.log10(tone(at!, 440) / tone(1, 440))) < 1);
  }
  assert.ok(tone(3, 880) > 0.04 && tone(1, 880) < 0.005 && tone(4.8, 880) < 0.005);
  assert.ok(tone(5.04, 1320) > 0.03 && tone(4.96, 1320) < 0.005 && tone(5.6, 1320) < 0.005);
  await call("headless.edit.undo", { ...target, expectedRevision: applied.after.timeline.revision, undoId: applied.undoId });
  expectedRevision = (await call("headless.project.inspect", { projectId })).timeline.revision;
  // Overdrive a low-frequency sine beyond full scale to exercise the limiter.
  Object.assign(operations[2]!.occurrence, { gainDb: 26 });
  const loud = await execute((await preview()).previewToken);
  const loudPath = join(directory, "overload.mp4");
  await call("headless.render", { ...target, expectedRevision: loud.after.timeline.revision,
    parameters: { outputPath: loudPath, format: "mp4", width: 320, height: 180, frameRate: time(30, 1) } });
  const { stdout: bytes } = await exec(ffmpeg, ["-loglevel", "error", "-i", loudPath, "-map", "0:a:0", "-ac", "1",
    "-ar", "48000", "-f", "f32le", "pipe:1"], { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 });
  const peak = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4).reduce((max, x) => Math.max(max, Math.abs(x)), 0);
  assert.ok(peak > 0.8 && peak < 1, String(peak));
  await call("headless.edit.undo", { ...target, expectedRevision: loud.after.timeline.revision, undoId: loud.undoId });
  assert.equal((await call("headless.project.inspect", { projectId })).timeline.sequence.occurrences.length, 0);
});
