import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chmod, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient } from "./headless-mcp-fixtures.js";

test("production MCP rejects a black replacement of a non-black source", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-black-replacement-mcp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const ffmpeg = process.env.FFMPEG_BIN || (await execFileAsync("which", ["ffmpeg"])).stdout.trim();
  const wrapper = join(directory, "black-ffmpeg.mjs");
  await writeFile(wrapper, `#!${process.execPath}\n` + [
    'import { spawnSync } from "node:child_process";',
    'import { existsSync, renameSync } from "node:fs";',
    'const args = process.argv.slice(2);',
    'const run = (a) => spawnSync(process.env.FRAMEKIT_TEST_REAL_FFMPEG, a, { stdio: "inherit" }).status ?? 1;',
    'let status = run(args);',
    'if (status === 0 && args.includes("-filter_complex")) {',
    '  const path = args.at(-1); const black = path + ".black.mp4";',
    '  const filter = existsSync(process.env.FRAMEKIT_TEST_BLACK_TAIL) ? "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=gte(t\\\\,1)" : "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill";',
    '  status = run(["-v", "error", "-y", "-i", path, "-vf", filter, "-c:v", "libx264", "-c:a", "copy", black]);',
    '  if (status === 0) renameSync(black, path);',
    '}',
    'process.exit(status);',
  ].join("\n"));
  await chmod(wrapper, 0o755);
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"), FFMPEG_BIN: wrapper, FRAMEKIT_TEST_REAL_FFMPEG: ffmpeg,
    FRAMEKIT_TEST_BLACK_TAIL: join(directory, "black-tail-mode") };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { env: { ...process.env, FFMPEG_BIN: ffmpeg } });
    connection = await connectProductionClient(here, environment);
    const { client } = connection;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const source = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: source.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { ...occurrence("clip", source.resource.id), durationTime: { value: "2", timescale: "1" } } }] } }));
    const outputPath = join(directory, "black.mp4");
    const result = await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: edited.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(result.isError, true);
    const record = JSON.parse(toolErrorText(result));
    assert.equal(record.status, "failed");
    assert.equal(record.outcome.verification.checks.find((check: any) => check.name === "unexpected-black")?.passed, false);
    const probe = JSON.parse((await execFileAsync(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate,duration", "-of", "json", outputPath])).stdout);
    assert.equal(Number(probe.streams[0].nb_read_frames), 60);
    assert.equal(probe.streams[0].avg_frame_rate, "30/1");
    const reverified = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: record.renderId } }));
    assert.notEqual(reverified.status, "verified");
    await writeFile(join(directory, "black-tail-mode"), "tail");
    const tailOutputPath = join(directory, "black-tail.mp4");
    const tailResult = await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: edited.after.timeline.revision,
      parameters: { outputPath: tailOutputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(tailResult.isError, true, "a black tail replacing the source must fail too");
    const tailRecord = JSON.parse(toolErrorText(tailResult));
    assert.equal(tailRecord.status, "failed");
    assert.equal(tailRecord.outcome.verification.checks.find((check: any) => check.name === "unexpected-black")?.passed, false);
    const tailProbe = JSON.parse((await execFileAsync(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate,duration", "-of", "json", tailOutputPath])).stdout);
    assert.equal(Number(tailProbe.streams[0].nb_read_frames), 60);
    assert.equal(tailProbe.streams[0].avg_frame_rate, "30/1");
    const tailReverified = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: tailRecord.renderId } }));
    assert.notEqual(tailReverified.status, "verified");
    const split = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: edited.after.timeline.revision,
      operations: [{ type: "split-occurrence", occurrenceId: "clip", newOccurrenceId: "second", splitOffsetTime: { value: "1", timescale: "1" } }] } }));
    const splitOutputPath = join(directory, "split-black-tail.mp4");
    const splitResult = await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: split.after.timeline.revision,
      parameters: { outputPath: splitOutputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(splitResult.isError, true, "a black tail in the second source occurrence must fail");
    const splitRecord = JSON.parse(toolErrorText(splitResult));
    assert.equal(splitRecord.status, "failed");
    assert.equal(splitRecord.outcome.verification.checks.find((check: any) => check.name === "unexpected-black")?.passed, false);
    const splitReverified = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: splitRecord.renderId } }));
    assert.notEqual(splitReverified.status, "verified");
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production MCP rejects sparse video from a same-session render", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-sparse-render-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const ffmpeg = (await execFileAsync("which", ["ffmpeg"])).stdout.trim();
  const wrapper = join(directory, "sparse-ffmpeg.mjs");
  await writeFile(wrapper, `#!${process.execPath}\n` + [
    'import { spawnSync } from "node:child_process";',
    'import { renameSync } from "node:fs";',
    'const args = process.argv.slice(2);',
    'const run = (a) => spawnSync(process.env.FRAMEKIT_TEST_REAL_FFMPEG, a, { stdio: "inherit" }).status ?? 1;',
    'let status = run(args);',
    'if (status === 0 && args.includes("-filter_complex")) {',
    '  const path = args.at(-1); const sparse = path + ".sparse.mp4";',
    '  status = run(["-v", "error", "-y", "-i", path, "-vf", "fps=1", "-c:v", "libx264", "-c:a", "copy", sparse]);',
    '  if (status === 0) renameSync(sparse, path);',
    '}',
    'process.exit(status);',
  ].join("\n"));
  await chmod(wrapper, 0o755);
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"), FFMPEG_BIN: wrapper, FRAMEKIT_TEST_REAL_FFMPEG: ffmpeg };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { env: { ...process.env, FFMPEG_BIN: ffmpeg } });
    connection = await connectProductionClient(here, environment);
    const { client } = connection;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const source = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: source.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { ...occurrence("clip", source.resource.id), durationTime: { value: "2", timescale: "1" } } }] } }));
    const outputPath = join(directory, "sparse.mp4");
    const result = await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: edited.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(result.isError, true, "sparse output must not be reported as a successful tool call");
    const record = JSON.parse(toolErrorText(result));
    assert.equal(record.status, "failed");
    const count = record.outcome.verification.checks.find((check: any) => check.name === "frame-count");
    assert.equal(count.passed, false);
    assert.equal(count.expected, 60);
    const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate,duration", "-of", "json", outputPath])).stdout);
    assert.equal(Number(probe.streams[0].nb_read_frames), 2);
    assert.equal(probe.streams[0].avg_frame_rate, "1/1");
    assert.equal(count.observed, 2);
    t.diagnostic(`sparse_control=${JSON.stringify({ sourceSha256: createHash("sha256").update(await readFile(join(directory, "fixture-red-440hz.mp4"))).digest("hex"), outputSha256: createHash("sha256").update(await readFile(outputPath)).digest("hex"), requestedFrameRate: "30/1", expectedFrames: 60, actualFrames: Number(probe.streams[0].nb_read_frames), actualFrameRate: probe.streams[0].avg_frame_rate, actualDuration: Number(probe.streams[0].duration), renderStatus: record.status })}`);
    const stored = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: record.renderId } }));
    assert.equal(stored.status, "failed");
    const reverified = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: record.renderId } }));
    assert.notEqual(reverified.status, "verified");
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production MCP rejects a missing frame from a same-session render", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-missing-frame-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const ffmpeg = (await execFileAsync("which", ["ffmpeg"])).stdout.trim();
  const wrapper = join(directory, "missing-frame-ffmpeg.mjs");
  await writeFile(wrapper, `#!${process.execPath}\n` + [
    'import { spawnSync } from "node:child_process";',
    'import { renameSync } from "node:fs";',
    'const args = process.argv.slice(2);',
    'const run = (a) => spawnSync(process.env.FRAMEKIT_TEST_REAL_FFMPEG, a, { stdio: "inherit" }).status ?? 1;',
    'let status = run(args);',
    'if (status === 0 && args.includes("-filter_complex")) {',
    '  const path = args.at(-1); const sparse = path + ".sparse.mp4";',
    '  status = run(["-v", "error", "-y", "-i", path, "-vf", "select=not(eq(n\\\\,30))", "-fps_mode", "vfr", "-c:v", "libx264", "-c:a", "copy", sparse]);',
    '  if (status === 0) renameSync(sparse, path);',
    '}',
    'process.exit(status);',
  ].join("\n"));
  await chmod(wrapper, 0o755);
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"), FFMPEG_BIN: wrapper, FRAMEKIT_TEST_REAL_FFMPEG: ffmpeg };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { env: { ...process.env, FFMPEG_BIN: ffmpeg } });
    connection = await connectProductionClient(here, environment);
    const { client } = connection;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const source = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: source.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { ...occurrence("clip", source.resource.id), durationTime: { value: "2", timescale: "1" } } }] } }));
    const outputPath = join(directory, "missing-frame.mp4");
    const result = await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: edited.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate,duration", "-of", "json", outputPath])).stdout);
    assert.equal(Number(probe.streams[0].nb_read_frames), 59);
    t.diagnostic(`independent_missing_frame_probe=${JSON.stringify(probe.streams[0])}`);
    assert.equal(result.isError, true, "one missing frame must not be reported as a successful tool call");
    const record = JSON.parse(toolErrorText(result));
    assert.equal(record.status, "failed");
    const count = record.outcome.verification.checks.find((check: any) => check.name === "frame-count");
    assert.equal(count.passed, false);
    assert.equal(count.expected, 60);
    assert.notEqual(probe.streams[0].avg_frame_rate, "30/1");
    assert.equal(count.observed, 59);
    t.diagnostic(`missing_frame_control=${JSON.stringify({ sourceSha256: createHash("sha256").update(await readFile(join(directory, "fixture-red-440hz.mp4"))).digest("hex"), outputSha256: createHash("sha256").update(await readFile(outputPath)).digest("hex"), requestedFrameRate: "30/1", expectedFrames: 60, actualFrames: Number(probe.streams[0].nb_read_frames), actualFrameRate: probe.streams[0].avg_frame_rate, actualDuration: Number(probe.streams[0].duration), renderStatus: record.status })}`);
    const stored = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: record.renderId } }));
    assert.equal(stored.status, "failed");
    const reverified = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: record.renderId } }));
    assert.notEqual(reverified.status, "verified");
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production MCP rejects a render with an excessive audio tail", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-audio-tail-mcp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const ffmpeg = (await execFileAsync("which", ["ffmpeg"])).stdout.trim();
  const wrapper = join(directory, "tail-ffmpeg.mjs");
  await writeFile(wrapper, `#!${process.execPath}\n` + [
    'import { spawnSync } from "node:child_process";',
    'import { renameSync } from "node:fs";',
    'const args = process.argv.slice(2);',
    'const run = (a) => spawnSync(process.env.FRAMEKIT_TEST_REAL_FFMPEG, a, { stdio: "inherit" }).status ?? 1;',
    'let status = run(args);',
    'if (status === 0 && args.includes("-filter_complex")) {',
    '  const path = args.at(-1); const padded = path + ".padded.mp4";',
    '  status = run(["-v", "error", "-y", "-i", path, "-c:v", "copy", "-af", "apad=pad_dur=0.04", "-c:a", "aac", padded]);',
    '  if (status === 0) renameSync(padded, path);',
    '}',
    'process.exit(status);',
  ].join("\n"));
  await chmod(wrapper, 0o755);
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"), FFMPEG_BIN: wrapper, FRAMEKIT_TEST_REAL_FFMPEG: ffmpeg };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { env: { ...process.env, FFMPEG_BIN: ffmpeg } });
    connection = await connectProductionClient(here, environment);
    const { client } = connection;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const sourcePath = join(directory, "fixture-red-440hz.mp4");
    const source = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath, expectedRevision: created.timeline.revision } }));
    const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: source.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { ...occurrence("clip", source.resource.id), durationTime: { value: "2", timescale: "1" } } }] } }));
    const outputPath = join(directory, "audio-tail.mp4");
    const result = await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: edited.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "60", timescale: "1" } } } });
    assert.equal(result.isError, true, "a container tail over one output frame must not be reported as success");
    const record = JSON.parse(toolErrorText(result)); assert.equal(record.status, "failed");
    assert.equal(record.outcome.verification.checks.find((check: any) => check.name === "frame-count").passed, true);
    assert.equal(record.outcome.verification.checks.find((check: any) => check.name === "duration").passed, false);
    const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate:format=duration", "-of", "json", outputPath])).stdout);
    assert.equal(Number(probe.streams[0].nb_read_frames), 120); assert.equal(probe.streams[0].avg_frame_rate, "60/1");
    assert.ok(Number(probe.format.duration) - 2 > 1 / 60 && Number(probe.format.duration) - 2 < 0.05);
    assert.equal((payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: record.renderId } }))).status, "failed");
    assert.notEqual((payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: record.renderId } }))).status, "verified");
    t.diagnostic(`audio_tail_control=${JSON.stringify({ sourceSha256: createHash("sha256").update(await readFile(sourcePath)).digest("hex"), outputSha256: createHash("sha256").update(await readFile(outputPath)).digest("hex"), expectedDuration: 2, observedDuration: Number(probe.format.duration), expectedFrames: 120, observedFrames: Number(probe.streams[0].nb_read_frames), outputFrameRate: "60/1", status: record.status })}`);
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});
