import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readFile, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, readVideoFrame, readAudioWindow, assertPixelDominates, toneAmplitude } from "./headless-mcp-fixtures.js";

test("reviewed music decision previews the exact headless placement without changing the project", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-music-decision-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const ffmpegVersion = (await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-version"])).stdout.split("\n")[0]!.trim();
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"),
    FRAMEKIT_SPEECH_ANALYZER: "", FRAMEKIT_AUDIO_ANALYZER: join(process.cwd(), "apps/mcp-server/runtime/ffmpeg-audio-backend.py"),
    FRAMEKIT_AUDIO_ANALYZER_VERSION: ffmpegVersion };
  let connection: { client: Client; transport: StdioClientTransport } | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    const musicPath = join(directory, "music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=2", "-y", musicPath]);
    connection = await connectProductionClient(here, environment);
    const client = connection.client;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const video = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const music = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: musicPath, expectedRevision: video.project.timeline.revision } }));
    const placed = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: music.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { id: "interview", name: "Interview", mediaId: video.resource.id, startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, track: 0, role: "video" } }] } }));
    const revision = placed.after.timeline.revision;
    const target = { projectId, sequenceId, expectedRevision: revision };
    payload(await client.callTool({ name: "media.understand", arguments: { projectId, mediaId: video.resource.id } }));
    const audioRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...target, mediaId: video.resource.id, kind: "audio", range: { start: 0, end: 2 } } })).ref;
    const brief = { schemaVersion: 1, id: "music-brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 1, max: 2 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "background" }, captionPolicy: { kind: "specified", value: "none" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const duration = music.resource.metadata.durationTime;
    const input = { projectId, timelineId: sequenceId, revision, occurrenceId: "interview", audioRef, caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music-track", music: { mediaId: music.resource.id, source: musicPath, sourceDigest: music.resource.sourceDigest, mediaKind: "audio", duration: Number(duration.value) / Number(duration.timescale) },
        placement: { start: 0, end: 1, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } }, gainDb: -18, targetLane: 1,
        context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: true, ducking: false, fades: false } } };
    const decision = payload(await client.callTool({ name: "headless.decision.plan", arguments: input }));
    assert.equal(decision.status, "available", decision.reason);
    const before = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    const preview = payload(await client.callTool({ name: "headless.decision.preview-music", arguments: { ...input, planDigest: decision.plan.planDigest } }));
    assert.equal(preview.scope, "headless-preview");
    const inserted = preview.preview.after.timeline.sequence.occurrences.find((entry: any) => entry.id === "music-track");
    assert.equal(inserted.mediaId, music.resource.id); assert.equal(inserted.gainDb, -18); assert.equal(inserted.track, 1);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const stale = await client.callTool({ name: "headless.decision.preview-music", arguments: { ...input, planDigest: "sha256:" + "0".repeat(64) } });
    assert.equal(stale.isError, true);
    const unaligned = { ...input, music: { ...input.music, placement: { start: 0, end: 1.01, startTime: { value: "0", timescale: "1" }, durationTime: { value: "101", timescale: "100" } } } };
    const unalignedPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: unaligned }));
    assert.equal(unalignedPlan.status, "available", unalignedPlan.reason);
    const rejectedTiming = await client.callTool({ name: "headless.decision.preview-music", arguments: { ...unaligned, planDigest: unalignedPlan.plan.planDigest } });
    assert.equal(rejectedTiming.isError, true);
    assert.match(toolErrorText(rejectedTiming), /frame grid/i);
    const musicBytes = await readFile(musicPath);
    await writeFile(musicPath, "changed");
    const changed = await client.callTool({ name: "headless.decision.preview-music", arguments: { ...input, planDigest: decision.plan.planDigest } });
    assert.equal(changed.isError, true);
    await writeFile(musicPath, musicBytes);
    const approval = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...input, planDigest: decision.plan.planDigest } }));
    assert.deepEqual(approval.preview.command.operations, preview.preview.command.operations);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const revised = payload(await client.callTool({ name: "headless.brief.revise", arguments: { ...target, expectedDigest: draft.record.digest, brief: { ...brief, theme: "revised" } } }));
    const rejectedApproval = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: approval.previewToken, approved: true } });
    assert.equal(rejectedApproval.isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const replay = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: approval.previewToken, approved: true } });
    assert.equal(replay.isError, true);
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: revised.record.digest, confirmed: true } }));
    const replanned = payload(await client.callTool({ name: "headless.decision.plan", arguments: input }));
    assert.equal(replanned.status, "available", replanned.reason);
    const staleEvidence = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...input, planDigest: replanned.plan.planDigest } }));
    const artifactPath = join(directory, "state", "analysis-artifacts", audioRef.artifactDigest.slice(7));
    const artifactBytes = await readFile(artifactPath);
    await writeFile(artifactPath, "tampered analysis");
    const rejectedPreview = await client.callTool({ name: "headless.decision.preview-music", arguments: { ...input, planDigest: replanned.plan.planDigest } });
    assert.equal(rejectedPreview.isError, true);
    const rejectedEvidence = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: staleEvidence.previewToken, approved: true } });
    assert.equal(rejectedEvidence.isError, true);
    assert.match(toolErrorText(rejectedEvidence), /STALE|ANALYSIS/i);
    await writeFile(artifactPath, artifactBytes);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const evidenceReplay = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: staleEvidence.previewToken, approved: true } });
    assert.equal(evidenceReplay.isError, true);
    const missingEvidence = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...input, planDigest: replanned.plan.planDigest } }));
    await unlink(artifactPath);
    const rejectedMissing = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: missingEvidence.previewToken, approved: true } });
    assert.equal(rejectedMissing.isError, true);
    assert.match(toolErrorText(rejectedMissing), /STALE|ANALYSIS/i);
    await writeFile(artifactPath, artifactBytes);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: missingEvidence.previewToken, approved: true } })).isError, true);
    const staleIndex = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...input, planDigest: replanned.plan.planDigest } }));
    const indexPath = join(directory, "state", "semantic-media-index.json");
    const originalIndex = await readFile(indexPath, "utf8");
    const modifiedIndex = JSON.parse(originalIndex);
    const audioEntry = modifiedIndex.entries.find((entry: any) => entry.mediaId === video.resource.id);
    assert.ok(audioEntry?.audio);
    audioEntry.audio.integratedLufs += 1;
    await writeFile(indexPath, JSON.stringify(modifiedIndex));
    const rejectedIndex = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: staleIndex.previewToken, approved: true } });
    assert.equal(rejectedIndex.isError, true);
    assert.match(toolErrorText(rejectedIndex), /STALE|ANALYSIS/i);
    await writeFile(indexPath, originalIndex);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: staleIndex.previewToken, approved: true } })).isError, true);
    const wrongTarget = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...input, planDigest: replanned.plan.planDigest } }));
    const rejectedTarget = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId: "wrong-sequence", previewToken: wrongTarget.previewToken, approved: true } });
    assert.equal(rejectedTarget.isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const staleSource = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...input, planDigest: replanned.plan.planDigest } }));
    await writeFile(musicPath, "changed after preview");
    const rejectedSource = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: staleSource.previewToken, approved: true } });
    assert.equal(rejectedSource.isError, true);
    await writeFile(musicPath, musicBytes);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const sourceReplay = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: staleSource.previewToken, approved: true } });
    assert.equal(sourceReplay.isError, true);
    const approved = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...input, planDigest: replanned.plan.planDigest } }));
    const declined = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: approved.previewToken, approved: false } });
    assert.equal(declined.isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const attempts = await Promise.all([0, 1].map(() => client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: approved.previewToken, approved: true } })));
    assert.equal(attempts.filter((result) => result.isError !== true).length, 1);
    assert.equal(attempts.filter((result) => result.isError === true).length, 1);
    const appliedResult = payload(attempts.find((result) => result.isError !== true)!);
    assert.equal(appliedResult.status, "applied");
    const applied = appliedResult.edit;
    const outputPath = join(directory, "music-output.mp4");
    const rendered = payload(await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: applied.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
    assert.equal(rendered.status, "passed", JSON.stringify(rendered));
    const mixed = await readAudioWindow(outputPath, 0.2); const afterMusic = await readAudioWindow(outputPath, 1.2);
    const sourceTone = toneAmplitude(mixed, 440); const musicTone = toneAmplitude(mixed, 220);
    assert.ok(sourceTone > 0.01, `source tone missing: ${sourceTone}`);
    assert.ok(musicTone / sourceTone > 0.08 && musicTone / sourceTone < 0.2, `unexpected music/source ratio: ${musicTone / sourceTone}`);
    assert.ok(toneAmplitude(afterMusic, 440) > 0.01, "source tone must continue after music");
    assert.ok(toneAmplitude(afterMusic, 220) < musicTone * 0.1, "music must stop at its reviewed endpoint");
    const newTarget = { ...target, expectedRevision: applied.after.timeline.revision };
    const refreshedAudio = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...newTarget, mediaId: video.resource.id, kind: "audio", range: { start: 0, end: 2 } } })).ref;
    const newInput = { ...input, revision: newTarget.expectedRevision, audioRef: refreshedAudio, music: { ...input.music, occurrenceId: "music-track-2" } };
    const newPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: newInput }));
    assert.equal(newPlan.status, "available", newPlan.reason);
    assert.ok(newPlan.plan.warnings.some((warning: string) => /music-track.*overlap/i.test(warning)), JSON.stringify(newPlan.plan.warnings));
    assert.ok(newPlan.plan.warnings.some((warning: string) => /source audio.*music/i.test(warning)));
    const newApproval = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...newInput, planDigest: newPlan.plan.planDigest } }));
    const rejectedStaleBrief = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: newApproval.previewToken, approved: true } });
    assert.equal(rejectedStaleBrief.isError, true);
    assert.match(toolErrorText(rejectedStaleBrief), /STALE_CONTEXT/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, applied.after.timeline);
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...newTarget, expectedDigest: revised.record.digest, confirmed: true } }));
    const refreshedPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: newInput }));
    assert.equal(refreshedPlan.status, "available", refreshedPlan.reason);
    const refreshedApproval = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...newInput, planDigest: refreshedPlan.plan.planDigest } }));
    const secondEdit = payload(await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: refreshedApproval.previewToken, approved: true } }));
    assert.equal(secondEdit.status, "applied");
    const finalTarget = { ...target, expectedRevision: secondEdit.edit.after.timeline.revision };
    const noMusicBrief = { ...revised.record.brief, musicPolicy: { kind: "specified", value: "none" } };
    const noMusicDraftResult = await client.callTool({ name: "headless.brief.revise", arguments: { ...finalTarget, expectedDigest: revised.record.digest, brief: noMusicBrief } });
    assert.notEqual(noMusicDraftResult.isError, true, toolErrorText(noMusicDraftResult));
    const noMusicDraft = payload(noMusicDraftResult);
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...finalTarget, expectedDigest: noMusicDraft.record.digest, confirmed: true } }));
    const finalAudio = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...finalTarget, mediaId: video.resource.id, kind: "audio", range: { start: 0, end: 2 } } })).ref;
    const noMusicPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: { ...newInput, revision: finalTarget.expectedRevision, audioRef: finalAudio } }));
    assert.equal(noMusicPlan.status, "available", noMusicPlan.reason);
    assert.equal(noMusicPlan.plan.decisions.some((item: any) => item.kind === "music-omission"), false);
    assert.ok(noMusicPlan.plan.warnings.some((warning: string) => /music-track/.test(warning)));
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, secondEdit.edit.after.timeline);
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production decision planning pins real FFmpeg source audio", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-real-audio-decision-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const ffmpegVersion = (await execFileAsync("ffmpeg", ["-version"])).stdout.split("\n")[0]!.trim();
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"),
    FRAMEKIT_SPEECH_ANALYZER: "", FRAMEKIT_AUDIO_ANALYZER: join(process.cwd(), "apps/mcp-server/runtime/ffmpeg-audio-backend.py"),
    FRAMEKIT_AUDIO_ANALYZER_VERSION: ffmpegVersion };
  let client: Client | undefined; let transport: StdioClientTransport | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    ({ client, transport } = await connectProductionClient(here, environment));
    const timeline = emptyTimeline(); timeline.project.id = "real-audio-project"; timeline.sequence.id = "real-audio-sequence";
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: timeline.project.id,
      sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId: timeline.project.id, sequenceId: timeline.sequence.id,
      expectedRevision: registered.project.timeline.revision, operations: [{ type: "insert-occurrence", placement: "append", occurrence: { id: "audio-clip", name: "Audio test",
        mediaId: registered.resource.id, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" },
        sourceStartTime: { value: "0", timescale: "1" }, track: 0, role: "video" } }] } }));
    const revision = edited.after.timeline.revision;
    const understanding = payload(await client.callTool({ name: "media.understand", arguments: { projectId: timeline.project.id, mediaId: registered.resource.id } }));
    assert.equal(understanding.audio.coverageProvenance, "provider");
    assert.equal(understanding.audio.provider.version, ffmpegVersion);
    assert.ok(Number.isFinite(understanding.audio.integratedLufs));
    const target = { projectId: timeline.project.id, sequenceId: timeline.sequence.id, expectedRevision: revision };
    const audioRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...target, mediaId: registered.resource.id, kind: "audio", range: { start: 0, end: 1 } } })).ref;
    const brief = { schemaVersion: 1, id: "audio-brief", version: 1, purpose: { kind: "specified", value: "audio check" }, audience: { kind: "no-preference" },
      durationSeconds: { min: 1, max: 2 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [],
      speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "none" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const result = payload(await client.callTool({ name: "headless.decision.plan", arguments: { projectId: timeline.project.id, timelineId: timeline.sequence.id,
      revision, occurrenceId: "audio-clip", audioRef, caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music-plan", placement: { start: 0, end: 1 }, targetLane: -1, context: { speech: "unknown", audioEvidence: "available" },
        capabilities: { staticMusicPreview: false, ducking: false, fades: false } } } }));
    assert.equal(result.status, "available", result.reason);
    assert.equal(result.plan.decisions.find((item: any) => item.kind === "music-omission").audioRef.artifactDigest, audioRef.artifactDigest);
    assert.ok(result.plan.warnings.some((warning: string) => /does not verify.*mix/i.test(warning)));
  } finally { await client?.close(); await transport?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production MCP rejects a trailing gap created by trimming over music", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-trailing-gap-mcp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    const musicPath = join(directory, "music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=2", "-y", musicPath]);
    connection = await connectProductionClient(here, environment);
    const { client } = connection;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const video = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const music = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: musicPath, expectedRevision: video.project.timeline.revision } }));
    const placed = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: music.project.timeline.revision, operations: [
      { type: "insert-occurrence", occurrence: { ...occurrence("first", video.resource.id), durationTime: { value: "2", timescale: "1" } } },
      { type: "insert-occurrence", occurrence: { ...occurrence("bed", music.resource.id), role: "music", track: 1, durationTime: { value: "2", timescale: "1" } } },
    ] } }));
    const split = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: placed.after.timeline.revision,
      operations: [{ type: "split-occurrence", occurrenceId: "first", newOccurrenceId: "last", splitOffsetTime: { value: "1", timescale: "1" } }] } }));
    const args = { projectId, sequenceId, expectedRevision: split.after.timeline.revision, operations: [
      { type: "trim-occurrence", occurrenceId: "last", durationTime: { value: "1", timescale: "2" }, sourceStartTime: { value: "1", timescale: "1" } },
    ] };
    const preview = payload(await client.callTool({ name: "headless.edit.preview", arguments: args }));
    assert.match(JSON.stringify(preview.warnings), /HEADLESS_RENDER_UNSUPPORTED.*trailing.*gap/i);
    const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: args }));
    assert.deepEqual(edited.warnings, preview.warnings);
    const outputPath = join(directory, "gap.mp4");
    const result = await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: edited.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } });
    assert.equal(result.isError, true);
    const record = JSON.parse(toolErrorText(result));
    assert.equal(record.status, "unavailable");
    assert.equal(record.outcome.error.code, "HEADLESS_RENDER_UNSUPPORTED");
    assert.match(record.outcome.error.message, /trailing.*gap/i);
    assert.equal(existsSync(outputPath), false);
    const restored = payload(await client.callTool({ name: "headless.edit.undo", arguments: { projectId, sequenceId, undoId: edited.undoId, expectedRevision: edited.after.timeline.revision } }));
    const validPath = join(directory, "restored.mp4");
    const valid = payload(await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: restored.project.timeline.revision,
      parameters: { outputPath: validPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
    assert.equal(valid.status, "passed");
    const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate,duration", "-of", "json", validPath])).stdout);
    assert.equal(Number(probe.streams[0].nb_read_frames), 60);
    assert.equal(probe.streams[0].avg_frame_rate, "30/1");
    assert.ok(Math.abs(Number(probe.streams[0].duration) - 2) < 0.001);
    assertPixelDominates(await readVideoFrame(validPath, 1.75), "red");
    assert.ok(toneAmplitude(await readAudioWindow(validPath, 1.5), 220) > 0.002, "music is present in the restored output");
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});
