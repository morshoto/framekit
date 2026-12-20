import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, readdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentVideoRuntime } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HeadlessProjectService } from "@framekit/headless-application";
import { FramekitProjectStore, timelineIrDigest, type FramekitProjectDocument, type TimelineIr } from "@framekit/runtime";
import { FfmpegMediaMetadataProbe } from "../../../adapters/headless/typescript/src/index.js";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, makeHeadlessSpeechAnalyzer, generateSegmentedSource } from "./headless-mcp-fixtures.js";

test("headless edit reports primary gaps in preview and execution", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-edit-consequences-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const timeline = emptyTimeline();
    timeline.resources.push({ id: "media", name: "media", mediaKind: "video" });
    const { role: _role, ...implicitVideo } = occurrence("b", "media");
    timeline.sequence.occurrences = [occurrence("a", "media"), { ...implicitVideo, startTime: { value: "1", timescale: "1" } }];
    timeline.sequence.durationTime = { value: "2", timescale: "1" };
    const initial = await service.create(timeline);
    const command = { schemaVersion: 1 as const, expectedRevision: initial.timeline.revision, operations: [{ type: "trim-occurrence" as const, occurrenceId: "a", durationTime: { value: "1", timescale: "2" }, sourceStartTime: { value: "0", timescale: "1" } }] };
    const preview = await service.previewEdit(timeline.project.id, command, timeline.sequence.id);
    assert.match(JSON.stringify((preview as any).warnings), /HEADLESS_RENDER_UNSUPPORTED.*gap/i);
    assert.deepEqual((await service.open(timeline.project.id)).timeline, initial.timeline);
    const executed = await service.executeEdit(timeline.project.id, command, timeline.sequence.id);
    assert.deepEqual((executed as any).warnings, (preview as any).warnings);
    const here = dirname(fileURLToPath(import.meta.url));
    const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
      FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
    const { client, transport } = await connectProductionClient(here, environment);
    try {
      const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
      const args = { projectId: timeline.project.id, sequenceId: timeline.sequence.id, expectedRevision: created.timeline.revision, operations: command.operations };
      const mcpPreview = payload(await client.callTool({ name: "headless.edit.preview", arguments: args }));
      assert.deepEqual(mcpPreview.warnings, preview.warnings);
      assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: timeline.project.id } })).timeline, created.timeline);
      const mcpExecution = payload(await client.callTool({ name: "headless.edit.execute", arguments: args }));
      assert.deepEqual(mcpExecution.warnings, mcpPreview.warnings);
    } finally { await client.close(); await transport.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("trimming the final primary clip warns about a trailing gap", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-trailing-gap-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const timeline = emptyTimeline();
    timeline.resources.push({ id: "media", name: "media", mediaKind: "video" });
    timeline.sequence.occurrences = [occurrence("a", "media"), { ...occurrence("b", "media"), startTime: { value: "1", timescale: "1" } }];
    timeline.resources.push({ id: "music", name: "music", mediaKind: "audio" });
    timeline.sequence.occurrences.push({ ...occurrence("bed", "music"), role: "music" as const, track: 1, durationTime: { value: "2", timescale: "1" } });
    timeline.sequence.durationTime = { value: "2", timescale: "1" };
    const initial = await service.create(timeline);
    const command = { schemaVersion: 1 as const, expectedRevision: initial.timeline.revision, operations: [{ type: "trim-occurrence" as const, occurrenceId: "b", durationTime: { value: "1", timescale: "2" }, sourceStartTime: { value: "0", timescale: "1" } }] };
    const preview = await service.previewEdit(timeline.project.id, command, timeline.sequence.id);
    assert.match(JSON.stringify(preview.warnings), /HEADLESS_RENDER_UNSUPPORTED.*trailing.*gap/i);
    const executed = await service.executeEdit(timeline.project.id, command, timeline.sequence.id);
    assert.deepEqual(executed.warnings, preview.warnings);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an approved headless edit commits under its scoped project lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-locked-approved-edit-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const timeline = emptyTimeline();
    timeline.resources.push({ id: "media", name: "media", mediaKind: "video" });
    timeline.sequence.occurrences = [occurrence("a", "media")];
    timeline.sequence.durationTime = { value: "1", timescale: "1" };
    const initial = await service.create(timeline);
    const command = { schemaVersion: 1 as const, expectedRevision: initial.timeline.revision,
      operations: [{ type: "trim-occurrence" as const, occurrenceId: "a", durationTime: { value: "1", timescale: "2" }, sourceStartTime: { value: "0", timescale: "1" } }] };
    const preview = await service.previewApprovedEdit(timeline.project.id, command, timeline.sequence.id);
    let expired!: import("@framekit/runtime").ProjectStore;
    await service.withProjectLock(timeline.project.id, async (locked) => { expired = locked; });
    await assert.rejects(() => service.executeApprovedEdit(timeline.project.id, timeline.sequence.id, preview.previewToken, expired), /PROJECT_LOCK_INVALID/);
    let competing!: Promise<unknown>;
    const result = await service.withProjectLock(timeline.project.id, async (locked) => {
      competing = service.executeEdit(timeline.project.id, command, timeline.sequence.id);
      return service.executeApprovedEdit(timeline.project.id, timeline.sequence.id, preview.previewToken, locked);
    });
    await assert.rejects(competing, /STALE/);
    assert.deepEqual((await service.open(timeline.project.id)).timeline, result.after.timeline);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("approved headless edits report overlap and unsupported dissolve consequences", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-edit-overlap-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const timeline = emptyTimeline();
    timeline.resources.push({ id: "media", name: "media", mediaKind: "video" });
    timeline.sequence.occurrences = [occurrence("a", "media"), { ...occurrence("b", "media"), startTime: { value: "1", timescale: "1" } }];
    timeline.sequence.durationTime = { value: "2", timescale: "1" };
    const initial = await service.create(timeline);
    const target = [timeline.project.id, timeline.sequence.id] as const;
    const move = { schemaVersion: 1 as const, expectedRevision: initial.timeline.revision, operations: [{ type: "move-occurrence" as const, occurrenceId: "b", startTime: { value: "0", timescale: "1" } }] };
    const preview = await service.previewApprovedEdit(target[0], move, target[1]);
    assert.match(JSON.stringify(preview.warnings), /HEADLESS_RENDER_UNSUPPORTED.*overlap/i);
    assert.deepEqual((await service.open(target[0])).timeline, initial.timeline);
    const executed = await service.executeApprovedEdit(target[0], target[1], preview.previewToken);
    assert.deepEqual(executed.warnings, preview.warnings);
    const restored = await service.undoEdit(target[0], target[1], executed.undoId, executed.after.timeline.revision);
    const dissolve = { schemaVersion: 1 as const, expectedRevision: restored.project.timeline.revision, operations: [{ type: "add-transition" as const, transition: { id: "fade", kind: "cross-dissolve" as const, beforeOccurrenceId: "a", afterOccurrenceId: "b", durationTime: { value: "1", timescale: "5" } } }] };
    const transition = await service.previewEdit(target[0], dissolve, target[1]);
    assert.match(JSON.stringify(transition.warnings), /FCPXML.*DISSOLVE_FRAME_RATE/);
    const result = await service.executeEdit(target[0], dissolve, target[1]);
    assert.deepEqual(result.warnings, transition.warnings);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("headless media search returns both registered same-name sources through production MCP", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-media-search-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live",
    FRAMEKIT_AUTO_CONNECT: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const reservationPath = join(directory, "state", "canonical-recovery", "pending.json");
    const reservation = JSON.stringify({ version: 2, kind: "native-operation", owner: "00000000-0000-4000-8000-000000000001", operation: "native.searchmedia" }) + "\n";
    await mkdir(dirname(reservationPath), { recursive: true });
    await writeFile(reservationPath, reservation);
    const paths = [join(directory, "a", "same.mp4"), join(directory, "b", "same.mp4")];
    await mkdir(dirname(paths[0]!), { recursive: true });
    await mkdir(dirname(paths[1]!), { recursive: true });
    await generateSegmentedSource(paths[0]!, [{ color: "red", duration: 1 }], 440);
    await generateSegmentedSource(paths[1]!, [{ color: "blue", duration: 1 }], 660);
    ({ client, transport } = await connectProductionClient(here, environment));
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id;
    const first = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: paths[0], expectedRevision: created.timeline.revision } }));
    const second = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: paths[1], expectedRevision: first.project.timeline.revision } }));
    const found = payload(await client.callTool({ name: "headless.media.search", arguments: { projectId, query: "same.mp4" } }));
    assert.deepEqual(found.revision, second.project.timeline.revision);
    assert.deepEqual(found.media.map((item: any) => item.id).sort(), [first.resource.id, second.resource.id].sort());
    assert.deepEqual(found.media.map((item: any) => item.source).sort(), paths.sort());
    const exact = payload(await client.callTool({ name: "headless.media.search", arguments: { projectId, query: first.resource.id } }));
    assert.deepEqual(exact.media.map((item: any) => item.id), [first.resource.id]);
    const absent = payload(await client.callTool({ name: "headless.media.search", arguments: { projectId, query: "not-present" } }));
    assert.deepEqual(absent.media, []);
    assert.equal(await readFile(reservationPath, "utf8"), reservation);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless project list includes valid project IDs that resemble render records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-project-list-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const ids = ["render-example", "render-00000000-0000-4000-8000-000000000001", "rough-cut-00000000-0000-4000-8000-000000000002", `${"a".repeat(64)}.approval`];
    for (const id of ids) {
      const timeline = emptyTimeline();
      timeline.project.id = id;
      await service.create(timeline);
    }
    assert.deepEqual((await service.list()).map((project) => project.projectId).sort(), ids.sort());
    await writeFile(join(directory, "corrupt.json"), "not-json");
    await assert.rejects(service.list(), /PROJECT_CORRUPT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless project list rejects a project whose stored ID differs from its filename", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-project-id-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const timeline = emptyTimeline();
    timeline.project.id = "actual";
    await service.create(timeline);
    const original = await readFile(join(directory, "actual.json"), "utf8");
    await writeFile(join(directory, "different.json"), original);
    await assert.rejects(service.list(), /PROJECT.*(IDENTITY|MISMATCH|CORRUPT)/);
    assert.equal(await readFile(join(directory, "actual.json"), "utf8"), original);
    assert.equal(await readFile(join(directory, "different.json"), "utf8"), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless export checks the revision of the media-validated snapshot", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-export-snapshot-"));
  const oldTimeline = emptyTimeline();
  oldTimeline.resources.push({
    id: "missing", name: "missing.mp4", mediaKind: "video", source: join(directory, "missing.mp4"),
    sourceKind: "local-file", sourceDigest: "0".repeat(64),
  });
  const newTimeline = emptyTimeline();
  newTimeline.revision = { ...newTimeline.revision, id: "newer", sequence: 1 };
  const metadata = { createdAt: oldTimeline.revision.timestamp, updatedAt: oldTimeline.revision.timestamp };
  const oldProject = { schemaVersion: 1 as const, metadata, timeline: oldTimeline };
  const newProject = { schemaVersion: 1 as const, metadata, timeline: newTimeline };
  let loadCount = 0;
  t.mock.method(FramekitProjectStore.prototype, "load", async () => ++loadCount % 2 ? oldProject : newProject);
  const service = new HeadlessProjectService({ directory, mediaProbe: { probe: async () => { throw new Error("not used"); } } });
  const outputPath = join(directory, "out.fcpxml");
  const target = { provider: "final-cut" as const, libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence" };
  try {
    await assert.rejects(service.exportFcpxml(oldTimeline.project.id, oldTimeline.sequence.id, oldTimeline.revision, outputPath, target), /STALE/);
    assert.equal(existsSync(outputPath), false);
    const opened = await service.open(oldTimeline.project.id);
    assert.equal(opened.timeline.revision.id, "newer");
  } finally {
    t.mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless edits and rough cuts stay bound to the validated snapshot", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-snapshot-race-"));
  const older = emptyTimeline();
  const newer = structuredClone(older);
  newer.revision = { ...older.revision, id: "newer", sequence: 1 };
  const metadata = { createdAt: older.revision.timestamp, updatedAt: older.revision.timestamp };
  const oldProject = { schemaVersion: 1 as const, metadata, timeline: older };
  const newProject = { schemaVersion: 1 as const, metadata, timeline: newer };
  let loadCount = 0;
  let latestProject = newProject;
  t.mock.method(FramekitProjectStore.prototype, "load", async () => ++loadCount === 1 ? oldProject : latestProject);
  let saves = 0;
  t.mock.method(FramekitProjectStore.prototype, "save", async (project: FramekitProjectDocument) => { saves++; return project; });
  const service = new HeadlessProjectService({ directory });
  const command = { schemaVersion: 1 as const, expectedRevision: newer.revision, operations: [] };
  try {
    await assert.rejects(service.previewEdit(older.project.id, command, older.sequence.id), /STALE/);
    loadCount = 0;
    await assert.rejects(service.executeEdit(older.project.id, command, older.sequence.id), /STALE/);
    assert.equal(saves, 0);
    loadCount = 0;
    await assert.rejects(service.previewEdit(older.project.id, { ...command, expectedRevision: older.revision }, older.sequence.id), /STALE/);
    loadCount = 0;
    latestProject = { ...oldProject, timeline: { ...older, project: { ...older.project, name: "changed with same revision" } } };
    await assert.rejects(service.previewEdit(older.project.id, { ...command, expectedRevision: older.revision }, older.sequence.id), /STALE/);
    latestProject = newProject;
    loadCount = 0;
    const request = {
      projectId: older.project.id, sequenceId: older.sequence.id,
      plan: { planner: { id: "test", version: 1 }, revision: newer.revision, query: { query: "test" }, shots: [], warnings: [] },
      render: { outputPath: join(directory, "out.mp4"), format: "mp4" as const, width: 16, height: 16, frameRate: { value: "30", timescale: "1" } },
      fcpxml: { path: join(directory, "out.fcpxml"), target: { provider: "final-cut" as const, libraryUid: "l", eventUid: "e", projectUid: "p", sequenceUid: "s" } },
    };
    await assert.rejects(service.previewRoughCut(request), /STALE/);
  } finally {
    t.mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("approved headless edits execute only a matching issued preview", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-approved-edit-"));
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
    ({ client, transport } = await connectProductionClient(here, environment));
    const initial = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = initial.timeline.project.id, sequenceId = initial.timeline.sequence.id;
    const request = { projectId, sequenceId, expectedRevision: initial.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "approved", name: "Approved", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }] };
    const preview = payload(await client.callTool({ name: "headless.edit.approved-preview", arguments: request }));
    assert.equal(typeof preview.previewToken, "string");
    const stalePreview = payload(await client.callTool({ name: "headless.edit.approved-preview", arguments: request }));
    const execute = { projectId, sequenceId, previewToken: preview.previewToken, approved: true };
    for (const invalid of [{ ...execute, sequenceId: "wrong-sequence" }, { ...execute, previewToken: "missing-token" }, { ...execute, approved: false }]) {
      const result = await client.callTool({ name: "headless.edit.approved-execute", arguments: invalid });
      assert.equal(result.isError, true);
    }
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, initial.timeline);
    const attempts = await Promise.all([
      client.callTool({ name: "headless.edit.approved-execute", arguments: execute }),
      client.callTool({ name: "headless.edit.approved-execute", arguments: execute }),
    ]);
    assert.equal(attempts.filter((result) => !result.isError).length, 1);
    assert.equal(attempts.filter((result) => result.isError).length, 1);
    const committed = payload(attempts.find((result) => !result.isError)!);
    assert.equal(committed.after.timeline.sequence.markers[0].id, "approved");
    assert.equal((await client.callTool({ name: "headless.edit.approved-execute", arguments: execute })).isError, true);
    const stale = await client.callTool({ name: "headless.edit.approved-execute", arguments: { ...execute, previewToken: stalePreview.previewToken } });
    assert.equal(stale.isError, true);
    assert.match(toolErrorText(stale), /STALE/);
    const next = payload(await client.callTool({ name: "headless.edit.approved-preview", arguments: { ...request, expectedRevision: committed.after.timeline.revision, operations: [{ ...request.operations[0], marker: { ...request.operations[0].marker, id: "after-restart" } }] } }));
    await client.close(); await transport.close();
    ({ client, transport } = await connectProductionClient(here, environment));
    const lost = await client.callTool({ name: "headless.edit.approved-execute", arguments: { projectId, sequenceId, previewToken: next.previewToken, approved: true } });
    assert.equal(lost.isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, committed.after.timeline);
  } finally {
    await client?.close(); await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("approved headless edit rejects a changed base with the same revision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-approved-base-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const initial = await service.create(emptyTimeline());
    const projectId = initial.timeline.project.id, sequenceId = initial.timeline.sequence.id;
    const marker = (id: string) => ({ id, name: id, startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } });
    const preview = await service.previewApprovedEdit(projectId, { schemaVersion: 1, expectedRevision: initial.timeline.revision,
      operations: [{ type: "add-marker", marker: marker("approved") }] }, sequenceId);
    const store = new FramekitProjectStore(join(directory, `${projectId}.json`));
    const changed = await store.load();
    changed.timeline.sequence.markers.push(marker("unapproved"));
    await store.save(changed, initial.timeline.revision);
    await assert.rejects(service.executeApprovedEdit(projectId, sequenceId, preview.previewToken), /HEADLESS_EDIT_PREVIEW_MISMATCH/);
    assert.deepEqual((await service.open(projectId)).timeline, changed.timeline);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("approved headless edit tokens expire without mutation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-approved-expiry-"));
  const realNow = Date.now;
  try {
    let now = realNow();
    Date.now = () => now;
    const service = new HeadlessProjectService({ directory });
    const initial = await service.create(emptyTimeline());
    const projectId = initial.timeline.project.id, sequenceId = initial.timeline.sequence.id;
    const preview = await service.previewApprovedEdit(projectId, { schemaVersion: 1, expectedRevision: initial.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "expired", name: "Expired", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }] }, sequenceId);
    now += 10 * 60 * 1000;
    await assert.rejects(service.executeApprovedEdit(projectId, sequenceId, preview.previewToken), /HEADLESS_EDIT_PREVIEW_INVALID/);
    assert.deepEqual((await service.open(projectId)).timeline, initial.timeline);
  } finally { Date.now = realNow; await rm(directory, { recursive: true, force: true }); }
});

test("headless edit Undo survives MCP restart and verifies the restored project", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-undo-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live",
    FRAMEKIT_AUTO_CONNECT: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    ({ client, transport } = await connectProductionClient(here, environment));
    const initial = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = initial.timeline.project.id;
    const sequenceId = initial.timeline.sequence.id;
    const edit = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: initial.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "marker-1", name: "Marker", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }],
    } }));
    assert.equal(typeof edit.undoId, "string");
    assert.equal(edit.after.timeline.sequence.markers.length, 1);
    await client.close();
    await transport.close();
    ({ client, transport } = await connectProductionClient(here, environment));
    const undoArgs = { projectId, sequenceId, undoId: edit.undoId, expectedRevision: edit.after.timeline.revision };
    const wrongTarget = await client.callTool({ name: "headless.edit.undo", arguments: { ...undoArgs, sequenceId: "wrong-sequence" } });
    assert.match(toolErrorText(wrongTarget), /HEADLESS_UNDO_INVALID|MISMATCH/);
    const wrongRevision = await client.callTool({ name: "headless.edit.undo", arguments: { ...undoArgs, expectedRevision: initial.timeline.revision } });
    assert.match(toolErrorText(wrongRevision), /HEADLESS_UNDO_STALE/);
    const missing = await client.callTool({ name: "headless.edit.undo", arguments: { ...undoArgs, undoId: `undo-00000000-0000-4000-8000-000000000001-${"0".repeat(64)}` } });
    assert.match(toolErrorText(missing), /HEADLESS_UNDO_INVALID/);
    const malformed = await client.callTool({ name: "headless.edit.undo", arguments: { ...undoArgs, undoId: "../undo-invalid" } });
    assert.match(toolErrorText(malformed), /HEADLESS_UNDO_INVALID/);
    const historyPath = join(directory, "state", "projects", "undo", `${edit.undoId.slice(0, 41)}.json`);
    const history = await readFile(historyPath, "utf8");
    const damaged = JSON.parse(history);
    damaged.before.timeline.sequence.markers.push({ id: "forged", name: "Forged", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } });
    damaged.beforeDigest = timelineIrDigest(damaged.before.timeline);
    const { checksum: _checksum, ...content } = damaged;
    const canonical = (value: any): string => value === null || typeof value !== "object" ? JSON.stringify(value)
      : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
      : `{${Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
    damaged.checksum = createHash("sha256").update(canonical(content)).digest("hex");
    await writeFile(historyPath, JSON.stringify(damaged));
    const corrupt = await client.callTool({ name: "headless.edit.undo", arguments: undoArgs });
    assert.match(toolErrorText(corrupt), /HEADLESS_UNDO_INVALID/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, edit.after.timeline);
    await writeFile(historyPath, history);
    const restored = payload(await client.callTool({ name: "headless.edit.undo", arguments: {
      ...undoArgs,
    } }));
    assert.equal(restored.verification.verified, true);
    const inspected = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(inspected.timeline.sequence, initial.timeline.sequence);
    assert.deepEqual(inspected.timeline.resources, initial.timeline.resources);
    assert.equal(inspected.timeline.revision.sequence, edit.after.timeline.revision.sequence + 1);
    assert.deepEqual(inspected.timeline.revision, restored.project.timeline.revision);
    const stale = await client.callTool({ name: "headless.edit.undo", arguments: {
      projectId, sequenceId, undoId: edit.undoId, expectedRevision: edit.after.timeline.revision,
    } });
    assert.match(toolErrorText(stale), /STALE|MISMATCH/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })), inspected);
    const next = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: inspected.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "marker-2", name: "Second", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }],
    } }));
    const nextHistoryPath = join(directory, "state", "projects", "undo", `${next.undoId.slice(0, 41)}.json`);
    const nextHistory = await readFile(nextHistoryPath, "utf8");
    await writeFile(nextHistoryPath, history);
    const substituted = await client.callTool({ name: "headless.edit.undo", arguments: {
      projectId, sequenceId, undoId: next.undoId, expectedRevision: next.after.timeline.revision,
    } });
    assert.match(toolErrorText(substituted), /HEADLESS_UNDO_INVALID/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, next.after.timeline);
    await writeFile(nextHistoryPath, nextHistory);
    const later = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: next.after.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "marker-3", name: "Third", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }],
    } }));
    const intervening = await client.callTool({ name: "headless.edit.undo", arguments: {
      projectId, sequenceId, undoId: next.undoId, expectedRevision: later.after.timeline.revision,
    } });
    assert.match(toolErrorText(intervening), /HEADLESS_UNDO_STALE/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, later.after.timeline);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless Undo rejects changed or missing media and a validation race", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-undo-media-"));
  try {
    const source = join(directory, "source.mov");
    const bytes = "synthetic original media";
    await writeFile(source, bytes);
    const options = { directory: join(directory, "projects"), mediaProbe: { probe: async () => ({
      durationTime: { value: "2", timescale: "1" },
      streams: [{ kind: "video" as const, width: 32, height: 32, frameRate: { value: "30", timescale: "1" } }],
    }) } };
    const service = new HeadlessProjectService(options);
    const initial = await service.create(emptyTimeline());
    const projectId = initial.timeline.project.id;
    const sequenceId = initial.timeline.sequence.id;
    const registered = await service.registerMedia(projectId, source, initial.timeline.revision);
    const edit = await service.executeEdit(projectId, {
      schemaVersion: 1, expectedRevision: registered.project.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "one", name: "One", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }],
    }, sequenceId);
    const projectPath = join(options.directory, `${projectId}.json`);
    const before = await readFile(projectPath, "utf8");
    const restarted = new HeadlessProjectService(options);
    await writeFile(source, "changed media");
    await assert.rejects(restarted.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision), /MEDIA_CHANGED/);
    assert.equal(await readFile(projectPath, "utf8"), before);
    await rm(source);
    await assert.rejects(restarted.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision), /MEDIA_MISSING/);
    assert.equal(await readFile(projectPath, "utf8"), before);
    await writeFile(source, bytes);
    const newer = structuredClone(edit.after);
    newer.timeline.revision = { ...newer.timeline.revision, id: "intervening", sequence: newer.timeline.revision.sequence + 1 };
    let loads = 0;
    t.mock.method(FramekitProjectStore.prototype, "load", async () => ++loads === 1 ? edit.after : newer);
    await assert.rejects(restarted.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision), /STALE/);
    t.mock.restoreAll();
    assert.equal(await readFile(projectPath, "utf8"), before);
    const restored = await restarted.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision);
    assert.equal(restored.verification.verified, true);
    assert.deepEqual(restored.project.timeline.sequence, registered.project.timeline.sequence);
  } finally {
    t.mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a lost save acknowledgement preserves recovery information for a committed headless edit", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-edit-uncertain-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const initial = await service.create(emptyTimeline());
    const projectId = initial.timeline.project.id; const sequenceId = initial.timeline.sequence.id;
    const realSave = FramekitProjectStore.prototype.save;
    t.mock.method(FramekitProjectStore.prototype, "save", async function(this: FramekitProjectStore, project: FramekitProjectDocument, revision?: TimelineIr["revision"]) {
      await realSave.call(this, project, revision);
      throw new Error("simulated lost acknowledgement after save");
    });
    let failure: any;
    try {
      await service.executeEdit(projectId, { schemaVersion: 1, expectedRevision: initial.timeline.revision,
        operations: [{ type: "add-marker", marker: { id: "one", name: "One", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }] }, sequenceId);
      assert.fail("expected uncertain result");
    } catch (error) { failure = error; }
    t.mock.restoreAll();
    assert.match(failure.message, /HEADLESS_EDIT_UNCERTAIN/);
    assert.match(failure.recovery.undoId, /^undo-/);
    const observed = await service.open(projectId);
    assert.equal(observed.timeline.revision.id, failure.recovery.expectedRevision.id);
    assert.equal(observed.timeline.sequence.markers.length, 1);
    const restored = await service.undoEdit(projectId, sequenceId, failure.recovery.undoId, failure.recovery.expectedRevision);
    assert.equal(restored.verification.verified, true);
    assert.deepEqual(restored.project.timeline.sequence, initial.timeline.sequence);
    t.mock.method(FramekitProjectStore.prototype, "save", async function(this: FramekitProjectStore, project: FramekitProjectDocument, revision?: TimelineIr["revision"]) {
      await realSave.call(this, project, revision);
      throw new Error("simulated lost acknowledgement after save");
    });
    const server = createMcpServer(new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId: "fixture", projectName: "Fixture", timelineId: "fixture", timelineName: "Fixture", clips: [] })), { headlessProjects: service });
    const client = new Client({ name: "uncertain-edit-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport); await client.connect(clientTransport);
      const response = await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: restored.project.timeline.revision,
        operations: [{ type: "add-marker", marker: { id: "two", name: "Two", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }] } });
      assert.equal(response.isError, true);
      const reported = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
      assert.equal(reported.code, "HEADLESS_EDIT_UNCERTAIN");
      assert.equal(reported.recovery.nextAction, "inspect-before-undo");
      assert.match(reported.recovery.undoId, /^undo-/);
      t.mock.restoreAll();
      const persisted = await service.open(projectId);
      assert.equal(persisted.timeline.revision.id, reported.recovery.expectedRevision.id);
      assert.equal((await service.undoEdit(projectId, sequenceId, reported.recovery.undoId, reported.recovery.expectedRevision)).verification.verified, true);
    } finally { await client.close(); await server.close(); }
    const beforeRace = await service.open(projectId);
    t.mock.method(FramekitProjectStore.prototype, "save", async function(this: FramekitProjectStore, project: FramekitProjectDocument, revision?: TimelineIr["revision"]) {
      const concurrent = await this.load();
      concurrent.timeline.revision = { ...concurrent.timeline.revision, id: "concurrent-revision", sequence: concurrent.timeline.revision.sequence + 1 };
      await realSave.call(this, concurrent, revision);
      return realSave.call(this, project, revision);
    });
    await assert.rejects(service.executeEdit(projectId, { schemaVersion: 1, expectedRevision: beforeRace.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "stale", name: "Stale", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }] }, sequenceId), /PROJECT_EDIT_STALE_REVISION/);
    t.mock.restoreAll();
    const afterRace = await service.open(projectId);
    assert.equal(afterRace.timeline.revision.id, "concurrent-revision");
    assert.equal(afterRace.timeline.sequence.markers.some((marker) => marker.id === "stale"), false);
  } finally { t.mock.restoreAll(); await rm(directory, { recursive: true, force: true }); }
});

test("headless Undo reports save and independent readback failures without verified success", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-undo-failure-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const initial = await service.create(emptyTimeline());
    const projectId = initial.timeline.project.id;
    const sequenceId = initial.timeline.sequence.id;
    const expectedDigest = timelineIrDigest(initial.timeline);
    const edit = await service.executeEdit(projectId, {
      schemaVersion: 1, expectedRevision: initial.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "one", name: "One", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }],
    }, sequenceId);
    const path = join(directory, `${projectId}.json`);
    const committedBytes = await readFile(path, "utf8");
    t.mock.method(FramekitProjectStore.prototype, "save", async () => { throw new Error("injected pre-write failure"); });
    await assert.rejects(service.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision), /pre-write failure/);
    t.mock.restoreAll();
    assert.equal(await readFile(path, "utf8"), committedBytes);
    assert.equal(timelineIrDigest((await service.inspect(projectId)).timeline), timelineIrDigest(edit.after.timeline));

    const realSave = FramekitProjectStore.prototype.save;
    const realLoad = FramekitProjectStore.prototype.load;
    let saved = false;
    t.mock.method(FramekitProjectStore.prototype, "save", async function(this: FramekitProjectStore, project: FramekitProjectDocument, revision?: TimelineIr["revision"]) {
      const result = await realSave.call(this, project, revision);
      saved = true;
      return result;
    });
    t.mock.method(FramekitProjectStore.prototype, "load", async function(this: FramekitProjectStore) {
      const project = await realLoad.call(this);
      if (saved) project.timeline.sequence.markers.push({ id: "unexpected", name: "Unexpected", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } });
      return project;
    });
    await assert.rejects(service.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision), /HEADLESS_UNDO_UNVERIFIED/);
    t.mock.restoreAll();
    const persisted = await service.inspect(projectId);
    assert.equal(timelineIrDigest(persisted.timeline), expectedDigest);
    assert.deepEqual(persisted.timeline.sequence, initial.timeline.sequence);
    assert.equal(persisted.timeline.revision.sequence, edit.after.timeline.revision.sequence + 1);
  } finally {
    t.mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent headless Undo attempts cannot both restore the same revision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-undo-concurrent-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const initial = await service.create(emptyTimeline());
    const projectId = initial.timeline.project.id;
    const sequenceId = initial.timeline.sequence.id;
    const edit = await service.executeEdit(projectId, {
      schemaVersion: 1, expectedRevision: initial.timeline.revision,
      operations: [{ type: "add-marker", marker: { id: "one", name: "One", startTime: { value: "0", timescale: "1" }, durationTime: { value: "0", timescale: "1" } } }],
    }, sequenceId);
    const attempts = await Promise.allSettled([
      service.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision),
      service.undoEdit(projectId, sequenceId, edit.undoId, edit.after.timeline.revision),
    ]);
    assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
    assert.equal(attempts.filter((attempt) => attempt.status === "rejected").length, 1);
    const restored = await service.inspect(projectId);
    assert.deepEqual(restored.timeline.sequence, initial.timeline.sequence);
    assert.equal(restored.timeline.revision.sequence, edit.after.timeline.revision.sequence + 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent MCP edit reports a spaced stale-project error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-mcp-stale-"));
  let release!: () => void;
  let signal!: () => void;
  const started = new Promise<void>((resolve) => { signal = resolve; });
  const resumed = new Promise<void>((resolve) => { release = resolve; });
  class PausedService extends HeadlessProjectService {
    override async open(projectId: string) {
      const project = await super.open(projectId);
      signal();
      await resumed;
      return project;
    }
  }
  const service = new PausedService({ directory });
  const other = new HeadlessProjectService({ directory });
  const timeline = emptyTimeline();
  timeline.sequence.durationTime = { value: "10", timescale: "1" };
  const created = await service.create(timeline);
  const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId: "fixture", projectName: "Fixture", timelineId: "sequence", timelineName: "Master", clips: [] }));
  const server = createMcpServer(runtime, { headlessProjects: service });
  const client = new Client({ name: "stale-project-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const title = (id: string) => ({ type: "add-title" as const, title: { id, text: id, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, lane: 1 } });
    const args = { projectId: timeline.project.id, sequenceId: timeline.sequence.id, expectedRevision: created.timeline.revision, operations: [title("pending")] };
    const pending = client.callTool({ name: "headless.edit.execute", arguments: args });
    await started;
    const committed = await other.executeEdit(timeline.project.id, { schemaVersion: 1, expectedRevision: created.timeline.revision, operations: [title("concurrent")] }, timeline.sequence.id);
    release();
    const result = await pending;
    assert.equal(result.isError, true);
    const error = JSON.parse(toolErrorText(result));
    assert.equal(error.code, "HEADLESS_PROJECT_STALE");
    assert.match(error.message, /project changed after media validation/);
    assert.deepEqual((await other.open(timeline.project.id)).timeline, committed.after.timeline);
  } finally {
    release();
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("media probing reports actionable coded failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-probe-errors-"));
  try {
    const corrupt = join(directory, "corrupt.mp4");
    await writeFile(corrupt, "truncated media");
    await assert.rejects(new FfmpegMediaMetadataProbe().probe(corrupt), (error: unknown) =>
      error instanceof Error && /^MEDIA_PROBE_FAILED: /.test(error.message) && !/Command failed|ffprobe -v/.test(error.message));
    await assert.rejects(new FfmpegMediaMetadataProbe({ ffprobePath: join(directory, "missing-ffprobe") }).probe(corrupt), (error: unknown) =>
      error instanceof Error && /^DEPENDENCY_MISSING: /.test(error.message) && /ffprobe/.test(error.message) && !/ENOENT|spawn/.test(error.message));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless project open fails closed when local media has no metadata probe", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-no-probe-"));
  try {
    const withProbe = new HeadlessProjectService({ directory, mediaProbe: new FfmpegMediaMetadataProbe() });
    const created = await withProbe.create({
      ...emptyTimeline(),
      resources: [{
        id: "local-media-1",
        name: "source.mp4",
        mediaKind: "video",
        source: "/tmp/source.mp4",
        sourceKind: "local-file",
        sourceDigest: "a".repeat(64),
      }],
    });
    const withoutProbe = new HeadlessProjectService({ directory });
    await assert.rejects(withoutProbe.open(created.timeline.project.id), (error: unknown) => (
      error instanceof Error
      && error.message.startsWith("HEADLESS_MEDIA_PROBE_UNAVAILABLE:")
    ));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("HeadlessProjectService.create rejects missing or malformed timeline without throwing TypeError", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-create-invalid-"));
  const service = new HeadlessProjectService({ directory });
  try {
    const missingTiming = emptyTimeline() as unknown as Record<string, unknown>;
    missingTiming.sequence = { ...(emptyTimeline().sequence as unknown as Record<string, unknown>), durationTime: undefined };
    const nullResource = { ...emptyTimeline(), resources: [null] };
    const nullOccurrence = { ...emptyTimeline(), sequence: { ...emptyTimeline().sequence, occurrences: [null] } };
    const nullTitle = { ...emptyTimeline(), sequence: { ...emptyTimeline().sequence, titles: [null] } };
    for (const candidate of [undefined, null, {}, { schemaVersion: 1 }, { schemaVersion: 1, project: null }, missingTiming, nullResource, nullOccurrence, nullTitle]) {
      await assert.rejects(
        () => service.create(candidate as unknown as TimelineIr),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error instanceof TypeError, false, `unexpected TypeError: ${error.message}`);
          assert.match(error.message, /^TIMELINE_IR_INVALID:/);
          return true;
        },
      );
    }
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("production MCP returns actionable EMPTY_TIMELINE guidance on empty timeline and succeeds after approved initial placement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-empty-decision-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const source = join(directory, "source.mp4");
  const analyzer = await makeHeadlessSpeechAnalyzer(directory);
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live",
    FRAMEKIT_AUTO_CONNECT: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
    FRAMEKIT_SPEECH_ANALYZER: analyzer,
    FRAMEKIT_SPEECH_ANALYZER_VERSION: "test-vad@1",
    FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model",
    FRAMEKIT_SPEECH_REQUIRE_VAD: "1",
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    await generateSegmentedSource(source, [{ color: "blue", duration: 3 }], 440);
    ({ client, transport } = await connectProductionClient(here, environment));
    const timeline = emptyTimeline();
    timeline.project.id = "empty-decision";
    timeline.sequence.id = "sequence";
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const registered = payload(await client.callTool({
      name: "headless.media.register",
      arguments: { projectId: timeline.project.id, sourcePath: source, expectedRevision: created.timeline.revision },
    }));
    const projectId = timeline.project.id;
    const sequenceId = timeline.sequence.id;
    const emptyRevision = registered.project.timeline.revision;
    const beforeEmpty = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.equal(beforeEmpty.timeline.sequence.occurrences.length, 0);

    const understood = await client.callTool({ name: "media.understand", arguments: { projectId, mediaId: registered.resource.id } });
    assert.ok(payload(understood).speech);

    const emptyTarget = { projectId, sequenceId, expectedRevision: emptyRevision };
    const brief = {
      schemaVersion: 1, id: "empty-brief", version: 1,
      purpose: { kind: "specified", value: "interview" },
      audience: { kind: "no-preference" },
      durationSeconds: { min: 1, max: 5 },
      aspectRatio: "9:16",
      theme: "natural",
      visualDirection: "natural",
      requiredContent: [],
      excludedContent: [],
      sourceCoverage: [],
      speechPolicy: { kind: "specified", value: "preserve" },
      musicPolicy: { kind: "specified", value: "none" },
      captionPolicy: { kind: "specified", value: "basic" },
      inferences: [],
      reviewPrompts: [],
    };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...emptyTarget, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...emptyTarget, expectedDigest: draft.record.digest, confirmed: true } }));
    const pinBase = { ...emptyTarget, mediaId: registered.resource.id, range: { start: 0, end: 3 } };
    const emptySpeechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pinBase, kind: "speech" } })).ref;
    const emptyVadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pinBase, kind: "vad" } })).ref;

    const decisionBase = {
      projectId,
      timelineId: sequenceId,
      occurrenceId: "clip-1",
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: {
        occurrenceId: "music",
        placement: { start: 0, end: 1 },
        targetLane: -1,
        context: { speech: "present", audioEvidence: "unavailable" },
        capabilities: { staticMusicPreview: false, ducking: false, fades: false },
      },
    };
    const emptyPlan = payload(await client.callTool({
      name: "headless.decision.plan",
      arguments: { ...decisionBase, revision: emptyRevision, speechRef: emptySpeechRef, vadRef: emptyVadRef },
    }));
    assert.equal(emptyPlan.status, "unavailable");
    assert.equal(emptyPlan.code, "EMPTY_TIMELINE");
    assert.match(emptyPlan.reason, /EMPTY_TIMELINE/);
    assert.match(emptyPlan.nextStep, /headless\.edit\.approved-preview/);
    assert.match(emptyPlan.nextStep, /headless\.edit\.approved-execute/);
    // Fail-closed: stale revision on an empty timeline must not return EMPTY_TIMELINE.
    const staleEmpty = payload(await client.callTool({
      name: "headless.decision.plan",
      arguments: { ...decisionBase, revision: { ...emptyRevision, sequence: emptyRevision.sequence + 10 }, speechRef: emptySpeechRef, vadRef: emptyVadRef },
    }));
    assert.equal(staleEmpty.status, "unavailable");
    assert.equal(staleEmpty.code, undefined);
    // Zero state mutation after empty-timeline decision plan calls.
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, beforeEmpty.timeline);

    // Follow the exact recommended next step: approved-preview + approved-execute initial placement.
    const preview = payload(await client.callTool({
      name: "headless.edit.approved-preview",
      arguments: {
        ...emptyTarget,
        operations: [{ type: "insert-occurrence", placement: "append", occurrence: { ...occurrence("clip-1", registered.resource.id), durationTime: { value: "3", timescale: "1" } } }],
      },
    }));
    const executed = payload(await client.callTool({
      name: "headless.edit.approved-execute",
      arguments: { projectId, sequenceId, previewToken: preview.previewToken, approved: true },
    }));
    const placedRevision = executed.after.timeline.revision;
    const placedTarget = { projectId, sequenceId, expectedRevision: placedRevision };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...placedTarget, expectedDigest: draft.record.digest, confirmed: true } }));
    const placedSpeechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...placedTarget, mediaId: registered.resource.id, range: { start: 0, end: 3 }, kind: "speech" } })).ref;
    const placedVadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...placedTarget, mediaId: registered.resource.id, range: { start: 0, end: 3 }, kind: "vad" } })).ref;

    const planned = payload(await client.callTool({
      name: "headless.decision.plan",
      arguments: { ...decisionBase, revision: placedRevision, speechRef: placedSpeechRef, vadRef: placedVadRef },
    }));
    assert.equal(planned.status, "available", JSON.stringify(planned));
    assert.match(planned.plan.planDigest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(planned.plan.occurrenceId, "clip-1");
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless rhythm uses the registered signal, reuses immutable observations and fails closed", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-rhythm-mcp-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const environment = { PATH: process.env.PATH!, HOME: directory, FRAMEKIT_STATE_DIR: join(directory, "state"),
    FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" };
  const { client } = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), environment);
  t.after(() => client.close());
  const timeline = emptyTimeline();
  const projectId = timeline.project.id;
  await client.callTool({ name: "headless.project.create", arguments: { timeline } }).then(payload);
  let expectedRevision = timeline.revision;
  for (const [name, signal] of [["clicks.wav", "aevalsrc=if(lt(mod(t\\,0.5)\\,0.01)\\,0.8\\,0):s=16000:d=4"], ["silence.wav", "anullsrc=r=16000:cl=mono:d=4"]]) {
    const sourcePath = join(directory, name!);
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", signal!, sourcePath]);
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, expectedRevision, sourcePath } }));
    expectedRevision = registered.project.timeline.revision;
    const request = { name: "audio.analyze", arguments: { projectId, mediaId: registered.resource.id, mode: "rhythm" } };
    const first = payload(await client.callTool(request));
    assert.equal(first.status, name === "clicks.wav" ? "AVAILABLE" : "UNAVAILABLE");
    assert.equal(first.rhythm.beats.length, name === "clicks.wav" ? 8 : 0);
    assert.equal(first.analysisRef.source.sourceDigest, registered.resource.sourceDigest);
    const second = payload(await client.callTool(request));
    assert.equal(second.cacheHit, true);
    assert.deepEqual(second.analysisRef, first.analysisRef);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, registered.project.timeline);
    if (name === "clicks.wav") {
      const shifted = emptyTimeline();
      shifted.project.id = "shifted-origin";
      shifted.resources = [{ ...registered.resource, sourceRange: {
        start: { value: "1", timescale: "10" }, duration: { value: "4", timescale: "1" },
      } }];
      payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: shifted } }));
      const result = payload(await client.callTool({ ...request, arguments: { ...request.arguments, projectId: shifted.project.id } }));
      assert.deepEqual(result, { status: "UNAVAILABLE", reason: "UNSUPPORTED_RESOURCE_ORIGIN" });
    }
    if (name === "silence.wav") {
      await writeFile(sourcePath, "changed");
      assert.equal((await client.callTool(request)).isError, true);
    }
  }
});
