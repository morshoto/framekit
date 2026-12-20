import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { link, readFile, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FcpxmlDocumentAdapter } from "@framekit/final-cut";
import { HeadlessProjectService } from "@framekit/headless-application";
import { createTimelineIrFromProjectSnapshot, type TimelineIr } from "@framekit/runtime";
import { FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegTimelineRenderer, FfmpegStoryboardRenderer } from "../../../adapters/headless/typescript/src/index.js";
import { execFileAsync, emptyTimeline, payload, toolErrorText, connectProductionClient, readVideoFrame, readAudioWindow, toneAmplitude } from "./headless-mcp-fixtures.js";

test("production MCP preserves approval for an unsampled dissolve", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-788-dissolve-mcp-"));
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
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    for (const name of ["fixture-red-440hz.mp4", "fixture-blue-880hz.mp4"]) {
      const original = join(directory, name);
      const tagged = join(directory, `tagged-${name}`);
      await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-i", original, "-vf", "scale=in_color_matrix=bt601:out_color_matrix=bt709,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-c:a", "copy", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-movflags", "+write_colr", tagged]);
      await rename(tagged, original);
    }
    ({ client, transport } = await connectProductionClient(here, environment));
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id;
    const sequenceId = created.timeline.sequence.id;
    let revision = created.timeline.revision;
    const sources: any[] = [];
    for (const name of ["fixture-red-440hz.mp4", "fixture-blue-880hz.mp4"]) {
      const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, name), expectedRevision: revision } }));
      sources.push(registered.resource);
      revision = registered.project.timeline.revision;
    }
    const shot = (order: number, source: any, start: number) => ({ order, sourceIdentity: { mediaId: source.id, source: source.source, sourceDigest: source.sourceDigest, mediaKind: "video", duration: 2 }, range: { start, end: start + 1 }, confidence: 1, matchedProperties: ["selected"], rationale: "approved source range" });
    const request = {
      projectId, sequenceId,
      plan: { planner: { id: "framekit.rough-cut", version: 1 }, revision, query: { query: "dissolve" }, shots: [shot(1, sources[0], 0.2), shot(2, sources[1], 0.5)], warnings: [] },
      operations: [{ type: "add-transition", transition: { id: "fade", kind: "cross-dissolve", beforeOccurrenceId: "rough-cut-1", afterOccurrenceId: "rough-cut-2", durationTime: { value: "1", timescale: "5" } } }],
      render: { outputPath: join(directory, "render.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      fcpxml: { path: join(directory, "edit.fcpxml"), target: { provider: "final-cut", libraryUid: "test-library", eventUid: "test-event", projectUid: "test-project", sequenceUid: "test-sequence" } },
    };
    const result = await client.callTool({ name: "headless.rough-cut.preview", arguments: request });
    assert.notEqual(result.isError, true, toolErrorText(result));
    const preview = payload(result);
    assert.match(preview.planDigest, /^[a-f0-9]{64}$/);
    assert.match(preview.storyboardUnavailable, /HEADLESS_STORYBOARD_UNSUPPORTED/);
    assert.equal(preview.storyboard, undefined);
    assert.equal((result.content as Array<{ type: string }>).some((item) => item.type === "image"), false);
    const before = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(before.timeline.revision, revision);
    assert.equal(before.timeline.sequence.occurrences.length, 0);
    const changed = { ...request, operations: [{ ...request.operations[0]!, transition: { ...request.operations[0]!.transition, durationTime: { value: "1", timescale: "10" } } }] };
    const rejected = await client.callTool({ name: "headless.rough-cut.execute", arguments: { ...changed, approved: true, planDigest: preview.planDigest } });
    assert.equal(rejected.isError, true);
    assert.match(toolErrorText(rejected), /PLAN_MISMATCH/);
    const executed = payload(await client.callTool({ name: "headless.rough-cut.execute", arguments: { ...request, approved: true, planDigest: preview.planDigest } }));
    assert.equal(executed.committed, true);
    assert.equal(executed.render.status, "passed");
    assert.equal((executed.fcpxmlArtifact as any).verified, true);
    assert.deepEqual(executed.after.timeline.revision, preview.after.timeline.revision);
    assert.match(await readFile(request.fcpxml.path, "utf8"), /<transition name="Cross Dissolve"/);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("rough-cut dissolve preview binds render and FCPXML output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-dissolve-rough-cut-"));
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    for (const name of ["fixture-red-440hz.mp4", "fixture-blue-880hz.mp4"]) {
      const original = join(directory, name);
      const tagged = join(directory, `tagged-${name}`);
      await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-i", original, "-vf", "scale=in_color_matrix=bt601:out_color_matrix=bt709,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-c:a", "copy", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-movflags", "+write_colr", tagged]);
      await rename(tagged, original);
    }
    const musicPath = join(directory, "music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=1760:sample_rate=48000:duration=2", "-c:a", "pcm_s16le", musicPath]);
    const service = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier(), storyboard: new FfmpegStoryboardRenderer() });
    const created = await service.create(emptyTimeline());
    let revision = created.timeline.revision;
    const resources: TimelineIr["resources"] = [];
    for (const path of [join(directory, "fixture-red-440hz.mp4"), join(directory, "fixture-blue-880hz.mp4"), musicPath]) {
      const registered = await service.registerMedia(created.timeline.project.id, path, revision);
      resources.push(registered.resource);
      revision = registered.project.timeline.revision;
    }
    const shot = (order: number, source: typeof resources[number], start: number) => ({ order, sourceIdentity: { mediaId: source.id, source: source.source!, sourceDigest: source.sourceDigest!, mediaKind: "video" as const, duration: 2 }, range: { start, end: start + 1 }, confidence: 1, matchedProperties: ["selected"], rationale: "approved source range" });
    const request = {
      projectId: created.timeline.project.id, sequenceId: created.timeline.sequence.id,
      plan: { planner: { id: "framekit.rough-cut", version: 1 }, revision, query: { query: "dissolve" }, shots: [shot(1, resources[0]!, 0.2), shot(2, resources[1]!, 0.5)], warnings: [] },
      operations: [
        { type: "add-transition" as const, transition: { id: "fade", kind: "cross-dissolve" as const, beforeOccurrenceId: "rough-cut-1", afterOccurrenceId: "rough-cut-2", durationTime: { value: "1", timescale: "5" } } },
        { type: "add-title" as const, title: { id: "title", text: "FADE", startTime: { value: "4", timescale: "5" }, durationTime: { value: "1", timescale: "6" }, lane: 1 } },
        { type: "insert-occurrence" as const, occurrence: { id: "music", name: "Music", startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, track: 1, role: "music" as const, mediaId: resources[2]!.id, gainDb: -12 } },
      ],
      render: { outputPath: join(directory, "render.mp4"), format: "mp4" as const, width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      fcpxml: { path: join(directory, "edit.fcpxml"), target: { provider: "final-cut" as const, libraryUid: "test-library", eventUid: "test-event", projectUid: "test-project", sequenceUid: "test-sequence" } },
    };
    const freshProbe = new FfmpegMediaMetadataProbe();
    const mismatchedProbe = { probe: async (path: string) => {
      const observed = await freshProbe.probe(path);
      const video = observed.streams.find((stream) => stream.kind === "video");
      if (video?.color) video.color.transfer = "smpte2084";
      return observed;
    } };
    const mismatched = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: mismatchedProbe });
    await assert.rejects(mismatched.previewRoughCut(request), /MEDIA_METADATA_CHANGED/);
    const missingFont = new HeadlessProjectService({
      directory: join(directory, "projects"),
      mediaProbe: new FfmpegMediaMetadataProbe(),
      renderer: new FfmpegTimelineRenderer({ env: { FRAMEKIT_RENDER_FONT: join(directory, "missing.otf") } }),
      verifier: new FfmpegRenderVerifier(),
    });
    await assert.rejects(missingFont.previewRoughCut(request), /RENDER_CAPABILITY_UNAVAILABLE.*titles/);
    const noRenderer = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe() });
    await assert.rejects(noRenderer.previewRoughCut(request), /RENDER_UNAVAILABLE.*title/);
    const fontPath = join(directory, "selected.otf");
    await writeFile(fontPath, Buffer.from(await readFile("tests/fixtures/fonts/noto-sans-jp-test.otf.base64", "utf8"), "base64"));
    const fontService = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), renderer: new FfmpegTimelineRenderer({ env: { FRAMEKIT_RENDER_FONT: fontPath } }), verifier: new FfmpegRenderVerifier() });
    const titleRequest = { ...request, operations: request.operations.map((operation) => operation.type === "add-title" ? { ...operation, title: { ...operation.title, text: "A日" } } : operation) };
    const unsupportedTitle = { ...titleRequest, operations: titleRequest.operations.map((operation) => operation.type === "add-title" ? { ...operation, title: { ...operation.title, text: "A\u{10ffff}" } } : operation) };
    await assert.rejects(fontService.previewRoughCut(unsupportedTitle), /RENDER_CAPABILITY_UNAVAILABLE.*titles/);
    const concreteRenderer = new FfmpegTimelineRenderer({ env: { FRAMEKIT_RENDER_FONT: fontPath } });
    const noDestinationCheck = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), renderer: { id: concreteRenderer.id, version: concreteRenderer.version, capabilities: (input) => concreteRenderer.capabilities(input), render: (plan) => concreteRenderer.render(plan) } });
    await assert.rejects(noDestinationCheck.previewRoughCut(titleRequest), /RENDER_UNAVAILABLE.*output safety/);
    const noFace = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), renderer: { id: concreteRenderer.id, version: concreteRenderer.version, capabilities: (input) => ({ ...concreteRenderer.capabilities(input), titleFontFace: undefined }), validateTitleOutput: (input, paths) => concreteRenderer.validateTitleOutput(input, paths), render: (plan) => concreteRenderer.render(plan) } });
    await assert.rejects(noFace.previewRoughCut(titleRequest), /RENDER_CAPABILITY_UNAVAILABLE.*titles/);
    const originalFontBeforePreview = await readFile(fontPath);
    const fontCollision = { ...titleRequest, render: { ...titleRequest.render, outputPath: fontPath, overwrite: true } };
    await assert.rejects(fontService.previewRoughCut(fontCollision), /OUTPUT_INVALID.*font/i);
    const xmlFontCollision = { ...titleRequest, fcpxml: { ...titleRequest.fcpxml, path: fontPath, overwrite: true } };
    await assert.rejects(fontService.previewRoughCut(xmlFontCollision), /OUTPUT_INVALID.*font/i);
    assert.deepEqual(await readFile(fontPath), originalFontBeforePreview);
    for (const titleFontDigest of [undefined, "f".repeat(64)]) {
      const mismatchedStoryboard = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), renderer: new FfmpegTimelineRenderer({ env: { FRAMEKIT_RENDER_FONT: fontPath } }), storyboard: { render: async () => ({ data: "fake", mimeType: "image/png", samples: [], limitations: [], titleFontDigest }) } });
      const result = await mismatchedStoryboard.previewRoughCut(titleRequest, undefined, true);
      assert.equal(result.storyboard, undefined);
      assert.match(result.storyboardUnavailable!, /STORYBOARD_UNSUPPORTED.*font/i);
    }
    const swappableXml = { ...titleRequest, fcpxml: { ...titleRequest.fcpxml, overwrite: true } };
    const beforeSwap = await fontService.previewRoughCut(swappableXml);
    await link(fontPath, swappableXml.fcpxml.path);
    await assert.rejects(fontService.executeRoughCut({ ...swappableXml, approved: true, planDigest: beforeSwap.planDigest }), /OUTPUT_INVALID.*font/i);
    assert.deepEqual(await readFile(fontPath), originalFontBeforePreview);
    assert.equal(existsSync(request.render.outputPath), false);
    await unlink(swappableXml.fcpxml.path);
    const approvedTitle = await fontService.previewRoughCut(titleRequest);
    const originalFont = await readFile(fontPath);
    assert.equal(approvedTitle.titleFont?.digest, createHash("sha256").update(originalFont).digest("hex"));
    assert.deepEqual(approvedTitle.titleFont?.face, { family: "Noto Sans CJK JP", style: "Regular", postscriptName: "NotoSansCJKjp-Regular" });
    // Pre-upgrade approvals may have no font identity or only the old digest.
    const approvalRecord = await readFile(join(directory, "projects", `${approvedTitle.planDigest}.approval.json`), "utf8");
    const stable = (value: any): string => value === null || typeof value !== "object" ? JSON.stringify(value)
      : Array.isArray(value) ? `[${value.map(stable).join(",")}]`
      : `{${Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`;
    for (const legacyKind of ["font", "face"] as const) {
      const legacy = JSON.parse(approvalRecord);
      if (legacyKind === "font") delete legacy.titleFont;
      else delete legacy.titleFont.face;
      delete legacy.planDigest;
      delete legacy.evidenceDigest;
      legacy.planDigest = createHash("sha256").update(stable(legacy)).digest("hex");
      legacy.evidenceDigest = createHash("sha256").update(stable(legacy)).digest("hex");
      await writeFile(join(directory, "projects", `${legacy.planDigest}.approval.json`), JSON.stringify(legacy));
      await assert.rejects(fontService.executeRoughCut({ ...titleRequest, approved: true, planDigest: legacy.planDigest }), /PLAN_MISMATCH.*font/i);
    }
    await writeFile(fontPath, Buffer.concat([originalFont, Buffer.from([0])]));
    await assert.rejects(fontService.executeRoughCut({ ...titleRequest, approved: true, planDigest: approvedTitle.planDigest }), /PLAN_MISMATCH.*font/i);
    assert.equal(existsSync(request.render.outputPath), false);
    assert.equal(existsSync(request.fcpxml.path), false);
    await rm(fontPath);
    await assert.rejects(fontService.executeRoughCut({ ...titleRequest, approved: true, planDigest: approvedTitle.planDigest }), /PLAN_MISMATCH.*font/i);
    assert.equal(existsSync(request.render.outputPath), false);
    assert.deepEqual((await service.open(created.timeline.project.id)).timeline.revision, revision);
    const directTimeline = structuredClone((await service.open(created.timeline.project.id)).timeline);
    directTimeline.project.id = "direct-dissolve-check";
    directTimeline.sequence.durationTime = { value: "2", timescale: "1" };
    directTimeline.sequence.occurrences = [
      { id: "a", name: "A", mediaId: resources[0]!.id, role: "video", track: 0, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "1", timescale: "5" } },
      { id: "b", name: "B", mediaId: resources[1]!.id, role: "video", track: 0, startTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "1", timescale: "2" } },
    ];
    directTimeline.sequence.transitions = [{ id: "fade", kind: "cross-dissolve", beforeOccurrenceId: "a", afterOccurrenceId: "b", durationTime: { value: "1", timescale: "5" } }];
    const direct = await service.create(directTimeline);
    await assert.rejects(mismatched.exportFcpxml(direct.timeline.project.id, direct.timeline.sequence.id, direct.timeline.revision, join(directory, "direct.fcpxml"), request.fcpxml.target), /MEDIA_METADATA_CHANGED/);
    const supportedTimeline = structuredClone(directTimeline);
    supportedTimeline.project.id = "supported-dissolve-warning-check";
    supportedTimeline.sequence.transitions = [];
    const supported = await service.create(supportedTimeline);
    const dissolveEdit = { schemaVersion: 1 as const, expectedRevision: supported.timeline.revision, operations: [{ type: "add-transition" as const, transition: directTimeline.sequence.transitions[0]! }] };
    const dissolvePreview = await service.previewEdit(supported.timeline.project.id, dissolveEdit, supported.timeline.sequence.id);
    assert.deepEqual(dissolvePreview.warnings, []);
    const dissolveResult = await service.executeEdit(supported.timeline.project.id, dissolveEdit, supported.timeline.sequence.id);
    assert.deepEqual(dissolveResult.warnings, []);
    const dissolveExport = await service.exportFcpxml(supported.timeline.project.id, supported.timeline.sequence.id, dissolveResult.after.timeline.revision, join(directory, "supported-dissolve.fcpxml"), request.fcpxml.target);
    assert.equal(dissolveExport.artifact.verified, true);
    const preview = await service.previewRoughCut(request, undefined, true);
    assert.match(preview.storyboardUnavailable!, /HEADLESS_STORYBOARD_UNSUPPORTED/);
    assert.match(preview.planDigest, /^[a-f0-9]{64}$/);
    assert.equal(preview.after.timeline.sequence.transitions?.[0]?.id, "fade");
    assert.ok((preview.fcpxml as any).coverage.degraded.includes("native-title-font-availability-unverified"));
    const changed = { ...request, operations: [{ ...request.operations[0]!, transition: { ...request.operations[0]!.transition!, durationTime: { value: "1", timescale: "10" } } }, ...request.operations.slice(1)] };
    await assert.rejects(service.executeRoughCut({ ...changed, approved: true, planDigest: preview.planDigest }), /PLAN_MISMATCH/);
    const executed = await service.executeRoughCut({ ...request, approved: true, planDigest: preview.planDigest });
    assert.equal(executed.committed, true);
    assert.equal(executed.render.status, "passed");
    assert.equal((executed.fcpxmlArtifact as any).verified, true);
    assert.deepEqual(executed.after.timeline.revision, preview.after.timeline.revision);
    const proof = await service.verifyPublishableRoughCut(executed.executionId, request.fcpxml.path);
    assert.deepEqual(proof.titleFont, preview.titleFont);
    const renderRecordPath = join(directory, "projects", `${executed.render.renderId}.json`);
    const originalRenderRecord = await readFile(renderRecordPath, "utf8");
    for (const mutation of ["font", "face", "renderer", "missing", "title", "revision", "render-revision", "target", "output", "verification", "verified-artifact", "failed-check", "empty-checks"] as const) {
      const record = JSON.parse(originalRenderRecord);
      if (mutation === "font") record.outcome.plan.capabilities.titleFontDigest = "f".repeat(64);
      if (mutation === "face") record.outcome.plan.capabilities.titleFontFace.family = "Different family";
      if (mutation === "renderer") {
        record.outcome.plan.renderer.version = "different";
        record.outcome.plan.capabilities.renderer.version = "different";
        record.outcome.render.renderer.version = "different";
      }
      if (mutation === "missing") delete record.outcome.plan.capabilities.titleFontDigest;
      if (mutation === "title") record.outcome.plan.timeline.sequence.titles[0].text = "Different title";
      if (mutation === "revision") record.outcome.plan.projectRevision.id = "different-revision";
      if (mutation === "render-revision") record.outcome.render.projectRevision.id = "different-revision";
      if (mutation === "target") record.outcome.plan.target.sequenceId = "different-sequence";
      if (mutation === "output") {
        record.outcome.plan.parameters.outputPath = join(directory, "other.mp4");
        record.outcome.render.output.path = record.outcome.plan.parameters.outputPath;
      }
      if (mutation === "verification") delete record.outcome.verification;
      if (mutation === "verified-artifact") record.outcome.verification.artifact.fileDigest = "f".repeat(64);
      if (mutation === "failed-check") record.outcome.verification.checks[0].passed = false;
      if (mutation === "empty-checks") record.outcome.verification.checks = [];
      const { planDigest: _oldPlanDigest, ...changedPlan } = record.outcome.plan;
      record.outcome.plan.planDigest = createHash("sha256").update(stable(changedPlan)).digest("hex");
      record.outcome.render.planDigest = record.outcome.plan.planDigest;
      await writeFile(renderRecordPath, JSON.stringify(record));
      await assert.rejects(service.verifyPublishableRoughCut(executed.executionId, request.fcpxml.path), /RENDER_EVIDENCE_MISMATCH.*font/i);
    }
    await writeFile(renderRecordPath, originalRenderRecord);
    assert.deepEqual(await service.verifyPublishableRoughCut(executed.executionId, request.fcpxml.path), proof);
    const xml = await readFile(request.fcpxml.path, "utf8");
    assert.match(xml, /name="Rough cut 1: approved source range" offset="0s" start="1\/5s" duration="9\/10s"/);
    assert.match(xml, /<transition name="Cross Dissolve" offset="4\/5s" duration="1\/5s"/);
    assert.match(xml, /name="Rough cut 2: approved source range" offset="9\/10s" start="2\/5s" duration="11\/10s"/);
    assert.match(xml, /<filter-video ref="effect-cross-dissolve"/);
    assert.match(xml, /<filter-audio ref="effect-audio-crossfade"/);
    assert.match(xml, /name="Music"/);
    assert.match(xml, /<text><text-style ref="title-style-1">FADE<\/text-style><\/text>/);
    assert.ok(xml.includes(`font="${preview.titleFont!.face.family}" fontFace="${preview.titleFont!.face.style}"`));
    assert.ok(xml.includes(`key="com.framekit.title-font-sha256" value="${preview.titleFont!.digest}"`));
    const readback = await new FcpxmlDocumentAdapter(request.fcpxml.path).readProject();
    const recovered = createTimelineIrFromProjectSnapshot(readback);
    assert.deepEqual(recovered.sequence.transitions, preview.after.timeline.sequence.transitions);
    const expected = preview.after.timeline.sequence.occurrences.find((item) => item.id === "rough-cut-2")!;
    const actual = recovered.sequence.occurrences.find((item) => item.id === "rough-cut-2")!;
    assert.deepEqual(actual.startTime, expected.startTime);
    assert.deepEqual(actual.durationTime, expected.durationTime);
    assert.deepEqual(actual.sourceStartTime, expected.sourceStartTime);
    assert.equal(readback.media.find((item) => item.mediaId === actual.mediaId)?.source, resources[1]!.source);
    // Revise the approved finishing edit without changing its dissolve or source bindings.
    const v1Revision = executed.after.timeline.revision;
    const v1XmlDigest = createHash("sha256").update(xml).digest("hex");
    const v1VideoDigest = createHash("sha256").update(await readFile(request.render.outputPath)).digest("hex");
    const command = { schemaVersion: 1 as const, expectedRevision: v1Revision, operations: [
      { type: "remove-title" as const, titleId: "title" },
      { type: "add-title" as const, title: { id: "title-v2", text: "FADE 2", startTime: { value: "4", timescale: "5" }, durationTime: { value: "1", timescale: "6" }, lane: 1, font: { ...preview.titleFont!.face, digest: preview.titleFont!.digest } } },
      { type: "set-gain" as const, occurrenceId: "music", gainDb: -9 },
    ] };
    const v2Preview = await service.previewEdit(request.projectId, command, request.sequenceId);
    assert.deepEqual((await service.open(request.projectId)).timeline.revision, v1Revision);
    assert.equal(v2Preview.after.timeline.sequence.titles?.[0]?.text, "FADE 2");
    assert.equal(v2Preview.after.timeline.sequence.occurrences.find((item) => item.id === "music")?.gainDb, -9);
    const revised = await service.executeEdit(request.projectId, command, request.sequenceId);
    const v2Revision = revised.after.timeline.revision;
    assert.notEqual(v2Revision.id, v1Revision.id);
    assert.deepEqual(revised.after.timeline.sequence.transitions, preview.after.timeline.sequence.transitions);
    assert.deepEqual(revised.after.timeline.sequence.occurrences.filter((item) => item.role === "video"), preview.after.timeline.sequence.occurrences.filter((item) => item.role === "video"));
    const v2XmlPath = join(directory, "edit-v2.fcpxml");
    await assert.rejects(service.exportFcpxml(request.projectId, request.sequenceId, v1Revision, v2XmlPath, request.fcpxml.target), /STALE/);
    const v2Xml = await service.exportFcpxml(request.projectId, request.sequenceId, v2Revision, v2XmlPath, request.fcpxml.target);
    const v2VideoPath = join(directory, "render-v2.mp4");
    await assert.rejects(service.render(request.projectId, request.sequenceId, { ...request.render, outputPath: v2VideoPath }, v1Revision), /STALE/);
    const v2Render = await service.render(request.projectId, request.sequenceId, { ...request.render, outputPath: v2VideoPath }, v2Revision);
    assert.equal(v2Render.status, "passed");
    assert.deepEqual(v2Render.requestedRevision, v2Revision);
    assert.deepEqual(v2Xml.provenance.revision, v2Revision);
    assert.notEqual(v2Xml.provenance.destination.projectUid, (executed.fcpxml as any).provenance.destination.projectUid);
    const revisedXml = await readFile(v2XmlPath, "utf8");
    assert.match(revisedXml, /<text><text-style ref="title-style-1">FADE 2<\/text-style><\/text>/);
    assert.match(revisedXml, /<adjust-volume amount="-9dB"/);
    assert.match(revisedXml, /<transition name="Cross Dissolve" offset="4\/5s" duration="1\/5s"/);
    const v2Readback = await new FcpxmlDocumentAdapter(v2XmlPath).readProject();
    const v2Timeline = createTimelineIrFromProjectSnapshot(v2Readback);
    assert.deepEqual(v2Timeline.sequence.transitions, revised.after.timeline.sequence.transitions);
    for (const expectedClip of revised.after.timeline.sequence.occurrences.filter((item) => item.role === "video")) {
      const observedClip = v2Timeline.sequence.occurrences.find((item) => item.id === expectedClip.id)!;
      assert.ok(observedClip);
      assert.deepEqual([observedClip.sourceStartTime, observedClip.startTime, observedClip.durationTime], [expectedClip.sourceStartTime, expectedClip.startTime, expectedClip.durationTime]);
      assert.equal(v2Readback.media.find((item) => item.mediaId === observedClip.mediaId)?.source, resources.find((item) => item.id === expectedClip.mediaId)?.source);
    }
    const oldMusic = toneAmplitude(await readAudioWindow(request.render.outputPath, 0.2), 1760);
    const newMusic = toneAmplitude(await readAudioWindow(v2VideoPath, 0.2), 1760);
    assert.ok(oldMusic > 0.002 && Math.abs(20 * Math.log10(newMusic / oldMusic) - 3) < 0.5, "the revised render must contain the approved 3 dB music increase");
    const centerBrightPixels = (frame: Buffer) => {
      let count = 0;
      for (let y = 50; y < 100; y++) for (let x = 110; x < 210; x++) {
        const offset = (y * 320 + x) * 3;
        if (frame[offset]! > 200 && frame[offset + 1]! > 200 && frame[offset + 2]! > 200) count++;
      }
      return count;
    };
    const beforeTitle = centerBrightPixels(await readVideoFrame(v2VideoPath, 0.7));
    const duringTitle = centerBrightPixels(await readVideoFrame(v2VideoPath, 0.85));
    assert.ok(duringTitle > beforeTitle + 20, "the revised title window must add bright pixels in the title region");
    assert.equal(createHash("sha256").update(await readFile(request.fcpxml.path)).digest("hex"), v1XmlDigest);
    assert.equal(createHash("sha256").update(await readFile(request.render.outputPath)).digest("hex"), v1VideoDigest);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
