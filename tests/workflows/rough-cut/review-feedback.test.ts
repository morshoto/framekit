import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { planReviewFeedback, type ReviewFeedback } from "@framekit/headless-application";
import { timelineIrDigest, type TimelineIr } from "@framekit/runtime";

const time = (frames: number) => ({ value: String(frames), timescale: "30" });
const projectId = "review-fixture", sequenceId = "sequence";
const target = { projectId, sequenceId };
const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args], { maxBuffer: 12 * 1024 * 1024 });

// Same half-open frame ranges as #1072. The optional installed-package run uses its generated markers.
async function fixture(home: string, name: string, frames: number, words: number[][]) {
  const path = join(home, name + ".mp4");
  if (process.env.FRAMEKIT_TEST_PAIRED_FIXTURES) {
    await copyFile(join(process.env.FRAMEKIT_TEST_PAIRED_FIXTURES, name + ".mp4"), path);
  } else {
    const gate = words.map(([a, b]) => `gte(n,${a * 1600})*lt(n,${b * 1600})`).join("+");
    ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30", "-f", "lavfi", "-i",
      `aevalsrc='0.25*sin(2*PI*440*t)*(${gate})':s=48000`, "-t", String(frames / 30),
      "-c:v", "libx264", "-threads", "1", "-c:a", "aac", "-ac", "2", path]);
  }
  return path;
}

function verifyOutput(path: string, frames: number) {
  const count = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames",
    "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", path], { encoding: "utf8" });
  assert.equal(Number(count), frames);
  const audio = ffmpeg(["-i", path, "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
  const pcm = new Float32Array(audio.buffer, audio.byteOffset, audio.length / 4);
  const rms = (index: number) => {
    const samples = pcm.subarray(index * 1600 + 200, (index + 1) * 1600 - 200);
    assert.equal(samples.length, 1200);
    return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
  };
  assert.ok(rms(29) > 0.05 && rms(42) > 0.05);
  for (let frame = 30; frame < 42; frame++) assert.ok(rms(frame) < 0.005, `expected pause at frame ${frame}`);
  return rms;
}

test("review feedback revalidates artifacts through two approved rounds and restores the series after restart", async t => {
  const home = await mkdtemp(join(tmpdir(), "framekit-review-"));
  let client: Client;
  async function connect() {
    const entry = process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: entry ? [entry] : ["--import", "tsx", resolve("apps/mcp-server/src/main.ts")],
      env: { PATH: process.env.PATH ?? "", HOME: home, FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0",
        FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_TELEMETRY_MODE: "off",
        FRAMEKIT_FINAL_CUT_SOCKET: join(home, "missing.sock"), FRAMEKIT_STATE_DIR: join(home, "state") },
      stderr: "pipe",
    });
    client = new Client({ name: "review-feedback", version: "1" });
    await client.connect(transport);
    return client;
  }
  t.after(async () => { await client?.close(); await rm(home, { recursive: true, force: true }); });
  const tools = await (await connect()).listTools();
  assert.ok(tools.tools.some(tool => tool.name === "headless.feedback.preview"));
  async function call(name: string, args: Record<string, unknown>, error?: RegExp) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(Array.isArray(result.content));
    const text = String(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(error), text.slice(0, 400));
    if (error) assert.match(text, error);
    return JSON.parse(text);
  }
  const inspect = async () => (await call("headless.project.open", { projectId })).timeline;
  const execute = (previewToken: string, error?: RegExp) => call("headless.edit.approved-execute", { ...target, previewToken, approved: true }, error);
  const feedback = (intent: Record<string, unknown>, error?: RegExp) => call("headless.feedback.preview", intent, error);
  const source = await fixture(home, "excessive-silence", 120, [[5, 30], [90, 115]]);
  const onset = await fixture(home, "clipped-onset", 645, [[590, 609], [613, 638]]);
  const { timeline } = await call("headless.project.create", { timeline: {
    schemaVersion: 1, project: { id: projectId, name: "Review" },
    sequence: { id: sequenceId, name: "Main", durationTime: time(0), frameDuration: time(1), occurrences: [],
      storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
    resources: [], revision: { id: "initial", sequence: 0, timestamp: "2026-10-05T00:00:00.000Z" },
  } });
  const first = await call("headless.media.register", { projectId, sourcePath: source, expectedRevision: timeline.revision });
  const second = await call("headless.media.register", { projectId, sourcePath: onset, expectedRevision: first.project.timeline.revision });
  const clip = (id: string, mediaId: string, start: number, offset: number, frames: number) => ({
    type: "insert-occurrence", occurrence: { id, name: id, mediaId, role: "video", track: 0,
      startTime: time(start), sourceStartTime: time(offset), durationTime: time(frames) },
  });
  const setup = await call("headless.edit.approved-preview", { ...target, expectedRevision: second.project.timeline.revision, operations: [
    clip("pause", first.resource.id, 0, 0, 120), clip("before", second.resource.id, 120, 0, 610), clip("open", second.resource.id, 730, 616, 29),
  ] });
  const setupEdit = await execute(setup.previewToken);
  const original = setupEdit.after.timeline;
  const render = async (name: string) => {
    const outputPath = join(home, name + ".mp4");
    const expectedRevision = (await inspect()).revision;
    const result = await call("headless.render", { ...target, expectedRevision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } });
    assert.equal(result.status, "passed");
    const verified = await call("headless.render.reverify", { renderId: result.renderId });
    assert.equal(verified.status, "verified");
    return { ...target, expectedRevision, renderId: result.renderId, artifactDigest: verified.observation.fileDigest };
  };
  const initial = await render("original");
  const pause = { ...initial, decision: "adjust", reason: "The pause is still too long", occurrenceId: "pause",
    mediaId: first.resource.id, sourceDigest: first.resource.sourceDigest, startFrame: 30, endFrame: 90,
    change: { type: "shorten-pause", retainFrames: 12 } };
  for (const decision of ["keep", "reject", "adjust"]) {
    const response = await feedback({ ...pause, decision, change: undefined });
    assert.equal(response.status, decision === "adjust" ? "review-required" : "unchanged");
    assert.equal(response.previewToken, undefined);
  }
  await feedback({ ...pause, artifactDigest: "0".repeat(64) }, /FEEDBACK_STALE/);
  await feedback({ ...pause, sourceDigest: "0".repeat(64) }, /FEEDBACK_TARGET/);
  await feedback({ ...pause, occurrenceId: "before" }, /FEEDBACK_TARGET/);
  await feedback({ ...pause, endFrame: 121 }, /FEEDBACK_TARGET/);
  await feedback({ ...pause, priorFeedbackUndoId: setupEdit.undoId }, /UNDO_INVALID/);
  await feedback({ ...pause, reason: "  " }, /INPUT_INVALID/);
  await feedback({ ...pause, approved: true }, /INPUT_INVALID/);
  await feedback({ ...pause, decision: "keep" }, /FEEDBACK_CONFLICT/);
  const pending = await feedback(pause);
  await feedback({ ...pause, occurrenceId: "open", mediaId: second.resource.id, sourceDigest: second.resource.sourceDigest,
    startFrame: 730, endFrame: 733, change: { type: "restore-onset", frames: 4 } }, /FEEDBACK_CONFLICT/);
  const rejected = await feedback({ ...pause, decision: "reject", change: undefined });
  assert.equal(rejected.withdrawn, true);
  await execute(pending.previewToken, /PREVIEW_INVALID/);
  const invalidated = await feedback(pause);
  const file = join(home, "original.mp4");
  const bytes = await readFile(file);
  await writeFile(file, "changed");
  await execute(invalidated.previewToken, /FEEDBACK_STALE/);
  await writeFile(file, bytes);
  await execute(invalidated.previewToken, /PREVIEW_INVALID/);
  const competing = await Promise.all([1, 2].map(() => client.callTool({ name: "headless.feedback.preview", arguments: pause })));
  assert.equal(competing.filter(result => !result.isError).length, 1);
  assert.match(JSON.stringify(competing.find(result => result.isError)?.content), /FEEDBACK_DUPLICATE/);
  const accepted = competing.find(result => !result.isError)!;
  assert.ok(Array.isArray(accepted.content));
  const round1 = JSON.parse(accepted.content[0].text);
  assert.equal(round1.durationDeltaFrames, -48);
  assert.deepEqual(round1.downstream.map((item: any) => item.occurrenceId), ["before", "open"]);
  await feedback(pause, /FEEDBACK_DUPLICATE/);
  await feedback({ ...pause, change: { type: "shorten-pause", retainFrames: 10 } }, /FEEDBACK_CONFLICT/);
  await call("headless.edit.approved-execute", { ...target, previewToken: round1.previewToken, approved: false }, /INPUT_INVALID/);
  assert.deepEqual(await inspect(), original);
  const applied1 = await execute(round1.previewToken);
  await execute(round1.previewToken, /PREVIEW_INVALID/);
  await feedback(pause, /FEEDBACK_STALE/);
  const next = await render("pause");
  const firstRms = verifyOutput(join(home, "pause.mp4"), 711);
  assert.ok(firstRms(682) > 0.05);
  const restore = { ...next, decision: "adjust", reason: "The first word was clipped", occurrenceId: "open",
    mediaId: second.resource.id, sourceDigest: second.resource.sourceDigest, startFrame: 682, endFrame: 685,
    change: { type: "restore-onset", frames: 4 }, priorFeedbackUndoId: applied1.undoId };
  await feedback({ ...restore, priorFeedbackUndoId: "bad" }, /UNDO_INVALID/);
  await feedback({ ...restore, change: { type: "restore-onset", frames: 7 } }, /FEEDBACK_TARGET/);
  const round2 = await feedback(restore);
  assert.equal(round2.durationDeltaFrames, 4);
  assert.deepEqual(round2.diff.changedOccurrenceIds, ["open"]);
  assert.deepEqual(round2.before.occurrences.map((item: any) => item.id), ["open"]);
  assert.deepEqual(round2.after.occurrences.map((item: any) => item.id), ["open"]);
  assert.deepEqual(round2.downstream, []);
  const applied2 = await execute(round2.previewToken);
  const current = await render("restored-onset");
  const rms = verifyOutput(join(home, "restored-onset.mp4"), 715);
  assert.ok(rms(681) < 0.005 && rms(682) < 0.005);
  for (let index = 683; index < 708; index++) assert.ok(rms(index) > 0.05, "missing open marker frame " + index);
  assert.deepEqual(applied2.after.timeline.sequence.occurrences.slice(0, 3), applied1.after.timeline.sequence.occurrences.slice(0, 3));
  assert.ok(applied2.seriesUndoId && applied2.seriesUndoId !== applied2.undoId);
  await client!.close();
  await connect();
  await execute(round2.previewToken, /PREVIEW_INVALID/);
  await call("headless.edit.undo", { ...target, expectedRevision: current.expectedRevision, undoId: applied1.undoId }, /UNDO_STALE/);
  const restored = await call("headless.edit.undo", { ...target, expectedRevision: current.expectedRevision, undoId: applied2.seriesUndoId });
  assert.equal(restored.verification.verified, true);
  assert.equal(timelineIrDigest(await inspect()), timelineIrDigest(original));
  await call("headless.edit.undo", { ...target, expectedRevision: restored.project.timeline.revision, undoId: applied2.seriesUndoId }, /UNDO_STALE/);
  // A valid feedback handle cannot reach across an unrelated edit, even if the next render is current.
  const nextSeries = await execute((await feedback({ ...pause, ...await render("repeated-original") })).previewToken);
  const rename = await call("headless.edit.approved-preview", { ...target, expectedRevision: nextSeries.after.timeline.revision,
    operations: [{ type: "rename-occurrence", occurrenceId: "before", name: "Independent edit" }] });
  const renamed = await execute(rename.previewToken);
  const another = { ...restore, ...await render("renamed"), priorFeedbackUndoId: nextSeries.undoId };
  await feedback(another, /UNDO_STALE/);
  assert.deepEqual(await inspect(), renamed.after.timeline);
  const scoped = await execute((await feedback({ ...another, priorFeedbackUndoId: undefined })).previewToken);
  assert.equal(scoped.seriesUndoId, undefined);
  assert.equal(scoped.after.timeline.sequence.occurrences.find((item: any) => item.id === "before").name, "Independent edit");
  t.diagnostic("pause 60 -> 12 frames, restored onset 616 -> 612, all 25 target marker frames present, original timeline restored");
});

test("feedback requires explicit take, music and title targets and preserves unrelated content", () => {
  const sourceDigest = "3".repeat(64), mediaId = "source";
  const revision = { id: "r1", sequence: 1, timestamp: "2026-10-05T00:00:00.000Z" };
  const first = { id: "first", name: "take 1", mediaId, startTime: time(0), durationTime: time(60), track: 0, role: "video" as const };
  const second = { ...first, id: "second", name: "take 2", startTime: time(60), sourceStartTime: time(75) };
  const timeline: TimelineIr = {
    schemaVersion: 1, project: { id: projectId, name: "Feedback" }, revision,
    sequence: { id: sequenceId, name: "Takes", durationTime: time(120), frameDuration: time(1),
      occurrences: [first, second], storyElements: [], markers: [], captions: [], titles: [] },
    resources: [{ id: mediaId, name: "source", source: "clip.mp4", sourceKind: "local-file", mediaKind: "video", sourceDigest }],
  };
  const targetReview: ReviewFeedback = { ...target, expectedRevision: revision, renderId: "fixture", artifactDigest: "4".repeat(64),
    mediaId, sourceDigest, occurrenceId: first.id, startFrame: 0, endFrame: 60, decision: "adjust", reason: "Keep the second take" };
  const plan = (change: ReviewFeedback["change"], scope: Partial<ReviewFeedback> = {}) =>
    planReviewFeedback(timeline, { ...targetReview, ...scope, change }, "sha256:" + "2".repeat(64));
  const keep = { type: "keep-take" as const, retainedOccurrenceId: second.id };
  const original = structuredClone(timeline);
  assert.deepEqual(plan(keep), [
    { type: "remove-occurrence", occurrenceId: first.id },
    { type: "move-occurrence", occurrenceId: second.id, startTime: time(0) },
  ]);
  assert.deepEqual(timeline, original);
  assert.throws(() => plan({ ...keep, retainedOccurrenceId: first.id }), /FEEDBACK_TARGET/);
  assert.throws(() => plan(keep, { endFrame: 58 }), /FEEDBACK_TARGET/);
  assert.throws(() => plan({ type: "music-gain", gainDb: -20 }), /FEEDBACK_TARGET/);
  const music = { ...first, id: "bed", role: "music" as const, track: 1, attachedTo: first.id, gainDb: -8 };
  timeline.sequence.occurrences.push(music);
  const quieter = { type: "music-gain" as const, gainDb: -16 };
  assert.deepEqual(plan(quieter, { occurrenceId: music.id }), [{ type: "set-gain", occurrenceId: music.id, gainDb: -16 }]);
  assert.throws(() => plan({ ...quieter, gainDb: -4 }, { occurrenceId: music.id }), /FEEDBACK_TARGET/);
  assert.throws(() => plan(quieter, { occurrenceId: music.id, endFrame: 55 }), /FEEDBACK_TARGET/);
  assert.throws(() => plan(keep), /CUT_PREVIEW_UNAVAILABLE/);
  const title = { id: "cue", text: "Together", startTime: time(10), durationTime: time(12), lane: 2, style: { fontSize: 22 } };
  timeline.sequence.titles = [title, { ...title, id: "next", startTime: time(35) }];
  const longer = { type: "caption-duration" as const, titleId: "cue", durationFrames: 25 };
  const cue = { startFrame: 10, endFrame: 22 };
  assert.deepEqual(plan(longer, cue), [
    { type: "remove-title", titleId: "cue" },
    { type: "add-title", title: { ...title, durationTime: time(25) } },
  ]);
  assert.throws(() => plan({ ...longer, durationFrames: 26 }, cue), /overlaps/);
  assert.throws(() => plan({ ...longer, titleId: "next" }, cue), /FEEDBACK_TARGET/);
  assert.throws(() => plan(longer, { ...cue, endFrame: 21 }), /FEEDBACK_TARGET/);
  timeline.sequence.frameGridOrigin = { value: "1", timescale: "60" };
  assert.throws(() => plan(longer, cue), /frame-aligned/);
});
