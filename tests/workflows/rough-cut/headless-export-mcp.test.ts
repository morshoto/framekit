import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chmod, mkdir, open, readFile, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FcpxmlDocumentAdapter } from "@framekit/final-cut";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, generateSegmentedSource, readVideoFrame } from "./headless-mcp-fixtures.js";

test("production rough-cut renders without FCPXML and rejects changed export intent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-only-mcp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    ({ client, transport } = await connectProductionClient(here, environment));
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id;
    const sequenceId = created.timeline.sequence.id;
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const source = registered.resource;
    const request = {
      projectId, sequenceId,
      plan: { planner: { id: "framekit.rough-cut", version: 1 }, revision: registered.project.timeline.revision, query: { query: "clip" }, shots: [{ order: 1, sourceIdentity: { mediaId: source.id, source: source.source, sourceDigest: source.sourceDigest, mediaKind: "video", duration: 2 }, range: { start: 0.25, end: 1.25 }, confidence: 1, matchedProperties: ["selected"], rationale: "selected" }], warnings: [] },
      render: { outputPath: join(directory, "render.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
    };
    const target = { path: join(directory, "edit.fcpxml"), target: { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence" } };
    const noExport = payload(await client.callTool({ name: "headless.rough-cut.preview", arguments: request }));
    const withExport = payload(await client.callTool({ name: "headless.rough-cut.preview", arguments: { ...request, fcpxml: target } }));
    assert.deepEqual(noExport.fcpxml, { status: "not-requested" });
    for (const [args, digest] of [[request, withExport.planDigest], [{ ...request, fcpxml: target }, noExport.planDigest]] as const) {
      const rejected = await client.callTool({ name: "headless.rough-cut.execute", arguments: { ...args, approved: true, planDigest: digest } });
      assert.equal(rejected.isError, true);
      assert.match(toolErrorText(rejected), /PLAN_MISMATCH/);
    }
    const result = await client.callTool({ name: "headless.rough-cut.execute", arguments: { ...request, approved: true, planDigest: noExport.planDigest } });
    assert.notEqual(result.isError, true, toolErrorText(result));
    const executed = payload(result);
    assert.equal(executed.committed, true);
    assert.equal(executed.render.status, "passed");
    assert.deepEqual(executed.fcpxmlArtifact, { status: "not-requested" });
    assert.equal(existsSync(target.path), false);
    const inspected = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(inspected.timeline.revision, executed.after.timeline.revision);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }

});

test("artifact-first production MCP edits, restores, exports and renders fractional-frame media", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-artifact-first-e2e-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const nativeCalls = join(directory, "native-calls.log");
    const sentinelBin = join(directory, "sentinel-bin");
    await mkdir(sentinelBin);
    for (const command of ["osascript", "swift", "open", "pluginkit"]) {
      const script = join(sentinelBin, command);
      await writeFile(script, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(nativeCalls)}, ${JSON.stringify(`${command}\n`)}); process.exit(77);\n`);
      await chmod(script, 0o755);
    }
    environment.PATH = `${sentinelBin}:${process.env.PATH ?? ""}`;
    const paths = [join(directory, "a", "same.mp4"), join(directory, "b", "same.mp4")];
    await mkdir(dirname(paths[0]!), { recursive: true });
    await mkdir(dirname(paths[1]!), { recursive: true });
    await generateSegmentedSource(paths[0]!, [
      { color: "red", duration: 1 },
      { color: "lime", duration: 1 },
      { color: "yellow", duration: 2 },
    ], 440);
    await generateSegmentedSource(paths[1]!, [{ color: "blue", duration: 4 }], 660);
    const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
    const sourceDigests = await Promise.all(paths.map(sha));
    const reservationPath = join(directory, "state", "canonical-recovery", "pending.json");
    const reservation = JSON.stringify({ version: 2, kind: "native-operation", owner: "00000000-0000-4000-8000-000000000001", operation: "native.searchmedia" }) + "\n";
    await mkdir(dirname(reservationPath), { recursive: true });
    await writeFile(reservationPath, reservation);
    ({ client, transport } = await connectProductionClient(here, environment));
    const callTool = async (request: { name: string; arguments?: Record<string, unknown> }) => {
      try {
        return await client!.callTool(request);
      } catch (cause) {
        throw new Error(`artifact MCP ${request.name} failed`, { cause });
      }
    };
    const route = payload(await callTool({ name: "editing.route", arguments: { operation: "timeline.edit", path: "headless", editType: "split-occurrence" } }));
    assert.equal(route.status, "headless-selected");
    const timeline = emptyTimeline();
    timeline.sequence.frameDuration = { value: "1001", timescale: "24000" };
    const created = payload(await callTool({ name: "headless.project.create", arguments: { timeline } }));
    const projectId = created.timeline.project.id;
    const sequenceId = created.timeline.sequence.id;
    const a = payload(await callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: paths[0], expectedRevision: created.timeline.revision } }));
    const b = payload(await callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: paths[1], expectedRevision: a.project.timeline.revision } }));
    const search = payload(await callTool({ name: "headless.media.search", arguments: { projectId, query: "same.mp4" } }));
    assert.deepEqual(search.media.map((item: any) => item.id).sort(), [a.resource.id, b.resource.id].sort());
    const frame = (count: number) => ({ value: String(count * 1001), timescale: "24000" });
    const shot = (id: string, mediaId: string, sourceFrame: number) => ({ ...occurrence(id, mediaId), durationTime: frame(24), sourceStartTime: frame(sourceFrame) });
    const placements = [shot("a", a.resource.id, 12), shot("b", b.resource.id, 0), shot("repeat-a", a.resource.id, 36)];
    const placed = payload(await callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: b.project.timeline.revision,
      operations: placements.map((item) => ({ type: "insert-occurrence", placement: "append", occurrence: item })),
    } }));
    // Publish the first immutable version before restarting the production server.
    const v1Path = join(directory, "version-1.fcpxml");
    const v1Target = { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project-v1", sequenceUid: "sequence-v1", materialization: "versioned" };
    const v1 = payload(await callTool({ name: "headless.fcpxml.export", arguments: {
      projectId, sequenceId, expectedRevision: placed.after.timeline.revision, outputPath: v1Path, target: v1Target,
    } }));
    assert.equal(v1.artifact.verified, true);
    const v1Digest = await sha(v1Path);
    await client!.close();
    await transport!.close();
    ({ client, transport } = await connectProductionClient(here, environment));
    const afterRestart = payload(await callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(afterRestart.timeline, placed.after.timeline);
    const splitOperation = [{ type: "split-occurrence", occurrenceId: "a", splitOffsetTime: frame(12), newOccurrenceId: "a-right" }];
    const preview = payload(await callTool({ name: "headless.edit.preview", arguments: {
      projectId, sequenceId, expectedRevision: placed.after.timeline.revision, operations: splitOperation,
    } }));
    assert.equal(preview.after.timeline.sequence.occurrences.length, 4);
    assert.deepEqual(payload(await callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, afterRestart.timeline);
    const split = payload(await callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: placed.after.timeline.revision,
      operations: [{ type: "split-occurrence", occurrenceId: "a", splitOffsetTime: frame(12), newOccurrenceId: "a-right" }],
    } }));
    const reorderOps = [
      { type: "move-occurrence", occurrenceId: "repeat-a", startTime: frame(24) },
      { type: "move-occurrence", occurrenceId: "b", startTime: frame(48) },
    ];
    const stale = await callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: placed.after.timeline.revision, operations: reorderOps } });
    assert.match(toolErrorText(stale), /STALE/);
    const moved = payload(await callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: split.after.timeline.revision, operations: reorderOps } }));
    const undone = payload(await callTool({ name: "headless.edit.undo", arguments: { projectId, sequenceId, undoId: moved.undoId, expectedRevision: moved.after.timeline.revision } }));
    assert.equal(undone.verification.verified, true);
    assert.deepEqual(undone.project.timeline.sequence, split.after.timeline.sequence);
    const redone = payload(await callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: undone.project.timeline.revision, operations: reorderOps } }));
    const revision = redone.after.timeline.revision;
    const outputPath = join(directory, "final.mp4");
    const xmlPath = join(directory, "final.fcpxml");
    const target = { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence", materialization: "versioned" };
    const exported = payload(await callTool({ name: "headless.fcpxml.export", arguments: { projectId, sequenceId, expectedRevision: revision, outputPath: xmlPath, target } }));
    assert.equal(exported.artifact.verified, true);
    assert.notEqual(exported.provenance.revision.id, v1.provenance.revision.id);
    assert.equal(await sha(v1Path), v1Digest);
    const overwrite = await callTool({ name: "headless.fcpxml.export", arguments: { projectId, sequenceId, expectedRevision: revision, outputPath: v1Path, target: v1Target } });
    assert.equal(overwrite.isError, true);
    assert.equal(await sha(v1Path), v1Digest);
    const render = payload(await callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: revision, parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "24000", timescale: "1001" } } } }));
    assert.equal(render.status, "passed");
    const parsed = await new FcpxmlDocumentAdapter(xmlPath).readProject();
    const sourceFor = (id: string | undefined) => parsed.media.find((item) => item.mediaId === id)?.source;
    assert.deepEqual(parsed.timeline.clips.map((clip) => sourceFor(clip.mediaId)), [paths[0], paths[0], paths[0], paths[1]]);
    assert.ok(Math.abs((parsed.timeline.clips[0]!.sourceStart ?? NaN) - 0.5005) < 0.001);
    assert.ok(Math.abs((parsed.timeline.clips[1]!.sourceStart ?? NaN) - 1.001) < 0.001);
    assert.ok(Math.abs((parsed.timeline.clips[2]!.sourceStart ?? NaN) - 1.5015) < 0.001);
    assert.ok(Math.abs(parsed.timeline.clips[3]!.start - 2.002) < 0.001);
    const pixel = (buffer: Buffer) => [buffer[0]!, buffer[1]!, buffer[2]!];
    // These samples are independently stated from the requested source ranges:
    // a's first half is red, its split right half is green, and repeat-a crosses
    // from green into yellow before the blue source begins at timeline 2.002s.
    for (const [time, expected] of [[0.25, "red"], [0.75, "green"], [1.25, "green"], [1.75, "yellow"], [2.5, "blue"]] as const) {
      const observed = pixel(await readVideoFrame(outputPath, time));
      const [r, g, b] = observed;
      const matches = expected === "red" ? r! > g! + 100 && r! > b! + 100
        : expected === "green" ? g! > r! + 100 && g! > b! + 100
        : expected === "yellow" ? r! > b! + 100 && g! > b! + 100
        : b! > r! + 100 && b! > g! + 100;
      assert.ok(matches, `expected ${expected} at ${time}s, observed ${observed}`);
    }
    const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "format=duration:stream=codec_type,r_frame_rate,nb_read_frames,duration", "-of", "json", outputPath])).stdout);
    assert.ok(Math.abs(Number(probe.format.duration) - 3.003) < 0.1);
    const video = probe.streams.find((stream: any) => stream.codec_type === "video");
    assert.equal(video.r_frame_rate, "24000/1001");
    assert.equal(Number(video.nb_read_frames), 72);
    assert.ok(Math.abs(Number(video.duration) - 3.003) < 0.002);
    const trimRemove = [
      { type: "trim-occurrence", occurrenceId: "repeat-a", sourceStartTime: frame(24), durationTime: frame(12) },
      { type: "remove-occurrence", occurrenceId: "b" },
    ];
    const beforeTrim = payload(await callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    const trimPreview = payload(await callTool({ name: "headless.edit.preview", arguments: { projectId, sequenceId, expectedRevision: revision, operations: trimRemove } }));
    const revisedClip = trimPreview.after.timeline.sequence.occurrences.find((item: any) => item.id === "repeat-a");
    assert.deepEqual(revisedClip.sourceStartTime, { value: "1001", timescale: "1000" });
    assert.deepEqual(revisedClip.durationTime, { value: "1001", timescale: "2000" });
    assert.equal(trimPreview.after.timeline.sequence.occurrences.some((item: any) => item.id === "b"), false);
    assert.deepEqual(payload(await callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, beforeTrim.timeline);
    const wrongTarget = await callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId: "wrong-sequence", expectedRevision: revision, operations: trimRemove } });
    assert.equal(wrongTarget.isError, true);
    const trimmed = payload(await callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: revision, operations: trimRemove } }));
    const v3Path = join(directory, "version-3.fcpxml");
    const v3Target = { ...v1Target, projectUid: "project-v3", sequenceUid: "sequence-v3" };
    const v3 = payload(await callTool({ name: "headless.fcpxml.export", arguments: { projectId, sequenceId, expectedRevision: trimmed.after.timeline.revision, outputPath: v3Path, target: v3Target } }));
    assert.equal(v3.artifact.verified, true);
    const v3Document = await new FcpxmlDocumentAdapter(v3Path).readProject();
    assert.deepEqual(v3Document.timeline.clips.map((clip) => [clip.sourceStart, clip.duration]), [[0.5005, 0.5005], [1.001, 0.5005], [1.001, 0.5005]]);
    const restored = payload(await callTool({ name: "headless.edit.undo", arguments: { projectId, sequenceId, expectedRevision: trimmed.after.timeline.revision, undoId: trimmed.undoId } }));
    assert.equal(restored.verification.verified, true);
    assert.deepEqual(restored.project.timeline.sequence, beforeTrim.timeline.sequence);
    assert.equal(await sha(v1Path), v1Digest);
    const hiddenPath = `${paths[1]!}.missing`;
    await rename(paths[1]!, hiddenPath);
    try {
      const missing = await callTool({ name: "headless.project.inspect", arguments: { projectId } });
      assert.match(toolErrorText(missing), /MEDIA_MISSING/);
    } finally {
      await rename(hiddenPath, paths[1]!);
    }
    assert.deepEqual(await Promise.all(paths.map(sha)), sourceDigests);
    assert.equal(await readFile(reservationPath, "utf8"), reservation);
    assert.equal(existsSync(nativeCalls), false, "headless workflow must not invoke a native command");
    t.diagnostic(`artifact_evidence=${JSON.stringify({
      schemaVersion: 1,
      sources: sourceDigests.map((sha256, index) => ({ fixtureId: index === 0 ? "a" : "b", sha256 })),
      fcpxml: { sha256: await sha(xmlPath), sourceOrder: ["a", "a", "a", "b"] },
      video: { sha256: await sha(outputPath), frames: Number(video.nb_read_frames), frameRate: video.r_frame_rate, duration: Number(video.duration) },
      native: "not-run",
    })}`);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("production MCP exports an edited headless project as FCPXML without a rough-cut plan", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-fcpxml-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const sourcePath = join(directory, "source.mp4");
    const outputPath = join(directory, "edit.fcpxml");
    await generateSegmentedSource(sourcePath, [{ color: "red", duration: 2 }], 440);
    ({ client, transport } = await connectProductionClient(here, environment));
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id;
    const sequenceId = created.timeline.sequence.id;
    const corrupt = join(directory, "corrupt.mp4");
    await writeFile(corrupt, "truncated media");
    const corruptResult = await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: corrupt, expectedRevision: created.timeline.revision } });
    const corruptError = JSON.parse(toolErrorText(corruptResult));
    assert.equal(corruptError.code, "MEDIA_PROBE_FAILED");
    assert.doesNotMatch(corruptError.message, /Command failed|ffprobe -v/);
    const missingEnvironment = { ...environment, FRAMEKIT_STATE_DIR: join(directory, "missing-probe-state"), FFPROBE_BIN: join(directory, "missing-ffprobe") };
    const missingClient = await connectProductionClient(here, missingEnvironment);
    try {
      const missingProject = payload(await missingClient.client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
      const missingResult = await missingClient.client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: corrupt, expectedRevision: missingProject.timeline.revision } });
      const missingError = JSON.parse(toolErrorText(missingResult));
      assert.equal(missingError.code, "DEPENDENCY_MISSING");
      assert.match(missingError.message, /ffprobe.*install/i);
      assert.doesNotMatch(missingError.message, /ENOENT|spawn/);
    } finally {
      await missingClient.client.close();
      await missingClient.transport.close();
    }
    const media = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath, expectedRevision: created.timeline.revision } }));
    const edit = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: media.project.timeline.revision,
      operations: [{ type: "insert-occurrence", placement: "append", occurrence: { ...occurrence("clip-1", media.resource.id), sourceStartTime: { value: "1", timescale: "2" } } }],
    } }));
    const target = { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence", materialization: "versioned" };
    const args = { projectId, sequenceId, outputPath, target };
    const stale = await client.callTool({ name: "headless.fcpxml.export", arguments: { ...args, expectedRevision: media.project.timeline.revision } });
    assert.match(toolErrorText(stale), /STALE/);
    assert.equal(existsSync(outputPath), false);
    const exported = payload(await client.callTool({ name: "headless.fcpxml.export", arguments: { ...args, expectedRevision: edit.after.timeline.revision } }));
    assert.equal(exported.artifact.verified, true);
    assert.deepEqual(exported.provenance.revision, edit.after.timeline.revision);
    const parsed = await new FcpxmlDocumentAdapter(outputPath).readProject();
    assert.equal(parsed.timeline.clips.length, 1);
    assert.equal(parsed.timeline.clips[0]?.sourceStart, 0.5);
    assert.equal(parsed.timeline.clips[0]?.duration, 1);
    assert.equal(parsed.media.find((item) => item.mediaId === parsed.timeline.clips[0]?.mediaId)?.source, sourcePath);
    const pending = join(environment.FRAMEKIT_STATE_DIR!, "canonical-recovery", "pending.json");
    await mkdir(dirname(pending), { recursive: true });
    await writeFile(pending, "synthetic reservation");
    const protectedResult = await client.callTool({ name: "headless.fcpxml.export", arguments: { ...args, outputPath: pending, expectedRevision: edit.after.timeline.revision } });
    assert.match(toolErrorText(protectedResult), /OUTPUT.*COLLISION/);
    assert.equal(await readFile(pending, "utf8"), "synthetic reservation");
    const originalXml = await readFile(outputPath, "utf8");
    const duplicate = await client.callTool({ name: "headless.fcpxml.export", arguments: { ...args, expectedRevision: edit.after.timeline.revision } });
    assert.match(toolErrorText(duplicate), /FCPXML_OUTPUT_EXISTS: /);
    assert.doesNotMatch(toolErrorText(duplicate), /EEXIST|\.tmp|link '/);
    assert.equal(await readFile(outputPath, "utf8"), originalXml);
    const fifo = join(directory, "existing.fifo");
    await execFileAsync("mkfifo", [fifo]);
    const fifoRequest = client.callTool({ name: "headless.fcpxml.export", arguments: { ...args, outputPath: fifo, expectedRevision: edit.after.timeline.revision } });
    let cancelFifoTimer = () => {};
    const fifoResult = await Promise.race([
      fifoRequest,
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        cancelFifoTimer = () => clearTimeout(timer);
      }),
    ]);
    cancelFifoTimer();
    if (!fifoResult) {
      // Unblock a regressed implementation before failing the test.
      const writer = await open(fifo, "w");
      await writer.close();
      await fifoRequest;
    }
    assert.ok(fifoResult, "existing FIFO must be rejected without reading it");
    assert.match(toolErrorText(fifoResult), /EXIST|OVERWRITE/);
    assert.equal((await stat(fifo)).isFIFO(), true);
    const concurrentArgs = { ...args, outputPath: join(directory, "concurrent.fcpxml"), expectedRevision: edit.after.timeline.revision };
    const concurrent = await Promise.all([
      client.callTool({ name: "headless.fcpxml.export", arguments: concurrentArgs }),
      client.callTool({ name: "headless.fcpxml.export", arguments: concurrentArgs }),
    ]);
    assert.equal(concurrent.filter((result) => !result.isError).length, 1);
    assert.equal(concurrent.filter((result) => result.isError).length, 1);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
