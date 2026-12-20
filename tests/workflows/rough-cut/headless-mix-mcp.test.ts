import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FcpxmlDocumentAdapter } from "@framekit/final-cut";
import { HeadlessProjectService } from "@framekit/headless-application";
import { FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegTimelineRenderer } from "../../../adapters/headless/typescript/src/index.js";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, generateSegmentedSource, readVideoFrame, readAudioWindow, assertPixelDominates, countBrightPixels, assertAudioMix, rationalSeconds } from "./headless-mcp-fixtures.js";

test("production rough-cut MCP workflow previews and commits B-A-C video, title, and mixed music", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-issue-517-mvp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live",
    FRAMEKIT_AUTO_CONNECT: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_FCPXML_PATH: join(directory, "missing-project.fcpxml"),
    FRAMEKIT_FINAL_CUT_LIBRARY_UID: "issue-517-disposable-library",
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const sourcePaths = {
      a: join(directory, "source-a.mp4"),
      b: join(directory, "source-b.mp4"),
      c: join(directory, "source-c.mp4"),
      music: join(directory, "music.wav"),
    };
    await generateSegmentedSource(sourcePaths.a, [{ color: "red", duration: 10 }, { color: "green", duration: 12 }], 440);
    await generateSegmentedSource(sourcePaths.b, [{ color: "red", duration: 5 }, { color: "blue", duration: 8 }], 550);
    await generateSegmentedSource(sourcePaths.c, [{ color: "red", duration: 2 }, { color: "yellow", duration: 10 }], 660);
    await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
      "sine=frequency=1760:sample_rate=48000:duration=30", "-c:a", "pcm_s16le", sourcePaths.music,
    ]);
    ({ client, transport } = await connectProductionClient(here, environment));
    const tools = await client.listTools();
    const previewTool = tools.tools.find((tool) => tool.name === "headless.rough-cut.preview");
    assert.ok(previewTool);
    assert.ok((previewTool.inputSchema as any).properties.operations);

    const timeline = emptyTimeline();
    timeline.project.id = "issue-517-mvp-project";
    timeline.project.name = "Issue 517 MVP QA";
    timeline.sequence.id = "issue-517-mvp-sequence";
    timeline.sequence.name = "B-A-C MVP";
    // An empty project may still carry a positive placeholder sequence duration.
    timeline.sequence.durationTime = { value: "1", timescale: "1" };
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const projectId = timeline.project.id;
    const sequenceId = timeline.sequence.id;
    const registrations: Record<string, any> = {};
    let revision = created.timeline.revision;
    for (const [key, sourcePath] of Object.entries(sourcePaths)) {
      const registered = payload(await client.callTool({ name: "headless.media.register", arguments: {
        projectId,
        sourcePath,
        expectedRevision: revision,
      } }));
      registrations[key] = registered.resource;
      revision = registered.project.timeline.revision;
    }
    assert.deepEqual(Object.keys(registrations), ["a", "b", "c", "music"]);
    const registeredProject = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(registeredProject.timeline.resources.map((resource: any) => resource.source), Object.values(sourcePaths));

    const shot = (order: number, key: "a" | "b" | "c", start: number, end: number) => ({
      order,
      sourceIdentity: {
        mediaId: registrations[key].id,
        source: registrations[key].source,
        sourceDigest: registrations[key].sourceDigest,
        mediaKind: "video" as const,
        duration: Number(registrations[key].metadata.durationTime.value) / Number(registrations[key].metadata.durationTime.timescale),
      },
      range: { start, end },
      confidence: 1,
      matchedProperties: [`source:${key}`],
      rationale: `approved source ${key.toUpperCase()} range`,
    });
    const plan = {
      planner: { id: "framekit.issue-517.qa", version: 1 },
      revision,
      query: { query: "MVP order B, A, C with source audio retained" },
      shots: [shot(1, "b", 5, 13), shot(2, "a", 10, 22), shot(3, "c", 2, 12)],
      warnings: [],
    };
    const operations = [
      {
        type: "insert-occurrence",
        occurrence: {
          id: "issue-517-music",
          name: "Issue 517 independent music bed",
          startTime: { value: "0", timescale: "1" },
          durationTime: { value: "30", timescale: "1" },
          sourceStartTime: { value: "0", timescale: "1" },
          track: 1,
          role: "music",
          mediaId: registrations.music.id,
          gainDb: -12,
        },
      },
      {
        type: "add-title",
        title: {
          id: "issue-517-opening-title",
          text: "FrameKit MVP Test",
          startTime: { value: "0", timescale: "1" },
          durationTime: { value: "6", timescale: "1" },
          lane: 1,
        },
      },
    ];
    const outputPath = join(directory, "issue-517-mvp.mp4");
    const fcpxmlPath = environment.FRAMEKIT_FCPXML_PATH!;
    const request = {
      projectId,
      sequenceId,
      plan,
      operations,
      sourceAudioPolicy: "preserve-and-mix",
      render: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      fcpxml: {
        path: fcpxmlPath,
        target: {
          provider: "final-cut",
          libraryUid: "issue-517-disposable-library",
          eventUid: "issue-517-event",
          projectUid: "issue-517-project",
          sequenceUid: "issue-517-sequence",
          materialization: "versioned",
        },
      },
    };
    const unsampledRequest = { ...request, plan: { ...plan, shots: Array.from({ length: 13 }, (_, index) => shot(index + 1, "a", 0, 1)) }, operations: [] };
    const unsampledResult = await client.callTool({ name: "headless.rough-cut.preview", arguments: unsampledRequest });
    assert.notEqual(unsampledResult.isError, true);
    const unsampled = payload(unsampledResult);
    assert.match(unsampled.planDigest, /^[a-f0-9]{64}$/);
    assert.equal(unsampled.storyboard, undefined);
    assert.match(unsampled.storyboardUnavailable, /HEADLESS_STORYBOARD_LIMIT/);
    assert.equal((unsampledResult.content as Array<{ type: string }>).some((item) => item.type === "image"), false);
    const previewResult = await client.callTool({ name: "headless.rough-cut.preview", arguments: request });
    let preview = payload(previewResult);
    const storyboardImage = (previewResult.content as Array<{ type: string; data?: string; mimeType?: string }>).find((item) => item.type === "image");
    assert.equal(storyboardImage?.mimeType, "image/png");
    assert.ok(Buffer.from(storyboardImage!.data!, "base64").length > 100);
    assert.equal(preview.storyboard.samples.filter((sample: any) => sample.kind === "shot").length, 3);
    assert.equal(preview.storyboard.samples.filter((sample: any) => sample.kind === "title").length, 1);
    assert.equal(preview.storyboard.planDigest, preview.planDigest);
    assert.equal(preview.storyboard.titleFontDigest, preview.titleFont.digest);
    assert.deepEqual(preview.storyboard.revision, preview.after.timeline.revision);
    assert.deepEqual(preview.storyboard.samples.map((sample: any) => [sample.kind, sample.mediaId]), [
      ["shot", registrations.b.id], ["title", registrations.b.id], ["shot", registrations.a.id], ["shot", registrations.c.id],
    ]);
    const sheetPath = join(directory, "preview.png");
    await writeFile(sheetPath, Buffer.from(storyboardImage!.data!, "base64"));
    const tile = async (x: number, y: number) => {
      const { stdout } = await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", sheetPath, "-vf", `crop=640:360:${x}:${y},scale=320:180`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer", maxBuffer: 320 * 180 * 3 + 1024 });
      return stdout as unknown as Buffer;
    };
    assertPixelDominates(await tile(0, 0), "blue");
    assert.ok(countBrightPixels(await tile(640, 0)) > 100, "title midpoint is visible on the storyboard");
    assertPixelDominates(await tile(1280, 0), "green");
    assertPixelDominates(await tile(0, 360), "yellow");
    assert.equal(preview.before.timeline.sequence.occurrences.length, 0);
    assert.equal(preview.before.timeline.revision.sequence, revision.sequence);
    assert.deepEqual(preview.after.timeline.sequence.occurrences.filter((occurrence: any) => occurrence.track === 0).map((occurrence: any) => [
      occurrence.mediaId, rationalSeconds(occurrence.startTime), rationalSeconds(occurrence.sourceStartTime), rationalSeconds(occurrence.durationTime),
    ]), [
      [registrations.b.id, 0, 5, 8],
      [registrations.a.id, 8, 10, 12],
      [registrations.c.id, 20, 2, 10],
    ]);
    const musicOccurrence = preview.after.timeline.sequence.occurrences.find((occurrence: any) => occurrence.id === "issue-517-music");
    assert.deepEqual([musicOccurrence.mediaId, rationalSeconds(musicOccurrence.startTime), rationalSeconds(musicOccurrence.sourceStartTime), rationalSeconds(musicOccurrence.durationTime)], [registrations.music.id, 0, 0, 30]);
    assert.deepEqual(preview.after.timeline.sequence.titles?.map((title: any) => [title.text, rationalSeconds(title.startTime), rationalSeconds(title.durationTime)]), [["FrameKit MVP Test", 0, 6]]);
    assert.equal(musicOccurrence.track, 1);
    assert.equal(musicOccurrence.gainDb, -12);
    assert.equal(preview.outputIntent.sourceAudioPolicy, "preserve-and-mix");
    assert.deepEqual(preview.diff.operations, preview.command.operations);
    assert.ok((preview.fcpxml as any).coverage.exact.includes("editable-titles"));
    assert.ok((preview.fcpxml as any).coverage.exact.includes("connected-elements"));
    assert.ok((preview.fcpxml as any).coverage.exact.includes("gain"));
    assert.equal(preview.fcpxml.provenance.revision.id, preview.after.timeline.revision.id);
    await assert.rejects(stat(outputPath), { code: "ENOENT" });
    await assert.rejects(stat(fcpxmlPath), { code: "ENOENT" });

    const rejected = await client.callTool({ name: "headless.rough-cut.execute", arguments: {
      ...request, approved: false, planDigest: preview.planDigest,
    } });
    assert.equal(rejected.isError, true);
    const changed = await client.callTool({ name: "headless.rough-cut.execute", arguments: {
      ...request,
      operations: operations.map((operation, index) => index === 0
        ? { ...operation, occurrence: { ...operation.occurrence, gainDb: -6 } }
        : operation),
      approved: true,
      planDigest: preview.planDigest,
    } });
    assert.equal(changed.isError, true);
    assert.match(toolErrorText(changed), /HEADLESS_ROUGH_CUT_PLAN_MISMATCH/);
    const redirected = await client.callTool({ name: "headless.rough-cut.execute", arguments: {
      ...request,
      fcpxml: { ...request.fcpxml, path: join(directory, "unreviewed-output.fcpxml") },
      approved: true,
      planDigest: preview.planDigest,
    } });
    assert.equal(redirected.isError, true);
    assert.match(toolErrorText(redirected), /HEADLESS_ROUGH_CUT_PLAN_MISMATCH/);
    const unchanged = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.equal(unchanged.timeline.revision.id, revision.id);
    assert.equal(unchanged.timeline.sequence.occurrences.length, 0);

    // Revise the title after seeing the contact sheet, then preview again.
    const originalDigest = preview.planDigest;
    const revisedRequest = { ...request, operations: operations.map((operation) => operation.type === "add-title"
      ? { ...operation, title: { ...operation.title!, text: "Revised title" } }
      : operation) };
    const revisedResult = await client.callTool({ name: "headless.rough-cut.preview", arguments: revisedRequest });
    preview = payload(revisedResult);
    const revisedImage = (revisedResult.content as Array<{ type: string; data?: string }>).find((item) => item.type === "image");
    assert.notEqual(revisedImage?.data, storyboardImage?.data);
    assert.notEqual(preview.planDigest, originalDigest);
    const stale = await client.callTool({ name: "headless.rough-cut.execute", arguments: { ...revisedRequest, approved: true, planDigest: originalDigest } });
    assert.equal(stale.isError, true);
    assert.match(toolErrorText(stale), /HEADLESS_ROUGH_CUT_PLAN_MISMATCH/);

    const executed = payload(await client.callTool({ name: "headless.rough-cut.execute", arguments: {
      ...revisedRequest, approved: true, planDigest: preview.planDigest,
    } }));
    assert.equal(executed.committed, true);
    assert.equal(executed.render.status, "passed");
    assert.equal((executed.fcpxmlArtifact as any).verified, true);
    const nativeReadiness = payload(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: {},
    }));
    assert.equal(nativeReadiness.status, "blocked", "Phase B stays blocked without native handoff readiness");
    assert.ok(nativeReadiness.reasons.length > 0, "the readiness blocker is retained in the #517 acceptance evidence");
    assert.equal(nativeReadiness.createdTarget, undefined, "FCPXML UIDs are not native target identities");
    assert.equal(executed.render.outcome.render.projectRevision.id, executed.after.timeline.revision.id);
    assert.equal((executed.fcpxml as any).provenance.revision.id, executed.after.timeline.revision.id);
    assert.equal((await stat(outputPath)).isFile(), true);
    assert.equal((await stat(fcpxmlPath)).isFile(), true);

    const publishPreview = payload(await client.callTool({
      name: "artifact.publish.preview",
      arguments: {
        artifactPath: fcpxmlPath,
        headlessExecutionId: executed.executionId,
        targetLibraryPath: join(directory, "Approved Headless Publish.fcpbundle"),
      },
    }));
    assert.equal(publishPreview.sourceTransactionId, `headless-rough-cut:${executed.executionId}`);
    assert.equal(publishPreview.sourceProof.planDigest, preview.planDigest);
    assert.equal(publishPreview.sourceProof.renderId, executed.render.renderId);
    const renderBytes = await readFile(outputPath);
    assert.deepEqual(publishPreview.sourceProof.renderArtifact, {
      path: outputPath, digest: createHash("sha256").update(renderBytes).digest("hex"), bytes: renderBytes.length,
    });
    assert.equal(publishPreview.sourceProof.destination.projectUid, (executed.fcpxml as any).destination.projectUid);
    assert.equal(publishPreview.sourceProof.destination.sequenceUid, (executed.fcpxml as any).destination.sequenceUid);
    const approvedMediaDigests = Object.values(registrations)
      .map((resource: any) => ({ source: resource.source, sha256: resource.sourceDigest }))
      .sort((left: any, right: any) => left.source.localeCompare(right.source));
    assert.deepEqual(publishPreview.sourceProof.sourceMediaDigests, approvedMediaDigests);
    assert.equal("targetBinding" in publishPreview, false);
    const publishBlocked = payload(await client.callTool({
      name: "artifact.publish.execute",
      arguments: { jobId: publishPreview.jobId, confirm: true },
    }));
    assert.equal(publishBlocked.state, "awaiting-final-cut");

    const outputMetadata = await new FfmpegMediaMetadataProbe().probe(outputPath);
    assert.equal(rationalSeconds(outputMetadata.durationTime), 30);
    assert.ok(outputMetadata.streams.some((stream: any) => stream.kind === "video"));
    assert.ok(outputMetadata.streams.some((stream: any) => stream.kind === "audio"));
    assertPixelDominates(await readVideoFrame(outputPath, 2), "blue");
    assertPixelDominates(await readVideoFrame(outputPath, 10), "green");
    assertPixelDominates(await readVideoFrame(outputPath, 22), "yellow");
    assert.ok(countBrightPixels(await readVideoFrame(outputPath, 2)) > 100, "the opening title is visible during its range");
    assert.equal(countBrightPixels(await readVideoFrame(outputPath, 7)), 0, "the title ends after six seconds");
    assertAudioMix(await readAudioWindow(outputPath, 2), 550);
    assertAudioMix(await readAudioWindow(outputPath, 10), 440);
    assertAudioMix(await readAudioWindow(outputPath, 22), 660);

    const xml = await readFile(fcpxmlPath, "utf8");
    const finalCutDtd = "/Applications/Final Cut Pro.app/Contents/Frameworks/Interchange.framework/Versions/A/Resources/FCPXMLv1_11.dtd";
    if (existsSync(finalCutDtd)) {
      await execFileAsync("xmllint", ["--noout", "--dtdvalid", pathToFileURL(finalCutDtd).href, fcpxmlPath]);
    }
    assert.match(xml, /<text><text-style ref="title-style-1">Revised title<\/text-style><\/text>/);
    assert.match(xml, /<asset-clip [^>]*duration="30s"[^>]*lane="1"[^>]*audioRole="music"/);
    assert.match(xml, /<md key="com\.framekit\.id" value="issue-517-music" \/>/);
    assert.match(xml, /<adjust-volume amount="-12dB" \/>/);
    assert.equal((xml.match(/hasAudio="1"/g) ?? []).length, 4);
    assert.match(xml, /issue-517-b|source-b\.mp4/);
    assert.match(xml, /issue-517-a|source-a\.mp4/);
    assert.match(xml, /issue-517-c|source-c\.mp4/);
    const fcpxmlReadback = await new FcpxmlDocumentAdapter(fcpxmlPath).readProject();
    const sourceFor = (mediaId: string | undefined) => fcpxmlReadback.media.find((media) => media.mediaId === mediaId)?.source;
    assert.deepEqual(fcpxmlReadback.timeline.clips.map((clip) => [
      sourceFor(clip.mediaId), clip.start, clip.sourceStart, clip.duration, clip.track, clip.role,
    ]), [
      [sourcePaths.b, 0, 5, 8, 0, undefined],
      [sourcePaths.music, 0, 0, 30, 1, "music"],
      [sourcePaths.a, 8, 10, 12, 0, undefined],
      [sourcePaths.c, 20, 2, 10, 0, undefined],
    ]);
    assert.deepEqual(fcpxmlReadback.timeline.storyElements.filter((element) => element.kind === "title").map(({ text, start, duration, lane }) => [text, start, duration, lane]), [["Revised title", 0, 6, 1]]);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("production stdio MCP persists and reopens the headless project and render record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-mcp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live",
    FRAMEKIT_AUTO_CONNECT: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_FCPXML_PATH: join(directory, "missing-project.fcpxml"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    ({ client, transport } = await connectProductionClient(here, environment));

    const listedTools = await client.listTools();
    assert.ok(listedTools.tools.some((tool) => tool.name === "headless.project.create"));
    assert.ok(listedTools.tools.some((tool) => tool.name === "headless.render.inspect"));
    assert.ok(listedTools.tools.some((tool) => tool.name === "headless.render.reverify"));
    assert.match(client.getInstructions() ?? "", /headless Framekit-owned project/i);

    const supportedRoute = payload(await client.callTool({ name: "editing.route", arguments: {
      operation: "timeline.edit",
      editType: "rename-occurrence",
    } }));
    assert.equal(supportedRoute.status, "headless-selected");
    assert.equal(supportedRoute.selectedPath, "headless");
    assert.deepEqual(supportedRoute.requiredCapabilities, ["headless.timeline.edit.rename-occurrence"]);

    for (const editType of ["reduce-noise", "set-color-correction", "ripple-delete"]) {
      const unsupportedRoute = payload(await client.callTool({ name: "editing.route", arguments: {
        operation: "timeline.edit",
        editType,
      } }));
      assert.equal(unsupportedRoute.status, "unavailable");
      assert.equal(unsupportedRoute.selectedPath, "none");
      assert.equal(unsupportedRoute.reason.code, "HEADLESS_UNAVAILABLE");
      assert.equal(unsupportedRoute.reason.unavailable.capability, `headless.timeline.edit.${editType}`);
    }

    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    assert.equal(created.timeline.project.id, "mcp-headless-project");
    const listed = payload(await client.callTool({ name: "headless.project.list", arguments: {} }));
    assert.equal(listed[0].projectId, "mcp-headless-project");

    const red = payload(await client.callTool({ name: "headless.media.register", arguments: {
      projectId: "mcp-headless-project",
      sourcePath: join(directory, "fixture-red-440hz.mp4"),
      expectedRevision: created.timeline.revision,
    } }));
    const blue = payload(await client.callTool({ name: "headless.media.register", arguments: {
      projectId: "mcp-headless-project",
      sourcePath: join(directory, "fixture-blue-880hz.mp4"),
      expectedRevision: red.project.timeline.revision,
    } }));
    const redResource = red.resource;
    const blueResource = blue.resource;
    const firstPreview = payload(await client.callTool({ name: "headless.edit.preview", arguments: {
      projectId: "mcp-headless-project",
      sequenceId: "mcp-headless-sequence",
      expectedRevision: blue.project.timeline.revision,
      operations: [{ type: "insert-occurrence", placement: "append", occurrence: occurrence("occurrence-red", redResource.id) }],
    } }));
    assert.equal(firstPreview.before.timeline.sequence.occurrences.length, 0);
    const first = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId: "mcp-headless-project",
      sequenceId: "mcp-headless-sequence",
      expectedRevision: blue.project.timeline.revision,
      operations: [{ type: "insert-occurrence", placement: "append", occurrence: occurrence("occurrence-red", redResource.id) }],
    } }));
    const second = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId: "mcp-headless-project",
      sequenceId: "mcp-headless-sequence",
      expectedRevision: first.after.timeline.revision,
      operations: [{ type: "insert-occurrence", placement: "append", occurrence: { ...occurrence("occurrence-blue", blueResource.id), sourceStartTime: { value: "1", timescale: "4" } } }],
    } }));
    const selectedFont = new FfmpegTimelineRenderer({ env: environment }).inspectTitleFont(["OPEN"]);
    assert.ok(selectedFont);
    const finished = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId: "mcp-headless-project",
      sequenceId: "mcp-headless-sequence",
      expectedRevision: second.after.timeline.revision,
      operations: [
        { type: "set-gain", occurrenceId: "occurrence-red", gainDb: 6 },
        { type: "set-transform", occurrenceId: "occurrence-red", transform: { scaleX: 1.25, scaleY: 1.25 } },
        { type: "add-title", title: { id: "title-opening", text: "OPEN", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "2" }, lane: 1, font: selectedFont } },
        { type: "add-transition", transition: { id: "transition-red-blue", kind: "cross-dissolve", beforeOccurrenceId: "occurrence-red", afterOccurrenceId: "occurrence-blue", durationTime: { value: "1", timescale: "4" } } },
      ],
    } }));
    const render = payload(await client.callTool({ name: "headless.render", arguments: {
      projectId: "mcp-headless-project",
      sequenceId: "mcp-headless-sequence",
      expectedRevision: finished.after.timeline.revision,
      parameters: { outputPath: join(directory, "mcp-final.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
    } }));
    assert.equal(render.status, "passed");
    assert.equal(render.outcome.verification.status, "passed");
    for (const [outputPath, code] of [[join(directory, "mcp-final.mp4"), "HEADLESS_RENDER_OUTPUT_EXISTS"], [join(directory, "missing", "output.mp4"), "HEADLESS_RENDER_OUTPUT_INVALID"]]) {
      const failed = await client.callTool({ name: "headless.render", arguments: {
        projectId: "mcp-headless-project", sequenceId: "mcp-headless-sequence", expectedRevision: finished.after.timeline.revision,
        parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      } });
      assert.equal(failed.isError, true);
      const record = JSON.parse(toolErrorText(failed));
      assert.equal(record.outcome.error.code, code);
      const inspectedFailure = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: record.renderId } }));
      assert.equal(inspectedFailure.status, "failed");
      assert.equal(inspectedFailure.outcome.error.code, code);
    }
    const inspected = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: render.renderId } }));
    assert.equal(inspected.status, "passed");
    assert.equal(inspected.outcome.render.projectRevision.id, finished.after.timeline.revision.id);
    await client.close();
    await transport.close();
    client = undefined;
    transport = undefined;

    ({ client, transport } = await connectProductionClient(here, environment));
    const reopened = payload(await client.callTool({ name: "headless.project.open", arguments: { projectId: "mcp-headless-project" } }));
    assert.equal(reopened.timeline.revision.id, finished.after.timeline.revision.id);
    const reopenedRender = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: render.renderId } }));
    assert.equal(reopenedRender.status, "passed");
    assert.equal(reopenedRender.outcome.render.projectRevision.id, finished.after.timeline.revision.id);
    const missingRenderId = "render-00000000-0000-4000-8000-000000000000";
    const missing = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: missingRenderId } }));
    assert.equal(missing.status, "unavailable");
    assert.equal((await client.callTool({ name: "headless.render.inspect", arguments: { renderId: missingRenderId } })).isError, true);
    const invalid = await client.callTool({ name: "headless.render.reverify", arguments: { renderId: "invalid" } });
    assert.equal(invalid.isError, true);
    assert.match(toolErrorText(invalid), /HEADLESS_RENDER_INVALID/);
    const reverified = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: render.renderId } }));
    assert.equal(reverified.status, "verified");
    assert.equal(reverified.observation.fileDigest, render.outcome.verification.artifact.fileDigest);
    const frames = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, times: [0.25, 0.75] } });
    const frameMetadata = payload(frames);
    assert.equal(frameMetadata.renderId, render.renderId);
    assert.equal(frameMetadata.artifactDigest, reverified.observation.fileDigest);
    assert.deepEqual(frameMetadata.samples.map((item: any) => item.requestedSeconds), [0.25, 0.75]);
    const images = (frames.content as Array<any>).filter((item) => item.type === "image");
    assert.equal(images.length, 2);
    assert.ok(images.every((image) => image.mimeType === "image/png" && Buffer.from(image.data, "base64").subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))));
    const titleFrames = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, titleOffset: 0 } });
    const titleMetadata = payload(titleFrames);
    assert.equal(titleMetadata.totalTitles, 1);
    assert.equal(titleMetadata.hasMore, false);
    assert.equal(titleMetadata.samples[0].titleId, "title-opening");
    assert.equal(titleMetadata.samples[0].requestedSeconds, 0.25);
    assert.equal(titleMetadata.samples[0].startSeconds, 0);
    assert.equal(titleMetadata.samples[0].endSeconds, 0.5);
    assert.deepEqual(titleMetadata.revision, finished.after.timeline.revision);
    assert.equal((titleFrames.content as Array<any>).filter((item) => item.type === "image").length, 1);
    for (const [titlePhase, expected] of [["early", 0.05], ["late", 0.45]] as const) {
      const result = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, titleOffset: 0, titlePhase } });
      assert.equal(result.isError, undefined);
      const sample: { titlePhase: string; requestedSeconds: number } = payload(result).samples[0];
      assert.equal(sample.titlePhase, titlePhase);
      assert.ok(Math.abs(sample.requestedSeconds - expected) < 1e-9);
    }
    const invalidPhase = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, times: [0.25], titlePhase: "early" } });
    assert.equal(invalidPhase.isError, true);
    const mixedSelection = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, times: [0.25], titleOffset: 0 } });
    assert.equal(mixedSelection.isError, true);
    for (const selection of [{ titleOffset: 1 }, { times: [] }, { times: Array(13).fill(0.1) }, {}]) {
      const rejected = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, ...selection } });
      assert.equal(rejected.isError, true);
      assert.equal((rejected.content as Array<any>).some((item) => item.type === "image"), false);
    }
    const outOfRange = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, times: [999] } });
    assert.equal(outOfRange.isError, true);
    assert.equal((outOfRange.content as Array<any>).some((item) => item.type === "image"), false);
    const recordPath = join(directory, "state", "projects", `${render.renderId}.json`);
    const originalRecord = await readFile(recordPath, "utf8");
    await writeFile(recordPath, JSON.stringify({ ...render, projectId: "different-project" }));
    const mismatched = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: render.renderId } }));
    assert.equal(mismatched.status, "unavailable");
    await writeFile(recordPath, originalRecord);
    const realVerifier = new FfmpegRenderVerifier();
    const racingService = new HeadlessProjectService({ directory: join(directory, "state", "projects"), verifier: {
      verify: async (plan, providerResult) => {
        const result = await realVerifier.verify(plan, providerResult);
        await writeFile(recordPath, JSON.stringify({ ...render, createdAt: "changed" }));
        return result;
      },
    } });
    assert.equal((await racingService.reverifyRender(render.renderId)).status, "unavailable");
    await writeFile(recordPath, originalRecord);
    const outputPath = join(directory, "mcp-final.mp4");
    const intactOutput = await readFile(outputPath);
    const racingFrames = new HeadlessProjectService({ directory: join(directory, "state", "projects"), verifier: realVerifier, renderFrames: {
      extract: async () => { await writeFile(outputPath, Buffer.concat([intactOutput, Buffer.from([0])])); return [{ mimeType: "image/png" as const, data: "" }]; },
    } });
    await assert.rejects(racingFrames.renderFrames(render.renderId, { times: [0.25] }), /HEADLESS_RENDER_FRAMES_UNAVAILABLE/);
    await writeFile(outputPath, intactOutput);
    await writeFile(outputPath, Buffer.concat([intactOutput, Buffer.from([0])]));
    const changedFrames = await client.callTool({ name: "headless.render.frames", arguments: { renderId: render.renderId, times: [0.25] } });
    assert.equal(changedFrames.isError, true);
    assert.equal((changedFrames.content as Array<any>).some((item) => item.type === "image"), false);
    const changed = payload(await client.callTool({ name: "headless.render.reverify", arguments: { renderId: render.renderId } }));
    assert.equal(changed.status, "unavailable");
    assert.equal(changed.observation, undefined);
    const historic = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: render.renderId } }));
    assert.equal(historic.status, "passed", "inspection remains historical");
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
