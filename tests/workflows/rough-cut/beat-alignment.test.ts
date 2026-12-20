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

test("a beat-bound headless roll rejects stale music, verifies actual frame 33, and restores", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-beat-roll-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT ? [process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT] : ["--import", "tsx", "apps/mcp-server/src/main.ts"],
    env: { PATH: process.env.PATH!, HOME: directory, FRAMEKIT_STATE_DIR: state, FRAMEKIT_AUTO_CONNECT: "0",
      FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" },
  });
  const client = new Client({ name: "beat-control", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  const projectId = "beat-control", sequenceId = "sequence";
  const target = { projectId, sequenceId };
  let expectedRevision = { id: "r0", timestamp: new Date().toISOString(), sequence: 0 };
  await call("headless.project.create", { timeline: { schemaVersion: 1, project: { id: projectId, name: projectId },
    sequence: { id: sequenceId, name: "test", frameDuration: time(1), durationTime: time(0), occurrences: [], storyElements: [],
      markers: [], captions: [], titles: [], transitions: [] }, resources: [], revision: expectedRevision } });
  const ids: Record<string, string> = {};
  for (const [name, signal] of [["left.mp4", "color=red:s=320x180:r=30:d=4"], ["right.mp4", "color=blue:s=320x180:r=30:d=4"],
    ["bed.wav", "aevalsrc=if(lt(mod(t\\,0.5)\\,0.01)\\,0.8\\,0):s=48000:d=4"]] as const) {
    const sourcePath = join(directory, name);
    await exec(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", signal, sourcePath]);
    const registration = await call("headless.media.register", { projectId, sourcePath, expectedRevision });
    expectedRevision = registration.project.timeline.revision;
    ids[name.split(".")[0]!] = registration.resource.id;
  }
  const insert = (id: string, start: number, duration: number, source: number, track: number) => ({
    type: "insert-occurrence", occurrence: { id, mediaId: ids[id], name: id, startTime: time(start), durationTime: time(duration),
      sourceStartTime: time(source), track, role: track ? "music" : "video" },
  });
  const execute = (previewToken: string) => call("headless.edit.approved-execute", { ...target, previewToken, approved: true });
  const initial = await call("headless.edit.approved-preview", { ...target, expectedRevision, operations:
    [insert("left", 0, 32, 0, 0), insert("right", 32, 58, 10, 0), insert("bed", 3, 85, 15, 1)] });
  const before = (await execute(initial.previewToken)).after.timeline;
  expectedRevision = before.revision;
  const { analysisRef } = await call("audio.analyze", { projectId, mediaId: ids.bed, mode: "rhythm" });
  const plan = () => call("music.beat.preview", { ...target, expectedRevision, leftId: "left", rightId: "right",
    musicOccurrenceId: "bed", artifactDigest: analysisRef.artifactDigest, maxShiftFrames: 5, protectedRanges: [] });
  for (const file of [join(directory, "bed.wav"), join(state, "analysis-artifacts", analysisRef.artifactDigest.slice(7)), join(state, "music-rhythm.json")]) {
    const preview = await plan();
    const original = await readFile(file);
    await writeFile(file, "changed");
    await assert.rejects(execute(preview.previewToken));
    await writeFile(file, original);
    await assert.rejects(execute(preview.previewToken));
  }
  const preview = await plan();
  assert.equal(preview.selected.frameIndex, 33);
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline, before);
  const second = await plan();
  const applied = await execute(preview.previewToken);
  await assert.rejects(execute(second.previewToken));
  const outputPath = join(directory, "render.mp4");
  const result = await call("headless.render", { ...target, expectedRevision: applied.after.timeline.revision,
    parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: time(30, 1) } });
  assert.equal(result.status, "passed", JSON.stringify(result));
  const { stdout } = await exec(ffmpeg, ["-loglevel", "error", "-i", outputPath, "-vf", "scale=1:1", "-pix_fmt", "rgb24",
    "-f", "rawvideo", "pipe:1"], { encoding: "buffer" });
  assert.equal(stdout.length, 90 * 3);
  for (let i = 0; i < 90; i++) assert.ok(stdout[i * 3 + (i < 33 ? 0 : 2)]! > 200, "frame " + i);
  // Video duration can mask a prematurely terminated AAC stream. Decode the
  // presentation clock and independently detect every trimmed soundtrack hit.
  const { stdout: audio } = await exec(ffmpeg, ["-loglevel", "error", "-i", outputPath, "-map", "0:a:0",
    "-af", "aresample=48000:async=1:first_pts=0", "-ac", "1", "-f", "f32le", "pipe:1"], { encoding: "buffer" });
  const pcm = new Float32Array(audio.buffer, audio.byteOffset, audio.byteLength / 4);
  assert.ok(Math.abs(pcm.length - 144000) <= 1024, "Expected three seconds of audio, got samples: " + pcm.length);
  const hits: number[] = [];
  for (let i = 0; i < pcm.length; i++) {
    if (Math.abs(pcm[i]!) > 0.2 && i - (hits.at(-1) ?? -48000) > 4800) hits.push(i);
  }
  assert.equal(hits.length, 6);
  for (let i = 0; i < hits.length; i++) assert.ok(Math.abs(hits[i]! - (4800 + i * 24000)) < 240, "onset " + hits[i]);
  assert.ok(Math.abs(hits[2]! - preview.selected.frameIndex * 1600) < 240);
  await call("headless.edit.undo", { ...target, expectedRevision: applied.after.timeline.revision, undoId: applied.undoId });
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline.sequence, before.sequence);
});
