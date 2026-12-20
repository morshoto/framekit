import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readFile, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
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
import { FcpxmlDocumentAdapter } from "@framekit/final-cut";
import { HeadlessProjectService } from "@framekit/headless-application";
import { FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegTimelineRenderer } from "../../../adapters/headless/typescript/src/index.js";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, generateVideoAtFrameRate } from "./headless-mcp-fixtures.js";

test("external JSON binds one font through preview, render and FCPXML", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-json-title-font-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const fontPath = join(directory, "font.otf");
  const fontBytes = Buffer.from(await readFile(join(process.cwd(), "tests/fixtures/fonts/noto-sans-jp-test.otf.base64"), "utf8"), "base64");
  await writeFile(fontPath, fontBytes);
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"), FRAMEKIT_RENDER_FONT: fontPath,
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const video = join(directory, "source.mp4");
    await generateVideoAtFrameRate(video, 30, 2);
    ({ client, transport } = await connectProductionClient(here, environment));
    const initial = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = initial.timeline.project.id;
    const sequenceId = initial.timeline.sequence.id;
    const source = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: video, expectedRevision: initial.timeline.revision } }));
    const revision = source.project.timeline.revision;
    const edit = { schemaVersion: 1, clips: [{ id: "clip", mediaId: source.resource.id, sourceStartTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } }], title: { id: "title", text: "A日", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } } };
    const args = { projectId, sequenceId, expectedRevision: revision, edit };
    const preview = payload(await client.callTool({ name: "headless.edit-json.preview", arguments: args }));
    const font = { family: "Noto Sans CJK JP", style: "Regular", postscriptName: "NotoSansCJKjp-Regular", digest: createHash("sha256").update(fontBytes).digest("hex") };
    assert.deepEqual(preview.after.timeline.sequence.titles[0].font, font);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, source.project.timeline);
    await writeFile(fontPath, Buffer.concat([fontBytes, Buffer.from([0])]));
    const changed = await client.callTool({ name: "headless.edit-json.execute", arguments: { ...args, approved: true, planDigest: preview.planDigest } });
    assert.equal(changed.isError, true);
    assert.match(toolErrorText(changed), /STALE_PREVIEW|FONT/i);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, source.project.timeline);
    await writeFile(fontPath, fontBytes);
    const executed = payload(await client.callTool({ name: "headless.edit-json.execute", arguments: { ...args, approved: true, planDigest: preview.planDigest } }));
    assert.deepEqual(executed.after.timeline.sequence.titles[0].font, font);
    const target = { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence", materialization: "versioned" };
    const xmlPath = join(directory, "edit.fcpxml");
    const exportArgs = { projectId, sequenceId, expectedRevision: executed.after.timeline.revision, outputPath: xmlPath, target };
    await writeFile(fontPath, Buffer.concat([fontBytes, Buffer.from([0])]));
    const wrongExport = await client.callTool({ name: "headless.fcpxml.export", arguments: exportArgs });
    assert.equal(wrongExport.isError, true);
    assert.equal(existsSync(xmlPath), false);
    await writeFile(fontPath, fontBytes);
    const exported = payload(await client.callTool({ name: "headless.fcpxml.export", arguments: exportArgs }));
    assert.ok(exported.coverage.degraded.includes("native-title-font-availability-unverified"));
    const xml = await readFile(xmlPath, "utf8");
    assert.match(xml, /font="Noto Sans CJK JP" fontFace="Regular"/);
    assert.ok(xml.includes(`key="com.framekit.title-font-sha256" value="${font.digest}"`));
    const parsed = await new FcpxmlDocumentAdapter(xmlPath).readProject();
    assert.equal(parsed.timeline.storyElements.find(({ kind }) => kind === "title")?.text, "A日");
    const legacyTimeline = structuredClone(executed.after.timeline);
    legacyTimeline.project.id = "legacy-unbound-title";
    delete legacyTimeline.sequence.titles[0].font;
    const legacy = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: legacyTimeline } }));
    const legacyPath = join(directory, "legacy.fcpxml");
    const legacyExport = await client.callTool({ name: "headless.fcpxml.export", arguments: { projectId: legacy.timeline.project.id, sequenceId, expectedRevision: legacy.timeline.revision, outputPath: legacyPath, target } });
    assert.equal(legacyExport.isError, true);
    assert.match(toolErrorText(legacyExport), /TITLE_FONT_UNBOUND/);
    assert.equal(existsSync(legacyPath), false);
    const legacyRenderPath = join(directory, "legacy.mp4");
    await writeFile(fontPath, Buffer.concat([fontBytes, Buffer.from([0])]));
    const legacyRender = await client.callTool({ name: "headless.render", arguments: { projectId: legacy.timeline.project.id, sequenceId, expectedRevision: legacy.timeline.revision, parameters: { outputPath: legacyRenderPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(legacyRender.isError, true, "unbound legacy titles must not render with an implicit font");
    assert.match(toolErrorText(legacyRender), /TITLE_FONT_UNBOUND/);
    assert.equal(existsSync(legacyRenderPath), false);
    await writeFile(fontPath, fontBytes);
    const output = join(directory, "render.mp4");
    const renderArgs = { projectId, sequenceId, expectedRevision: executed.after.timeline.revision, parameters: { outputPath: output, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } };
    await writeFile(fontPath, Buffer.concat([fontBytes, Buffer.from([0])]));
    const wrongFont = await client.callTool({ name: "headless.render", arguments: renderArgs });
    assert.equal(wrongFont.isError, true);
    assert.equal(JSON.parse(toolErrorText(wrongFont)).status, "unavailable");
    assert.equal(existsSync(output), false);
    await writeFile(fontPath, fontBytes);
    const rendered = payload(await client.callTool({ name: "headless.render", arguments: renderArgs }));
    assert.equal(rendered.status, "passed");
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("rough cut binds appended titles to an existing selected font", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-review-title-"));
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    const service = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier() });
    const created = await service.create(emptyTimeline());
    const registered = await service.registerMedia(created.timeline.project.id, join(directory, "fixture-red-440hz.mp4"), created.timeline.revision);
    const font = service.selectTitleFont(["FIRST", "SECOND"]);
    const edit = await service.executeEdit(created.timeline.project.id, { schemaVersion: 1, expectedRevision: registered.project.timeline.revision, operations: [
      { type: "insert-occurrence", placement: "append", occurrence: occurrence("first", registered.resource.id) },
      { type: "add-title", title: { id: "first-title", text: "FIRST", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "2" }, lane: 1, font } },
    ] }, created.timeline.sequence.id);
    const source = registered.resource;
    const request = { projectId: created.timeline.project.id, sequenceId: created.timeline.sequence.id,
      plan: { planner: { id: "framekit.rough-cut", version: 1 }, revision: edit.after.timeline.revision, query: { query: "speech" }, shots: [{ order: 1, sourceIdentity: { mediaId: source.id, source: source.source!, sourceDigest: source.sourceDigest!, mediaKind: "video" as const, duration: 2 }, range: { start: 0.25, end: 1.25 }, confidence: 0.91, matchedProperties: ["query:speech"], rationale: "test" }], warnings: [] },
      operations: [{ type: "add-title" as const, title: { id: "second-title", text: "SECOND", startTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "2" }, lane: 1 } }],
      render: { outputPath: join(directory, "render.mp4"), format: "mp4" as const, width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      fcpxml: { path: join(directory, "render.fcpxml"), target: { provider: "final-cut" as const, libraryUid: "lib", eventUid: "event", projectUid: "project", sequenceUid: "sequence" } },
    };
    await assert.rejects(service.previewRoughCut({ ...request, operations: [{ ...request.operations[0]!, title: { ...request.operations[0]!.title, font: { ...font, digest: "0".repeat(64) } } }] }), /FCPXML_TITLE_FONT_MISMATCH/);
    const preview = await service.previewRoughCut(request);
    assert.deepEqual(preview.after.timeline.sequence.titles?.find((title) => title.id === "second-title")?.font, font);
    const result = await service.executeRoughCut({ ...request, approved: true, planDigest: preview.planDigest });
    assert.deepEqual(result.after.timeline.sequence.titles?.find((title) => title.id === "second-title")?.font, font);
    assert.match(result.undoId, /^undo-/);
    const undo = () => service.undoEdit(request.projectId, request.sequenceId, result.undoId, result.after.timeline.revision);
    const restored = await undo();
    assert.equal(restored.verification.verified, true);
    assert.deepEqual(restored.project.timeline.sequence, edit.after.timeline.sequence);
    await assert.rejects(undo(), /HEADLESS_UNDO_STALE/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("approved JPEG overlay rechecks source bytes, persists, exports and restores", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-still-project-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(),
    renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier() };
  const service = new HeadlessProjectService(options);
  const initial = await service.create(emptyTimeline());
  const project = initial.timeline.project.id;
  const sequence = initial.timeline.sequence.id;
  const jpeg = join(directory, "stamp.jpg");
  const video = join(directory, "primary.mp4");
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=white:s=32x32", "-frames:v", "1", "-threads", "1", jpeg]);
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=1", "-c:v", "libx264", "-threads", "1", video]);
  const base = await service.registerMedia(project, video, initial.timeline.revision);
  const still = await service.registerMedia(project, jpeg, base.project.timeline.revision);
  assert.equal(still.resource.mediaKind, "image");
  const command = { schemaVersion: 1 as const, expectedRevision: still.project.timeline.revision, operations: [
    { type: "insert-occurrence" as const, occurrence: occurrence("primary", base.resource.id) },
    { type: "insert-occurrence" as const, occurrence: { ...occurrence("badge", still.resource.id), attachedTo: "primary", track: 1 } },
  ] };
  const first = await service.previewApprovedEdit(project, command, sequence);
  const original = await readFile(jpeg);
  await writeFile(jpeg, "changed");
  await assert.rejects(service.executeApprovedEdit(project, sequence, first.previewToken), /MEDIA_CHANGED/);
  await writeFile(jpeg, original);
  assert.deepEqual((await service.open(project)).timeline, still.project.timeline);
  const preview = await service.previewApprovedEdit(project, command, sequence);
  const edit = await service.executeApprovedEdit(project, sequence, preview.previewToken);
  await assert.rejects(service.executeApprovedEdit(project, sequence, preview.previewToken), /PREVIEW_INVALID/);
  const reopened = new HeadlessProjectService(options);
  const revision = edit.after.timeline.revision;
  const outputPath = join(directory, "result.mp4");
  const render = await reopened.render(project, sequence, { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } }, revision);
  assert.equal(render.status, "passed");
  const xml = join(directory, "result.fcpxml");
  const target = { provider: "final-cut" as const, libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence" };
  const exported = await reopened.exportFcpxml(project, sequence, revision, xml, target);
  assert.ok(exported.coverage.exact.includes("image-overlays"));
  assert.match(await readFile(xml, "utf8"), /name="badge".*lane="1"/);
  assert.deepEqual(await readFile(jpeg), original);
  await writeFile(jpeg, Buffer.concat([original, Buffer.from("modified")]));
  assert.notEqual((await reopened.reverifyRender(render.renderId)).status, "verified");
  await writeFile(jpeg, original);
  const undo = await reopened.undoEdit(project, sequence, edit.undoId, revision);
  assert.deepEqual(undo.project.timeline.sequence.occurrences, []);
});

test("project brand kit binds logo and typography to approval and supplies render defaults", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-brand-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(),
    renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier() };
  const service = new HeadlessProjectService(options);
  const initial = await service.create(emptyTimeline());
  const projectId = initial.timeline.project.id;
  const sequenceId = initial.timeline.sequence.id;
  const logo = join(directory, "logo.png"), video = join(directory, "base.mp4");
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=32x32", "-frames:v", "1", "-threads", "1", logo]);
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=2", "-c:v", "libx264", "-threads", "1", video]);
  const base = await service.registerMedia(projectId, video, initial.timeline.revision);
  const image = await service.registerMedia(projectId, logo, base.project.timeline.revision);
  const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId: "fixture", projectName: "Fixture", timelineId: "sequence", timelineName: "Master", clips: [] }));
  const server = createMcpServer(runtime, { headlessProjects: service });
  const client = new Client({ name: "brand-test", version: "1.0.0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: object) => payload(await client.callTool({ name, arguments: { projectId, ...args } }));
  const inspect = async () => (await call("headless.project.inspect", {})).timeline;
  const target = { sequenceId, expectedRevision: image.project.timeline.revision };
  const kit = { titleStyle: { color: "#00ff00", backgroundColor: "#0000ff", fontSize: 36, alignment: "center" },
    logo: { mediaId: image.resource.id, transform: { scaleX: 1, scaleY: 1, positionX: -120, positionY: 60 } } };
  const one = { value: "1", timescale: "1" }, zero = { value: "0", timescale: "1" }, two = { value: "2", timescale: "1" };
  const operations = [
    { type: "set-brand-kit", kit },
    { type: "insert-occurrence", occurrence: { ...occurrence("primary", base.resource.id), durationTime: two } },
    { type: "add-brand-logo", id: "mark", attachedTo: "primary", track: 1, startTime: zero, durationTime: two },
    { type: "add-title", title: { id: "default", text: "BRAND", lane: 2, startTime: zero, durationTime: one } },
    { type: "add-title", title: { id: "override", text: "BRAND", lane: 2, startTime: one, durationTime: one, style: { color: "#ff0000" } } },
  ];
  const logoOnly = await call("headless.edit.approved-preview", { ...target, operations: [operations[0]] });
  const stamp = await readFile(logo);
  await unlink(logo);
  await assert.rejects(service.executeApprovedEdit(projectId, sequenceId, logoOnly.previewToken), /MEDIA_MISSING/);
  await writeFile(logo, stamp);
  assert.deepEqual((await inspect()).revision, target.expectedRevision);
  const preview = await call("headless.edit.approved-preview", { ...target, operations });
  const bound = preview.after.timeline.project.brandKit;
  assert.equal(bound.logo.sourceDigest, image.resource.sourceDigest);
  assert.equal(bound.font.digest, service.selectTitleFont(["BRAND"]).digest);
  assert.deepEqual(preview.after.timeline.sequence.titles[0].style, kit.titleStyle);
  assert.deepEqual(preview.after.timeline.sequence.titles[1].style, { ...kit.titleStyle, color: "#ff0000" });
  assert.equal((await inspect()).project.brandKit, undefined);
  const edit = await call("headless.edit.approved-execute", { sequenceId, previewToken: preview.previewToken, approved: true });
  assert.deepEqual((await inspect()).project.brandKit, bound);
  const reopened = new HeadlessProjectService(options);
  assert.deepEqual((await reopened.open(projectId)).timeline.project.brandKit, bound);
  const outputPath = join(directory, "brand.mp4");
  const revision = edit.after.timeline.revision;
  const render = await reopened.render(projectId, sequenceId, { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } }, revision);
  assert.equal(render.status, "passed");
  for (const [time, channel] of [["0.5", 1], ["1.5", 0]] as const) {
    const { stdout } = await execFileAsync(ffmpeg, ["-v", "error", "-ss", time, "-i", outputPath, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { encoding: "buffer" });
    assert.ok(stdout[(30 * 320 + 40) * 3 + 2]! > 180);
    let colored = 0, background = 0;
    for (let i = 0; i < stdout.length; i += 3) {
      if (stdout[i + channel]! > 150 && stdout[i + 1 - channel]! < 70) colored++;
      if (i >= 320 * 60 * 3 && stdout[i + 2]! > 150 && stdout[i]! < 70 && stdout[i + 1]! < 70) background++;
    }
    assert.ok(background > 200, "expected branded title background");
    assert.ok(colored > 200, "expected brand color or explicit override");
  }
  for (const bad of [{ ...kit, logo: { ...kit.logo, mediaId: "missing" } }, { ...kit, font: { ...bound.font, digest: "a".repeat(64) } },
    { ...kit, titleStyle: { ...kit.titleStyle, color: "a;invalid" } }, { ...kit, shadow: true }]) {
    await assert.rejects(reopened.previewApprovedEdit(projectId, { schemaVersion: 1, expectedRevision: revision,
      operations: [{ type: "set-brand-kit", kit: bad }] } as any, sequenceId), /BRAND|FONT/);
  }
  await assert.rejects(reopened.executeEdit(projectId, { schemaVersion: 1, expectedRevision: revision,
    operations: [{ type: "add-title", title: { id: "unapproved", text: "NO", startTime: zero, durationTime: one, lane: 3 } }] },
    sequenceId), /BRAND_APPROVAL_REQUIRED/);
  const pending = await reopened.previewApprovedEdit(projectId, { schemaVersion: 1, expectedRevision: revision,
    operations: [{ type: "set-brand-kit", kit: null }] }, sequenceId);
  await assert.rejects(reopened.executeEdit(projectId, pending.command, sequenceId), /BRAND_APPROVAL_REQUIRED/);
  const restored = await reopened.undoEdit(projectId, sequenceId, edit.undoId, revision);
  await assert.rejects(reopened.executeApprovedEdit(projectId, sequenceId, pending.previewToken), /STALE/);
  assert.equal(restored.project.timeline.project.brandKit, undefined);

  const commit = async (operations: object[]) => {
    const before = await inspect();
    const proposal = await call("headless.edit.approved-preview", { sequenceId, expectedRevision: before.revision, operations });
    assert.deepEqual(await inspect(), before);
    const result = await call("headless.edit.approved-execute", { sequenceId, previewToken: proposal.previewToken, approved: true });
    assert.equal(result.after.timeline.revision.sequence, before.revision.sequence + 1);
    return proposal;
  };
  const legacy = { id: "legacy", text: "ORIGINAL", lane: 2, startTime: zero, durationTime: one };
  await commit([operations[1]!, { type: "add-title", title: legacy }]);
  const prior = (await inspect()).sequence.titles[0];
  const set = await commit([operations[0]!]);
  assert.equal(set.diff.brandKitChanged, true);
  assert.deepEqual((await inspect()).project.brandKit, bound);
  const changed = { titleStyle: { ...kit.titleStyle, color: "#ffee99" } };
  await commit([{ type: "set-brand-kit", kit: changed }]);
  assert.deepEqual((await inspect()).project.brandKit.titleStyle, changed.titleStyle);
  await commit([{ type: "remove-title", titleId: legacy.id }, { type: "add-title", title: { ...prior, durationTime: two } }]);
  assert.deepEqual((await inspect()).sequence.titles[0], { ...prior, durationTime: two });
  await commit([{ type: "set-brand-kit", kit: null }]);
  assert.equal((await inspect()).project.brandKit, undefined);
});
