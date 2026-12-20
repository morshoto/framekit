import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chmod, mkdir, readFile, mkdtemp, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FcpxmlDocumentAdapter } from "@framekit/final-cut";
import { externalEditOperations } from "@framekit/headless-application";
import { FfmpegMediaMetadataProbe } from "../../../adapters/headless/typescript/src/index.js";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, makeHeadlessSpeechAnalyzer, generateSegmentedSource } from "./headless-mcp-fixtures.js";

test("external edit JSON previews registered clips, a title and music without mutation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-json-edit-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"), FRAMEKIT_RENDER_FONT: join(directory, "font.otf"),
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    await writeFile(environment.FRAMEKIT_RENDER_FONT!, Buffer.from(await readFile(join(process.cwd(), "tests/fixtures/fonts/noto-sans-jp-test.otf.base64"), "utf8"), "base64"));
    const calls = join(directory, "native-calls.log");
    const sentinelBin = join(directory, "sentinel-bin");
    await mkdir(sentinelBin);
    for (const command of ["osascript", "swift", "open", "pluginkit"]) {
      const script = join(sentinelBin, command);
      await writeFile(script, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(`${command}\n`)}); process.exit(77);\n`);
      await chmod(script, 0o755);
    }
    environment.PATH = `${sentinelBin}:${process.env.PATH ?? ""}`;
    const reservationPath = join(directory, "state", "canonical-recovery", "pending.json");
    const reservation = JSON.stringify({ version: 2, kind: "native-operation", owner: "00000000-0000-4000-8000-000000000001", operation: "native.searchmedia" }) + "\n";
    await mkdir(dirname(reservationPath), { recursive: true });
    await writeFile(reservationPath, reservation);
    const video = join(directory, "a", "same.mp4");
    const video2 = join(directory, "b", "same.mp4");
    await mkdir(dirname(video), { recursive: true });
    await mkdir(dirname(video2), { recursive: true });
    const music = join(directory, "music.wav");
    await generateSegmentedSource(video, [{ color: "red", duration: 3 }], 440);
    await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=blue:s=320x180:r=24:d=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libx264", "-threads", "1", "-c:a", "aac", video2]);
    const sourcePaths = [video, video2, music];
    await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=880:duration=3", "-c:a", "pcm_s16le", music]);
    ({ client, transport } = await connectProductionClient(here, environment));
    const timeline = emptyTimeline();
    const initial = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const projectId = timeline.project.id;
    const a = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: video, expectedRevision: initial.timeline.revision } }));
    const a2 = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: video2, expectedRevision: a.project.timeline.revision } }));
    const b = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: music, expectedRevision: a2.project.timeline.revision } }));
    assert.notEqual(a.resource.id, a2.resource.id);
    {
      // A caller-created project must not forge audio stream metadata for a silent video.
      const silentVideo = join(directory, "silent.mp4");
      await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=2", "-c:v", "libx264", "-threads", "1", silentVideo]);
      const silentTimeline = emptyTimeline();
      silentTimeline.project.id = "silent-role-source";
      const silentCreated = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: silentTimeline } }));
      const silentRegistered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: silentTimeline.project.id, sourcePath: silentVideo, expectedRevision: silentCreated.timeline.revision } }));
      const forgedTimeline = structuredClone(silentRegistered.project.timeline);
      forgedTimeline.project.id = "forged-dialogue-source";
      forgedTimeline.resources[0].metadata.streams.push(structuredClone(a.resource.metadata.streams.find((item: any) => item.kind === "audio")));
      const forged = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: forgedTimeline } }));
      const forgedArgs = { projectId: forgedTimeline.project.id, sequenceId: forgedTimeline.sequence.id, expectedRevision: forged.timeline.revision, edit: { schemaVersion: 1, clips: [{ id: "clip", mediaId: silentRegistered.resource.id, sourceStartTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, nativeAudioRole: "dialogue" }] } };
      for (const tool of ["headless.edit-json.preview", "headless.edit-json.execute"]) {
        const result = await client.callTool({ name: tool, arguments: { ...forgedArgs, ...(tool.endsWith("execute") ? { approved: true, planDigest: "0".repeat(64) } : {}) } });
        assert.equal(result.isError, true, `${tool} must re-probe source audio streams`);
        assert.match(toolErrorText(result), /MEDIA_METADATA_CHANGED/);
      }
      assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: forgedTimeline.project.id } })).timeline, forged.timeline);
      const existing = structuredClone(forgedTimeline);
      existing.project.id = "forged-existing-dialogue";
      existing.sequence.occurrences = [{ ...occurrence("clip", silentRegistered.resource.id), nativeAudioRole: "dialogue" }];
      existing.sequence.durationTime = { value: "1", timescale: "1" };
      const createdExisting = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: existing } }));
      const xmlPath = join(directory, "forged-dialogue.fcpxml");
      const exported = await client.callTool({ name: "headless.fcpxml.export", arguments: { projectId: existing.project.id, sequenceId: existing.sequence.id, expectedRevision: createdExisting.timeline.revision, outputPath: xmlPath, target: { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence", materialization: "versioned" } } });
      assert.equal(exported.isError, true);
      assert.match(toolErrorText(exported), /MEDIA_METADATA_CHANGED/);
      assert.equal(existsSync(xmlPath), false);
      const renderPath = join(directory, "forged-dialogue.mp4");
      const rendered = await client.callTool({ name: "headless.render", arguments: { projectId: existing.project.id, sequenceId: existing.sequence.id, expectedRevision: createdExisting.timeline.revision, parameters: { outputPath: renderPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
      assert.equal(rendered.isError, true);
      assert.match(toolErrorText(rendered), /MEDIA_METADATA_CHANGED/);
      assert.equal(existsSync(renderPath), false);
    }
    const probeScript = join(directory, "probe-fixture.mjs");
    const mockProbe = async (startPts: number, formatStart: string) => {
      const response = { streams: [{ codec_type: "video", width: 320, height: 180, r_frame_rate: "30/1", time_base: "1/90000", start_pts: startPts, duration_ts: 90000 }], format: { duration: "3.000000", start_time: formatStart } };
      await writeFile(probeScript, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(response))});\n`);
      await chmod(probeScript, 0o755);
      return (await new FfmpegMediaMetadataProbe({ ffprobePath: probeScript }).probe(video)).streams[0]!.sourceRange;
    };
    assert.deepEqual(await mockProbe(6000, "0.066667"), { start: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" } });
    assert.deepEqual(await mockProbe(6000, "0.066666"), { start: { value: "1", timescale: "1500000" }, duration: { value: "1", timescale: "1" } });
    assert.equal(await mockProbe(6000, "0.066668"), undefined);
    assert.deepEqual(await mockProbe(9000, "0.000000"), { start: { value: "1", timescale: "10" }, duration: { value: "1", timescale: "1" } });
    const sourceDigests = await Promise.all(sourcePaths.map(async (path) => createHash("sha256").update(await readFile(path)).digest("hex")));
    const seconds = (n: number) => ({ value: String(n), timescale: "1" });
    const edit = { schemaVersion: 1 as const, clips: [
      { id: "clip-a", mediaId: a.resource.id, sourceStartTime: seconds(0), durationTime: seconds(1), nativeAudioRole: "dialogue" },
      { id: "clip-b", mediaId: a2.resource.id, sourceStartTime: seconds(0), durationTime: seconds(1) },
    ], title: { id: "title", text: "A日", startTime: seconds(0), durationTime: seconds(1) },
    music: { id: "music", mediaId: b.resource.id, sourceStartTime: seconds(0), startTime: seconds(0), durationTime: seconds(2), gainDb: -12 } };
    for (const [variant, withTitle, withMusic] of [["clips", false, false], ["title", true, false], ["music", false, true]] as const) {
      const newTimeline = emptyTimeline();
      newTimeline.project.id = `partial-${variant}`;
      newTimeline.sequence.id = `sequence-${variant}`;
      const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: newTimeline } }));
      const registeredVideo = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: newTimeline.project.id, sourcePath: video, expectedRevision: created.timeline.revision } }));
      const registeredAudio = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: newTimeline.project.id, sourcePath: music, expectedRevision: registeredVideo.project.timeline.revision } }));
      const partialEdit = { schemaVersion: 1, clips: [{ ...edit.clips[0], mediaId: registeredVideo.resource.id }],
        ...(withTitle ? { title: edit.title } : {}), ...(withMusic ? { music: { ...edit.music, mediaId: registeredAudio.resource.id, durationTime: seconds(1) } } : {}) };
      const args = { projectId: newTimeline.project.id, sequenceId: newTimeline.sequence.id, expectedRevision: registeredAudio.project.timeline.revision, edit: partialEdit };
      const before = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: newTimeline.project.id } }));
      const partialPreview = payload(await client.callTool({ name: "headless.edit-json.preview", arguments: args }));
      assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: newTimeline.project.id } })).timeline, before.timeline);
      const partialExecuted = payload(await client.callTool({ name: "headless.edit-json.execute", arguments: { ...args, approved: true, planDigest: partialPreview.planDigest } }));
      assert.equal(partialExecuted.after.timeline.sequence.titles.length, Number(withTitle));
      assert.equal(partialExecuted.after.timeline.sequence.occurrences.filter((item: any) => item.role === "music").length, Number(withMusic));
      if (variant === "music") {
        const musicExport = payload(await client.callTool({ name: "headless.fcpxml.export", arguments: { projectId: newTimeline.project.id, sequenceId: newTimeline.sequence.id, expectedRevision: partialExecuted.after.timeline.revision, outputPath: join(directory, "bounded-music.fcpxml"), target: { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "music", sequenceUid: "sequence", materialization: "versioned" } } }));
        assert.equal(musicExport.artifact.verified, true, "bounded WAV must remain exportable");
      }
      if (variant === "clips") {
        const revision = partialExecuted.after.timeline.revision;
        const rendered = payload(await client.callTool({ name: "headless.render", arguments: { projectId: newTimeline.project.id, sequenceId: newTimeline.sequence.id, expectedRevision: revision, parameters: { outputPath: join(directory, "clips-only.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
        assert.equal(rendered.status, "passed");
        const exported = payload(await client.callTool({ name: "headless.fcpxml.export", arguments: { projectId: newTimeline.project.id, sequenceId: newTimeline.sequence.id, expectedRevision: revision, outputPath: join(directory, "clips-only.fcpxml"), target: { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "partial", sequenceUid: "sequence", materialization: "versioned" } } }));
        assert.equal(exported.artifact.verified, true);
      }
    }
    const shiftedTimeline = structuredClone(b.project.timeline);
    const shiftedStream = shiftedTimeline.resources.find((item: any) => item.id === a.resource.id).metadata.streams.find((item: any) => item.kind === "video");
    shiftedStream.sourceRange.start = { value: "1", timescale: "100" };
    const shiftedEdit = { ...edit, clips: [{ ...edit.clips[0], sourceStartTime: { value: "1", timescale: "30" } }] };
    assert.throws(() => externalEditOperations(shiftedEdit, shiftedTimeline, shiftedTimeline.revision), /source frame grid/);
    shiftedStream.sourceRange.start = { value: "1", timescale: "30" };
    assert.doesNotThrow(() => externalEditOperations(shiftedEdit, shiftedTimeline, shiftedTimeline.revision));
    // WAV audio has no ffprobe start fields, but its single stream has exact sample bounds.
    const wavStream = b.resource.metadata.streams.find((stream: any) => stream.kind === "audio");
    assert.deepEqual(wavStream.sourceRange, { start: seconds(0), duration: seconds(3) });
    const boundedMusic = structuredClone(b.project.timeline);
    const boundedStream = boundedMusic.resources.find((item: any) => item.id === b.resource.id).metadata.streams.find((stream: any) => stream.kind === "audio");
    boundedStream.sourceRange = { start: seconds(1), duration: seconds(1) };
    assert.throws(() => externalEditOperations(edit, boundedMusic, boundedMusic.revision), /range exceeds audio stream bounds/);
    assert.throws(() => externalEditOperations({ ...edit, music: { ...edit.music, sourceStartTime: seconds(1) } }, boundedMusic, boundedMusic.revision), /range exceeds audio stream bounds/);
    assert.doesNotThrow(() => externalEditOperations({ ...edit, music: { ...edit.music, sourceStartTime: seconds(1), durationTime: seconds(1) } }, boundedMusic, boundedMusic.revision));
    // A subtitle can extend the container beyond the selected audio stream.
    const subtitle = join(directory, "later.srt");
    const shortMusic = join(directory, "short-music.mka");
    await writeFile(subtitle, "1\n00:00:02,000 --> 00:00:03,000\ntext\n");
    await execFileAsync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=48000", "-i", subtitle, "-map", "0:a", "-map", "1:s", "-c:a", "pcm_s16le", "-c:s", "srt", shortMusic]);
    const shortTimeline = emptyTimeline();
    shortTimeline.project.id = "short-music";
    shortTimeline.sequence.id = "short-music-sequence";
    const shortCreated = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: shortTimeline } }));
    const shortVideo = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: shortTimeline.project.id, sourcePath: video, expectedRevision: shortCreated.timeline.revision } }));
    const shortAudio = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: shortTimeline.project.id, sourcePath: shortMusic, expectedRevision: shortVideo.project.timeline.revision } }));
    const shortEdit = { ...edit, clips: [{ ...edit.clips[0], mediaId: shortVideo.resource.id }, { ...edit.clips[1], mediaId: shortVideo.resource.id }], title: undefined,
      music: { ...edit.music, mediaId: shortAudio.resource.id } };
    const shortArgs = { projectId: shortTimeline.project.id, sequenceId: shortTimeline.sequence.id, expectedRevision: shortAudio.project.timeline.revision, edit: shortEdit };
    const genericOperations = [
      ...shortEdit.clips.map((clip) => ({ type: "insert-occurrence", placement: "append", occurrence: { ...clip, name: clip.id, startTime: seconds(0), track: 0, role: "video" } })),
      { type: "insert-occurrence", occurrence: { ...shortEdit.music, name: shortEdit.music.id, track: 1, role: "music" } },
    ];
    const genericPreview = await client.callTool({ name: "headless.edit.preview", arguments: { projectId: shortTimeline.project.id, sequenceId: shortTimeline.sequence.id, expectedRevision: shortAudio.project.timeline.revision, operations: genericOperations } });
    assert.equal(genericPreview.isError, true, "general editing must also reject unverifiable music bounds");
    assert.match(toolErrorText(genericPreview), /audio stream bounds/);
    const genericAudioOperations = genericOperations.map((operation, index) => index === 2 ? { ...operation, occurrence: { ...operation.occurrence, role: "audio" } } : operation);
    const genericAudioPreview = await client.callTool({ name: "headless.edit.preview", arguments: { projectId: shortTimeline.project.id, sequenceId: shortTimeline.sequence.id, expectedRevision: shortAudio.project.timeline.revision, operations: genericAudioOperations } });
    assert.equal(genericAudioPreview.isError, true, "audio role must not bypass music source bounds");
    assert.match(toolErrorText(genericAudioPreview), /audio stream bounds/);
    const genericExecution = await client.callTool({ name: "headless.edit.execute", arguments: { projectId: shortTimeline.project.id, sequenceId: shortTimeline.sequence.id, expectedRevision: shortAudio.project.timeline.revision, operations: genericOperations } });
    assert.equal(genericExecution.isError, true);
    assert.match(toolErrorText(genericExecution), /audio stream bounds/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: shortTimeline.project.id } })).timeline, shortAudio.project.timeline);
    const validGeneric = [
      ...edit.clips.map((clip) => ({ type: "insert-occurrence", placement: "append", occurrence: { ...clip, name: clip.id, startTime: seconds(0), track: 0, role: "video" } })),
      { type: "insert-occurrence", occurrence: { ...edit.music, name: edit.music.id, track: 1, role: "music" } },
    ];
    const validGenericPreview = await client.callTool({ name: "headless.edit.preview", arguments: { projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, operations: validGeneric } });
    assert.notEqual(validGenericPreview.isError, true, "bounded WAV remains valid for general editing");
    const shortRoughCut = { projectId: shortTimeline.project.id, sequenceId: shortTimeline.sequence.id,
      plan: { planner: { id: "short-music-test", version: 1 }, revision: shortAudio.project.timeline.revision, query: { query: "test" }, warnings: [],
        shots: [{ order: 1, sourceIdentity: { mediaId: shortVideo.resource.id, source: shortVideo.resource.source, sourceDigest: shortVideo.resource.sourceDigest, mediaKind: "video", duration: 3 }, range: { start: 0, end: 2 }, confidence: 1, matchedProperties: [], rationale: "test" }] },
      operations: [genericOperations[2]], render: { outputPath: join(directory, "short-music.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      fcpxml: { path: join(directory, "short-music.fcpxml"), target: { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "short", sequenceUid: "short", materialization: "versioned" } } };
    const shortRoughPreview = await client.callTool({ name: "headless.rough-cut.preview", arguments: shortRoughCut });
    assert.equal(shortRoughPreview.isError, true, "rough-cut preview must reject unverifiable music bounds");
    assert.match(toolErrorText(shortRoughPreview), /audio stream bounds/);
    // A legacy project can already contain an unverified music occurrence.
    const legacyTimeline = structuredClone(shortAudio.project.timeline);
    legacyTimeline.project.id = "legacy-short-music";
    legacyTimeline.sequence.id = "legacy-short-sequence";
    legacyTimeline.sequence.durationTime = seconds(2);
    legacyTimeline.sequence.occurrences = [
      { ...shortEdit.clips[0], name: "legacy-video", startTime: seconds(0), durationTime: seconds(2), track: 0, role: "video" },
      { ...shortEdit.music, name: "legacy-music", track: 1, role: "music" },
    ];
    const forgedTimeline = structuredClone(legacyTimeline);
    forgedTimeline.project.id = "forged-audio-bounds";
    forgedTimeline.sequence.id = "forged-audio-sequence";
    forgedTimeline.resources.find((resource: any) => resource.id === shortAudio.resource.id).metadata.streams.find((stream: any) => stream.kind === "audio").sourceRange = { start: seconds(0), duration: seconds(3) };
    const forged = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: forgedTimeline } }));
    const forgedOutput = join(directory, "forged-audio.mp4");
    const forgedRender = await client.callTool({ name: "headless.render", arguments: { projectId: forgedTimeline.project.id, sequenceId: forgedTimeline.sequence.id, expectedRevision: forged.timeline.revision,
      parameters: { outputPath: forgedOutput, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(forgedRender.isError, true, "caller-provided bounds must be checked against the source");
    assert.match(toolErrorText(forgedRender), /MEDIA_METADATA_CHANGED/);
    await assert.rejects(stat(forgedOutput), { code: "ENOENT" });
    const forgedEditArgs = { projectId: forgedTimeline.project.id, sequenceId: forgedTimeline.sequence.id, expectedRevision: forged.timeline.revision,
      operations: [{ type: "set-gain", occurrenceId: shortEdit.music.id, gainDb: -6 }] };
    for (const tool of ["headless.edit.preview", "headless.edit.execute"]) {
      const rejected = await client.callTool({ name: tool, arguments: forgedEditArgs });
      assert.equal(rejected.isError, true, `${tool} must re-probe the changed source`);
      assert.match(toolErrorText(rejected), /MEDIA_METADATA_CHANGED/);
    }
    const forgedRough = { ...shortRoughCut, projectId: forgedTimeline.project.id, sequenceId: forgedTimeline.sequence.id,
      plan: { ...shortRoughCut.plan, revision: forged.timeline.revision }, operations: [],
      render: { ...shortRoughCut.render, outputPath: join(directory, "forged-rough.mp4") },
      fcpxml: { ...shortRoughCut.fcpxml, path: join(directory, "forged-rough.fcpxml") } };
    const forgedRoughPreview = await client.callTool({ name: "headless.rough-cut.preview", arguments: forgedRough });
    assert.equal(forgedRoughPreview.isError, true);
    assert.match(toolErrorText(forgedRoughPreview), /MEDIA_METADATA_CHANGED/);
    const forgedXmlPath = join(directory, "forged-audio.fcpxml");
    const forgedXml = await client.callTool({ name: "headless.fcpxml.export", arguments: { projectId: forgedTimeline.project.id, sequenceId: forgedTimeline.sequence.id, expectedRevision: forged.timeline.revision, outputPath: forgedXmlPath, target: shortRoughCut.fcpxml.target } });
    assert.equal(forgedXml.isError, true);
    assert.match(toolErrorText(forgedXml), /MEDIA_METADATA_CHANGED/);
    await assert.rejects(stat(forgedXmlPath), { code: "ENOENT" });
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: forgedTimeline.project.id } })).timeline, forged.timeline);
    const legacy = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: legacyTimeline } }));
    const legacyRough = { ...shortRoughCut, projectId: legacyTimeline.project.id, sequenceId: legacyTimeline.sequence.id,
      plan: { ...shortRoughCut.plan, revision: legacy.timeline.revision }, operations: [],
      render: { ...shortRoughCut.render, outputPath: join(directory, "legacy-rough.mp4") },
      fcpxml: { ...shortRoughCut.fcpxml, path: join(directory, "legacy-rough.fcpxml") } };
    const legacyPreview = await client.callTool({ name: "headless.rough-cut.preview", arguments: legacyRough });
    assert.equal(legacyPreview.isError, true, "rough-cut must reject unverified existing music");
    assert.match(toolErrorText(legacyPreview), /audio stream bounds/);
    const legacyRenderPath = join(directory, "legacy-render.mp4");
    const legacyRender = await client.callTool({ name: "headless.render", arguments: { projectId: legacyTimeline.project.id, sequenceId: legacyTimeline.sequence.id, expectedRevision: legacy.timeline.revision,
      parameters: { outputPath: legacyRenderPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(legacyRender.isError, true, "render must reject unverified existing music");
    assert.match(toolErrorText(legacyRender), /audio stream bounds/);
    await assert.rejects(stat(legacyRenderPath), { code: "ENOENT" });
    const legacyExportPath = join(directory, "legacy-export.fcpxml");
    const legacyExport = await client.callTool({ name: "headless.fcpxml.export", arguments: { projectId: legacyTimeline.project.id, sequenceId: legacyTimeline.sequence.id, expectedRevision: legacy.timeline.revision, outputPath: legacyExportPath, target: legacyRough.fcpxml.target } });
    assert.equal(legacyExport.isError, true, "FCPXML export must reject unverified existing music");
    assert.match(toolErrorText(legacyExport), /audio stream bounds/);
    await assert.rejects(stat(legacyExportPath), { code: "ENOENT" });
    const rejectedShort = await client.callTool({ name: "headless.edit-json.preview", arguments: shortArgs });
    assert.equal(rejectedShort.isError, true);
    assert.match(toolErrorText(rejectedShort), /audio stream bounds/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: shortTimeline.project.id } })).timeline, shortAudio.project.timeline);
    // A multi-stream music file must not silently select its first audio stream.
    const ambiguousMusic = structuredClone(b.project.timeline);
    const multistreamMusic = join(directory, "multistream.m4a");
    await execFileAsync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=48000", "-f", "lavfi", "-i", "sine=frequency=880:duration=3:sample_rate=48000", "-map", "0:a", "-map", "1:a", "-c:a", "aac", multistreamMusic]);
    const musicMetadata = await new FfmpegMediaMetadataProbe().probe(multistreamMusic);
    assert.equal(musicMetadata.streams.filter((stream) => stream.kind === "audio").length, 2);
    assert.deepEqual(musicMetadata.streams.filter((stream) => stream.kind === "audio").map((stream) => stream.sourceRange), [
      { start: seconds(0), duration: seconds(1) }, { start: seconds(0), duration: seconds(3) },
    ]);
    ambiguousMusic.resources.find((item: any) => item.id === b.resource.id).metadata = musicMetadata;
    assert.throws(() => externalEditOperations(edit, ambiguousMusic, ambiguousMusic.revision), /EXTERNAL_EDIT_INVALID:.*exactly one audio stream/);
    const multiTimeline = emptyTimeline();
    multiTimeline.project.id = "ambiguous-music";
    multiTimeline.sequence.id = "ambiguous-music-sequence";
    const multiCreated = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: multiTimeline } }));
    const multiVideo = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: multiTimeline.project.id, sourcePath: video, expectedRevision: multiCreated.timeline.revision } }));
    const multiAudio = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: multiTimeline.project.id, sourcePath: multistreamMusic, expectedRevision: multiVideo.project.timeline.revision } }));
    const multiEdit = { ...edit, clips: [{ ...edit.clips[0], mediaId: multiVideo.resource.id }], title: undefined,
      music: { ...edit.music, mediaId: multiAudio.resource.id, durationTime: seconds(1) } };
    const multiArgs = { projectId: multiTimeline.project.id, sequenceId: multiTimeline.sequence.id, expectedRevision: multiAudio.project.timeline.revision, edit: multiEdit };
    const rejectedMulti = await client.callTool({ name: "headless.edit-json.preview", arguments: multiArgs });
    assert.equal(rejectedMulti.isError, true);
    assert.match(toolErrorText(rejectedMulti), /exactly one audio stream/);
    const multiAfter = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: multiTimeline.project.id } }));
    assert.deepEqual(multiAfter.timeline, multiAudio.project.timeline);
    for (const count of [0, 2]) {
      const ambiguous = structuredClone(b.project.timeline);
      const resource = ambiguous.resources.find((item: any) => item.id === a.resource.id);
      const audio = resource.metadata.streams.find((item: any) => item.kind === "audio");
      resource.metadata.streams = resource.metadata.streams.filter((item: any) => item.kind !== "audio");
      for (let index = 0; index < count; index++) resource.metadata.streams.push(structuredClone(audio));
      assert.throws(() => externalEditOperations(edit, ambiguous, ambiguous.revision), /requires exactly one audio stream$/);
    }
    assert.throws(() => externalEditOperations({ ...edit, clips: [{ ...edit.clips[0]!, nativeAudioRole: "music" }] }, b.project.timeline, b.project.timeline.revision), /requires a supported dialogue role$/);
    assert.doesNotThrow(() => externalEditOperations({ ...edit, clips: [{ ...edit.clips[0]!, nativeAudioRole: "dialogue.alternate" }] }, b.project.timeline, b.project.timeline.revision));
    for (const nativeAudioRole of ["dialogue.inter\nview", "dialogue.inter\rview", "dialogue.inter\tview", "dialogue\n"]) {
      const invalidRole = { ...edit, clips: [{ ...edit.clips[0]!, nativeAudioRole }] };
      assert.throws(() => externalEditOperations(invalidRole, b.project.timeline, b.project.timeline.revision), /requires a supported dialogue role$/);
      const result = await client.callTool({ name: "headless.edit-json.preview", arguments: { projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit: invalidRole } });
      assert.equal(result.isError, true, nativeAudioRole);
    }
    for (const gainDb of [-60, 12]) {
      assert.doesNotThrow(() => externalEditOperations({ ...edit, music: { ...edit.music, gainDb } }, b.project.timeline, b.project.timeline.revision));
    }
    for (const gainDb of [-60.01, 12.01, 40, Infinity, NaN]) {
      assert.throws(() => externalEditOperations({ ...edit, music: { ...edit.music, gainDb } }, b.project.timeline, b.project.timeline.revision), /EXTERNAL_EDIT_INVALID: music.gainDb.*-60.*12/);
    }
    for (const [name, invalidEdit] of [
      ["video stream exhausted", { ...edit, clips: [{ ...edit.clips[1], sourceStartTime: seconds(1) }] }],
      ["unsupported title glyphs", { ...edit, title: { ...edit.title, text: "Hello 世界 🎬" } }],
      ["illegal XML title", { ...edit, title: { ...edit.title, text: "bad\u0000title" } }],
      ["unknown source", { ...edit, clips: [{ ...edit.clips[0], mediaId: "missing" }] }],
      ["audio used as video", { ...edit, clips: [{ ...edit.clips[0], mediaId: b.resource.id }] }],
      ["video used as music", { ...edit, music: { ...edit.music, mediaId: a.resource.id } }],
      ["excessive music gain", { ...edit, music: { ...edit.music, gainDb: 40 } }],
      ["unsupported clip audio role", { ...edit, clips: [{ ...edit.clips[0], nativeAudioRole: "music" }] }],
      ["off-grid source start", { ...edit, clips: [{ ...edit.clips[0], sourceStartTime: { value: "1", timescale: "60" } }] }],
      ["source start between source frames", { ...edit, clips: [{ ...edit.clips[1], sourceStartTime: { value: "1", timescale: "30" }, durationTime: { value: "1", timescale: "2" } }] }],
      ["unsupported title styling", { ...edit, title: { ...edit.title, style: { color: "red" } } }],
      ["title crossing clip boundaries", { ...edit, title: { ...edit.title, durationTime: seconds(2) } }],
      ["source range outside media", { ...edit, clips: [{ ...edit.clips[0], sourceStartTime: seconds(3), durationTime: seconds(1) }] }],
    ] as const) {
      for (const tool of ["headless.edit-json.preview", "headless.edit-json.execute"]) {
        const rejected = await client.callTool({ name: tool, arguments: {
          projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit: invalidEdit,
          ...(tool === "headless.edit-json.execute" ? { approved: true, planDigest: "0".repeat(64) } : {}),
        } });
        assert.equal(rejected.isError, true, `${tool}: ${name}`);
        if (name === "video stream exhausted") assert.match(toolErrorText(rejected), /video stream bounds/);
        if (name === "illegal XML title") assert.match(toolErrorText(rejected), /illegal XML character/);
        if (tool === "headless.edit-json.preview" && name === "source start between source frames") {
          assert.match(toolErrorText(rejected), /source frame grid/);
        }
      }
    }
    const futureRevision = { ...b.project.timeline.revision, id: "future-revision", sequence: b.project.timeline.revision.sequence + 1 };
    assert.throws(() => externalEditOperations(edit, b.project.timeline, futureRevision), /PROJECT_EDIT_STALE_REVISION/);
    for (const tool of ["headless.edit-json.preview", "headless.edit-json.execute"]) {
      const rejected = await client.callTool({ name: tool, arguments: { projectId, sequenceId: timeline.sequence.id,
        expectedRevision: a.project.timeline.revision, edit,
        ...(tool === "headless.edit-json.execute" ? { approved: true, planDigest: "0".repeat(64) } : {}) } });
      assert.equal(rejected.isError, true);
      assert.match(toolErrorText(rejected), /PROJECT_EDIT_STALE_REVISION/);
    }
    const preview = payload(await client.callTool({ name: "headless.edit-json.preview", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit,
    } }));
    assert.deepEqual(preview.after.timeline.sequence.occurrences.filter((item: any) => item.track === 0).map((item: any) => item.id), ["clip-a", "clip-b"]);
    assert.equal(preview.after.timeline.sequence.occurrences.find((item: any) => item.id === "clip-a").nativeAudioRole, "dialogue");
    assert.equal(preview.after.timeline.sequence.occurrences.find((item: any) => item.id === "clip-b").nativeAudioRole, undefined);
    assert.equal(preview.after.timeline.sequence.titles[0].text, "A日");
    assert.equal(preview.after.timeline.sequence.occurrences.find((item: any) => item.id === "music").gainDb, -12);
    const inspected = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(inspected.timeline, b.project.timeline);
    assert.match(preview.planDigest, /^[a-f0-9]{64}$/);
    const renamed = `${video}.saved`;
    await rename(video, renamed);
    try {
      const missing = await client.callTool({ name: "headless.edit-json.execute", arguments: {
        projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit, approved: true, planDigest: preview.planDigest,
      } });
      assert.equal(missing.isError, true, "missing source must block execution");
      await writeFile(video, "changed source");
      const changedSource = await client.callTool({ name: "headless.edit-json.execute", arguments: {
        projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit, approved: true, planDigest: preview.planDigest,
      } });
      assert.equal(changedSource.isError, true, "changed source must block execution");
      await unlink(video);
    } finally {
      await rename(renamed, video);
    }
    const notApproved = await client.callTool({ name: "headless.edit-json.execute", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit, approved: false, planDigest: preview.planDigest,
    } });
    assert.equal(notApproved.isError, true, "execution requires explicit approval");
    const changed = await client.callTool({ name: "headless.edit-json.execute", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision,
      edit: { ...edit, title: { ...edit.title, text: "日A" } }, approved: true, planDigest: preview.planDigest,
    } });
    assert.equal(changed.isError, true, "execute must reject a different edit than the preview");
    const changedRole = await client.callTool({ name: "headless.edit-json.execute", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision,
      edit: { ...edit, clips: [{ ...edit.clips[0], nativeAudioRole: "dialogue.alternate" }, edit.clips[1]] }, approved: true, planDigest: preview.planDigest,
    } });
    assert.equal(changedRole.isError, true, "execute must reject a role different from the approved preview");
    assert.match(toolErrorText(changedRole), /EXTERNAL_EDIT_STALE_PREVIEW/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, b.project.timeline);
    const executed = payload(await client.callTool({ name: "headless.edit-json.execute", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit, approved: true, planDigest: preview.planDigest,
    } }));
    assert.equal(executed.committed, true);
    const stale = await client.callTool({ name: "headless.edit-json.execute", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: b.project.timeline.revision, edit, approved: true, planDigest: preview.planDigest,
    } });
    assert.equal(stale.isError, true, "a stale preview cannot be executed again");
    const secondEdit = { ...edit, clips: edit.clips.map((clip) => ({ ...clip, id: `second-${clip.id}` })),
      title: { ...edit.title, id: "second-title" }, music: { ...edit.music, id: "second-music" } };
    const nonempty = await client.callTool({ name: "headless.edit-json.preview", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: executed.after.timeline.revision, edit: secondEdit,
    } });
    assert.equal(nonempty.isError, true, "a complete external edit must not silently append to an existing timeline");
    assert.deepEqual(executed.after.timeline.sequence.occurrences.filter((item: any) => item.track === 0).map((item: any) => item.id), ["clip-a", "clip-b"]);
    const xmlPath = join(directory, "edit.fcpxml");
    const target = { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence", materialization: "versioned" };
    const exported = payload(await client.callTool({ name: "headless.fcpxml.export", arguments: {
      projectId, sequenceId: timeline.sequence.id, expectedRevision: executed.after.timeline.revision, outputPath: xmlPath, target,
    } }));
    assert.equal(exported.artifact.verified, true);
    assert.equal(exported.provenance.revision.id, executed.after.timeline.revision.id);
    const parsed = await new FcpxmlDocumentAdapter(xmlPath).readProject();
    assert.equal(parsed.timeline.clips.find((clip) => clip.id === "clip-a")?.nativeAudioRole, "dialogue");
    assert.match(await readFile(xmlPath, "utf8"), /<asset-clip[^>]*audioRole="dialogue"/);
    const sourceFor = (id: string | undefined) => parsed.media.find((item) => item.mediaId === id)?.source;
    assert.deepEqual(parsed.timeline.clips.filter((clip) => [video, video2].includes(sourceFor(clip.mediaId) ?? "")).map((clip) => [sourceFor(clip.mediaId), clip.sourceStart, clip.duration]), [[video, 0, 1], [video2, 0, 1]]);
    assert.deepEqual(parsed.timeline.clips.filter((clip) => sourceFor(clip.mediaId) === music).map((clip) => [clip.sourceStart, clip.duration]), [[0, 2]]);
    assert.equal(parsed.timeline.storyElements.find((item) => item.kind === "title")?.text, "A日");
    assert.match(await readFile(xmlPath, "utf8"), /<adjust-volume amount="-12dB" \/>/);
    assert.deepEqual(await Promise.all(sourcePaths.map(async (path) => createHash("sha256").update(await readFile(path)).digest("hex"))), sourceDigests);
    assert.equal(await readFile(reservationPath, "utf8"), reservation);
    assert.equal(existsSync(calls), false, "JSON workflow must not invoke native commands");
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("production MCP preserves session evidence continuity across headless.edit-json.execute and decision edits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-edit-json-mcp-evidence-"));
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
    await generateSegmentedSource(source, [{ color: "blue", duration: 5 }], 440);
    ({ client, transport } = await connectProductionClient(here, environment));
    const timeline = emptyTimeline();
    timeline.project.id = "edit-json-evidence";
    timeline.sequence.id = "sequence";
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const projectId = created.timeline.project.id;
    const sequenceId = created.timeline.sequence.id;
    const registered = payload(await client.callTool({
      name: "headless.media.register",
      arguments: { projectId, sourcePath: source, expectedRevision: created.timeline.revision },
    }));
    const rev1 = registered.project.timeline.revision;
    const target1 = { projectId, sequenceId, expectedRevision: rev1 };
    const understood = await client.callTool({ name: "media.understand", arguments: { projectId, mediaId: registered.resource.id } });
    assert.ok(payload(understood).speech);

    const brief = {
      schemaVersion: 1,
      id: "edit-json-brief",
      version: 1,
      purpose: { kind: "specified", value: "interview" },
      audience: { kind: "no-preference" },
      durationSeconds: { min: 1, max: 10 },
      aspectRatio: "16:9",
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
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target1, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target1, expectedDigest: draft.record.digest, confirmed: true } }));
    const evidence = payload(await client.callTool({ name: "headless.evidence.begin", arguments: { ...target1, confirmed: true } }));

    const edit = {
      schemaVersion: 1,
      clips: [{
        id: "clip-1",
        mediaId: registered.resource.id,
        sourceStartTime: { value: "0", timescale: "1" },
        durationTime: { value: "5", timescale: "1" },
      }],
    };
    const jsonPreview = payload(await client.callTool({
      name: "headless.edit-json.preview",
      arguments: { projectId, sequenceId, expectedRevision: rev1, edit },
    }));
    assert.match(jsonPreview.planDigest, /^[a-f0-9]{64}$/);

    // Negative control: mismatched planDigest fails closed without corrupting project or evidence session.
    const staleReject = await client.callTool({
      name: "headless.edit-json.execute",
      arguments: { projectId, sequenceId, expectedRevision: rev1, edit, approved: true, planDigest: "0".repeat(64) },
    });
    assert.equal(staleReject.isError, true);
    assert.match(toolErrorText(staleReject), /EXTERNAL_EDIT_STALE_PREVIEW/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline.revision, rev1);

    const jsonExecuted = payload(await client.callTool({
      name: "headless.edit-json.execute",
      arguments: { projectId, sequenceId, expectedRevision: rev1, edit, approved: true, planDigest: jsonPreview.planDigest },
    }));
    assert.equal(jsonExecuted.committed, true);
    const rev2 = jsonExecuted.after.timeline.revision;
    const target2 = { projectId, sequenceId, expectedRevision: rev2 };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target2, expectedDigest: draft.record.digest, confirmed: true } }));

    // Negative control: edit-json alone without a decision-bound edit remains unavailable.
    const renderAfterJson = payload(await client.callTool({
      name: "headless.render",
      arguments: {
        projectId,
        sequenceId,
        expectedRevision: rev2,
        parameters: { outputPath: join(directory, "after-json.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      },
    }));
    assert.equal(renderAfterJson.status, "passed", JSON.stringify(renderAfterJson));
    const jsonOnlyInspect = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { ...target2, sessionId: evidence.sessionId, renderId: renderAfterJson.renderId },
    }));
    assert.equal(jsonOnlyInspect.status, "unavailable");

    // Follow with a decision-bound approved caption edit to complete the contiguous chain.
    const pinArgs = { ...target2, mediaId: registered.resource.id, range: { start: 0, end: 5 } };
    const speechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pinArgs, kind: "speech" } })).ref;
    const vadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pinArgs, kind: "vad" } })).ref;
    const decisionInput = {
      projectId,
      timelineId: sequenceId,
      revision: rev2,
      occurrenceId: "clip-1",
      speechRef,
      vadRef,
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: {
        occurrenceId: "music",
        placement: { start: 0, end: 1 },
        targetLane: -1,
        context: { speech: "present", audioEvidence: "unavailable" },
        capabilities: { staticMusicPreview: false, ducking: false, fades: false },
      },
    };
    const decisionPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: decisionInput }));
    assert.equal(decisionPlan.status, "available", decisionPlan.reason);
    const captionPreview = payload(await client.callTool({
      name: "headless.decision.approved-preview-captions",
      arguments: { ...decisionInput, planDigest: decisionPlan.plan.planDigest },
    }));
    const captionApplied = payload(await client.callTool({
      name: "headless.decision.approved-execute-captions",
      arguments: { projectId, sequenceId, previewToken: captionPreview.previewToken, approved: true },
    }));
    assert.equal(captionApplied.status, "applied");
    const rev3 = captionApplied.edit.after.timeline.revision;
    const target3 = { projectId, sequenceId, expectedRevision: rev3 };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target3, expectedDigest: draft.record.digest, confirmed: true } }));

    const finalOutputPath = join(directory, "final.mp4");
    const finalRender = payload(await client.callTool({
      name: "headless.render",
      arguments: {
        projectId,
        sequenceId,
        expectedRevision: rev3,
        parameters: { outputPath: finalOutputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      },
    }));
    assert.equal(finalRender.status, "passed", JSON.stringify(finalRender));

    const observed = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { ...target3, sessionId: evidence.sessionId, renderId: finalRender.renderId },
    }));
    assert.equal(observed.status, "observed", JSON.stringify(observed));
    assert.equal(observed.steps.length, 2);
    assert.equal(observed.steps[0].kind, "approved-edit");
    assert.equal(observed.steps[0].planDigest, jsonPreview.planDigest);
    assert.equal(observed.steps[0].undoId, jsonExecuted.undoId);
    assert.deepEqual(observed.steps[0].before, rev1);
    assert.deepEqual(observed.steps[0].after, rev2);
    assert.equal(observed.steps[1].kind, "approved-decision");
    assert.equal(observed.steps[1].planDigest, decisionPlan.plan.planDigest);
    assert.equal(observed.steps[1].undoId, captionApplied.edit.undoId);
    assert.deepEqual(observed.steps[1].before, rev2);
    assert.deepEqual(observed.steps[1].after, rev3);

    // Negative controls: forged render, tampered output bytes, and untracked revision gap fail closed.
    const forgedInspect = await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { ...target3, sessionId: evidence.sessionId, renderId: "render-forged" },
    });
    assert.equal(forgedInspect.isError || payload(forgedInspect).status === "unavailable", true);

    const originalBytes = await readFile(finalOutputPath);
    await writeFile(finalOutputPath, Buffer.concat([originalBytes, Buffer.from([0x00])]));
    const tampered = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { ...target3, sessionId: evidence.sessionId, renderId: finalRender.renderId },
    }));
    assert.equal(tampered.status, "unavailable");
    await writeFile(finalOutputPath, originalBytes);

    const unapproved = payload(await client.callTool({
      name: "headless.edit.execute",
      arguments: {
        projectId,
        sequenceId,
        expectedRevision: rev3,
        operations: [{ type: "split-occurrence", occurrenceId: "clip-1", splitOffsetTime: { value: "2", timescale: "1" }, newOccurrenceId: "clip-1-right" }],
      },
    }));
    const rev4 = unapproved.after.timeline.revision;
    const target4 = { projectId, sequenceId, expectedRevision: rev4 };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target4, expectedDigest: draft.record.digest, confirmed: true } }));
    const gapRender = payload(await client.callTool({
      name: "headless.render",
      arguments: {
        projectId,
        sequenceId,
        expectedRevision: rev4,
        parameters: { outputPath: join(directory, "after-gap.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      },
    }));
    assert.equal(gapRender.status, "passed", JSON.stringify(gapRender));
    const afterGap = payload(await client.callTool({
      name: "headless.evidence.inspect",
      arguments: { ...target4, sessionId: evidence.sessionId, renderId: gapRender.renderId },
    }));
    assert.equal(afterGap.status, "unavailable");
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
