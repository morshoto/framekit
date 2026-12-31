import { XMLParser } from "fast-xml-parser";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cp, chmod, link, mkdir, open, readFile, readdir, realpath, mkdtemp, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentVideoRuntime } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { HEADLESS_TIMELINE_EDIT_TYPES } from "../../../apps/mcp-server/src/routing.js";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FINAL_CUT_PUBLISH_READBACK_CHECKS, FileCanonicalRecoveryGuard, FcpxmlDocumentAdapter } from "@framekit/final-cut";
import { compileTimelineIrToFcpxml } from "../../../adapters/final-cut/typescript/src/timeline-ir-fcpxml.js";
import { HeadlessProjectService, externalEditOperations } from "@framekit/headless-application";
import { createTimelineIrFromProjectSnapshot, FramekitProjectStore, timelineIrDigest, type FramekitProjectDocument, type TimelineIr } from "@framekit/runtime";
import { FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegTimelineRenderer, FfmpegStoryboardRenderer } from "../../../adapters/headless/typescript/src/index.js";

const execFileAsync = promisify(execFile);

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
    const direction = { schemaVersion: 1, intentId: "interview", deliveryFormat: "short",
      scenes: [{ sceneId: "intro", purpose: "identify speaker" }] };
    const brief = { direction, schemaVersion: 1, id: "music-brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 1, max: 2 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "background" }, captionPolicy: { kind: "specified", value: "none" }, inferences: [{ field: "direction.scenes.intro.pacing", value: "slow", reason: "reflective", accepted: true }], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const duration = music.resource.metadata.durationTime;
    const input = { projectId, timelineId: sequenceId, revision, occurrenceId: "interview", audioRef, caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music-track", music: { mediaId: music.resource.id, source: musicPath, sourceDigest: music.resource.sourceDigest, mediaKind: "audio", duration: Number(duration.value) / Number(duration.timescale) },
        placement: { start: 0, end: 1, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } }, gainDb: -18, targetLane: 1,
        context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: true, ducking: false, fades: false } } };
    const decision = payload(await client.callTool({ name: "headless.decision.plan", arguments: input }));
    assert.equal(decision.status, "available", decision.reason);
    assert.deepEqual(draft.record.brief.direction, direction);
    assert.deepEqual(decision.plan.direction.intent, direction);
    assert.equal(decision.plan.direction.origins["direction.scenes.intro.purpose"], "user");
    assert.equal(decision.plan.direction.origins["direction.scenes.intro.pacing"], "inferred");
    assert.deepEqual(decision.plan.direction.inferences, brief.inferences);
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
    const revised = payload(await client.callTool({ name: "headless.brief.revise", arguments: { ...target, expectedDigest: draft.record.digest, brief: { ...brief, direction: { ...direction, deliveryFormat: "feature" } } } }));
    const rejectedApproval = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: approval.previewToken, approved: true } });
    assert.equal(rejectedApproval.isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const replay = await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: approval.previewToken, approved: true } });
    assert.equal(replay.isError, true);
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: revised.record.digest, confirmed: true } }));
    const replanned = payload(await client.callTool({ name: "headless.decision.plan", arguments: input }));
    assert.equal(replanned.status, "available", replanned.reason);
    assert.equal(replanned.plan.direction.intent.deliveryFormat, "feature");
    assert.notEqual(replanned.plan.planDigest, decision.plan.planDigest);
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

test("production MCP persists creative brief review across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-brief-stdio-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
  let connection: { client: Client; transport: StdioClientTransport } | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    connection = await connectProductionClient(here, environment);
    const client = connection.client;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id;
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const target = { projectId, sequenceId: created.timeline.sequence.id, expectedRevision: registered.project.timeline.revision };
    const brief = { schemaVersion: 1, id: "brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" },
      durationSeconds: { min: 1, max: 2 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: ["intro"], excludedContent: [],
      sourceCoverage: [{ requirement: "intro", sourceId: registered.resource.id, sourceDigest: registered.resource.sourceDigest, start: 0, end: 1 }],
      speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    const denied = await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: false } });
    assert.equal(denied.isError, true);
    const accepted = payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    assert.equal(accepted.record.state, "accepted");
    const planning = payload(await client.callTool({ name: "headless.decision.plan", arguments: {
      projectId, timelineId: target.sequenceId, revision: target.expectedRevision, occurrenceId: "missing-occurrence",
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: -1,
        context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } },
    } }));
    assert.equal(planning.status, "unavailable");
    assert.match(planning.reason, /occurrence/i);
    const revised = payload(await client.callTool({ name: "headless.brief.revise", arguments: { ...target, expectedDigest: draft.record.digest, brief: { ...brief, theme: "changed" } } }));
    assert.equal(revised.record.state, "draft");
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, registered.project.timeline);
    await client.close(); await connection.transport.close();
    connection = await connectProductionClient(here, environment);
    assert.equal(payload(await connection.client.callTool({ name: "headless.brief.inspect", arguments: target })).record.state, "draft");
    await writeFile(join(directory, "fixture-red-440hz.mp4"), "changed");
    const stale = await connection.client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: revised.record.digest, confirmed: true } });
    assert.equal(stale.isError, true);
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});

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
    const skill = await readFile("plugins/framekit/skills/framekit/SKILL.md", "utf8");
    const examples = [...skill.matchAll(/`{3}json\n([\s\S]*?)\n`{3}/g)].map(match => JSON.parse(match[1]!));
    assert.equal(examples.length, 2, "coffee project and output examples");
    const [create, outputs] = examples;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: create }));
    const projectId = created.timeline.project.id;
    const sequenceId = created.timeline.sequence.id;
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const source = registered.resource;
    const request = {
      projectId, sequenceId,
      plan: { planner: { id: "framekit.rough-cut", version: 1 }, revision: registered.project.timeline.revision, query: { query: "clip" }, shots: [{ order: 1, sourceIdentity: { mediaId: source.id, source: source.source, sourceDigest: source.sourceDigest, mediaKind: "video", duration: 2 }, range: { start: 0.25, end: 1.25 }, confidence: 1, matchedProperties: ["selected"], rationale: "selected" }], warnings: [] },
      render: { ...outputs.render, outputPath: join(directory, "render.mp4") },
    };
    const target = { ...outputs.fcpxml, path: join(directory, "edit.fcpxml") };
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
    const unregistered = { ...request, operations: [{ type: "insert-occurrence", occurrence: occurrence("invalid", "not-registered") }] };
    for (const [name, args] of [
      ["headless.rough-cut.preview", unregistered],
      ["headless.rough-cut.execute", { ...unregistered, approved: true, planDigest: preview.planDigest }],
    ] as const) {
      const invalid = await client.callTool({ name, arguments: args });
      assert.equal(invalid.isError, true);
      assert.match(toolErrorText(invalid), /operations.*0.*occurrence.*mediaId.*headless.media.register/);
    }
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


test("guided media routing keeps colliding Browser handles separate", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-routing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const service = new HeadlessProjectService({ directory: join(directory, "state", "projects"), storyboard: new FfmpegStoryboardRenderer(), mediaProbe: new FfmpegMediaMetadataProbe() });
  const initial = await service.create(emptyTimeline());
  const projectId = initial.timeline.project.id;
  const source = join(directory, "same.mp4");
  await generateSegmentedSource(source, [{ color: "red", duration: 1 }], 440);
  const registered = await service.registerMedia(projectId, source, initial.timeline.revision);
  const calls: string[] = [];
  const search = service.searchMedia.bind(service);
  service.searchMedia = async (id, query) => { calls.push("project"); return search(id, query); };
  const adapter = new InMemoryEditorAdapter({ projectId, projectName: "Fixture", timelineId: "sequence", timelineName: "Master", clips: [] });
  const runtime = new AgentVideoRuntime(adapter);
  const nativeEditor = {
    capabilities: () => ({}),
    focusTimeline: () => calls.push("focus"),
    searchMedia: async (query: string) => { calls.push("browser"); return [{ name: query, handle: "live-only" }]; },
  } as unknown as NonNullable<Parameters<typeof createMcpServer>[1]>["nativeEditor"];
  const server = createMcpServer(runtime, { headlessProjects: service, nativeEditor, connectionStatus: () => { calls.push("connection"); return undefined; } });
  const client = new Client({ name: "routing", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => { await client.close(); await server.close(); });
  const query = "same.mp4";
  const result = await client.callTool({ name: "headless.rough-cut.preview", arguments: { guided: {
    brief: "Red", name: "Local", sources: { projectId, expectedRevision: registered.project.timeline.revision, queries: [query] },
    width: 320, height: 180, fps: 30, videoPath: join(directory, "cut.mp4"), xmlPath: join(directory, "cut.fcpxml"),
  } } });
  assert.equal(result.isError, undefined, toolErrorText(result));
  assert.equal(payload(result).plan.shots[0].sourceIdentity.mediaId, registered.resource.id);
  assert.deepEqual(calls, ["project"]);
  const live = payload(await client.callTool({ name: "editor.native.media.search", arguments: { query } }));
  assert.deepEqual(live, [{ name: query, handle: "live-only" }]);
  assert.deepEqual(calls, ["project", "browser"]);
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
    for (const guidance of [client.getInstructions() ?? "", await readFile("plugins/framekit/skills/framekit/SKILL.md", "utf8")]) {
      assert.match(guidance, /headless\.media\.search/);
      assert.match(guidance, /guided\.sources/);
      for (const token of ["frameReview", "targetSeconds", "nextCursor", "storyboardCursor", "reviewProposal"]) {
        assert.ok(guidance.includes(token), token);
      }
      assert.match(guidance, /editor\.native\.media\.search/);
      assert.match(guidance, /live Browser/i);
    }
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
    const expectedRevision = found.revision;
    const preview = async (query: string, revision = expectedRevision) => payload(await client!.callTool({
      name: "headless.rough-cut.preview", arguments: { guided: {
        brief: "Use only the selected clip", name: "Selection", sources: { projectId, expectedRevision: revision, queries: [query] },
        width: 320, height: 180, fps: 30, videoPath: join(directory, "cut.mp4"), xmlPath: join(directory, "cut.fcpxml"),
      } },
    }));
    const ambiguous = await preview("same.mp4");
    assert.equal(ambiguous.next.action, "choose-media-id");
    assert.deepEqual(ambiguous.discovery.matches.map((m: any) => m.mediaId).sort(), [first.resource.id, second.resource.id].sort());
    assert.equal(ambiguous.planDigest, undefined);
    assert.equal((await preview("missing")).next.action, "confirm-or-register");
    assert.equal((await preview(first.resource.id, first.project.timeline.revision)).next.action, "refresh-revision");
    const review = await preview(first.resource.id);
    assert.equal(review.discovery.scope, "headless.media.search");
    assert.equal(review.discovery.projectId, projectId);
    assert.deepEqual(review.discovery.revision, expectedRevision);
    assert.deepEqual(review.plan.shots.map((s: any) => s.sourceIdentity.mediaId), [first.resource.id]);
    assert.equal(review.plan.shots[0].sourceIdentity.sourceDigest, first.resource.sourceDigest);
    await unlink(first.resource.source);
    assert.equal((await preview(first.resource.id)).next.action, "confirm-or-register");
    assert.equal((await client.callTool({ name: "editor.native.media.search", arguments: { query: "same.mp4" } })).isError, true);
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

test("production rough-cut tools expose digest-bound edit operations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-rough-cut-operations-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live",
    FRAMEKIT_AUTO_CONNECT: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_FCPXML_PATH: join(directory, "missing-project.fcpxml"),
    FRAMEKIT_STATE_DIR: directory,
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    ({ client, transport } = await connectProductionClient(here, environment));
    const tools = await client.listTools();
    for (const name of ["headless.rough-cut.preview", "headless.rough-cut.execute"]) {
      const tool = tools.tools.find((entry) => entry.name === name);
      assert.ok(tool, `${name} is registered`);
      assert.ok((tool.inputSchema as any).properties.operations, `${name} accepts edit operations`);
    }
    const publishPreview = tools.tools.find((entry) => entry.name === "artifact.publish.preview");
    assert.ok(publishPreview);
    assert.ok((publishPreview.inputSchema as any).properties.headlessExecutionId);
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless project media can be understood and planned without a Final Cut connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-analysis-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const sourcePath = join(directory, "source.mp4");
  const stateDirectory = join(directory, "state");
  const speechAnalyzer = await makeHeadlessSpeechAnalyzer(directory);
  const modelAssetPath = join(directory, "model.bin");
  const modelAssetBytes = Buffer.from("pinned model bytes"); await writeFile(modelAssetPath, modelAssetBytes);
  const modelAssetSha256 = createHash("sha256").update(modelAssetBytes).digest("hex");
  const vadAssetPath = join(directory, "vad.bin"); const vadAssetBytes = Buffer.from("pinned vad bytes"); await writeFile(vadAssetPath, vadAssetBytes);
  const vadAssetSha256 = createHash("sha256").update(vadAssetBytes).digest("hex");
  const audioAnalyzer = await makeFixedAnalyzer(directory, "audio", JSON.stringify({
    integratedLufs: -18,
    truePeakDb: -3,
    silenceMs: 0,
    analyzedDurationSeconds: 5,
  }));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live",
    FRAMEKIT_AUTO_CONNECT: "0",
    FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing-final-cut.sock"),
    FRAMEKIT_STATE_DIR: stateDirectory,
    FRAMEKIT_SPEECH_ANALYZER: speechAnalyzer,
    FRAMEKIT_SPEECH_ANALYZER_VERSION: "test-vad@1",
    FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model",
    FRAMEKIT_SPEECH_MODEL_ASSET_PATH: modelAssetPath,
    FRAMEKIT_SPEECH_MODEL_ASSET_SHA256: modelAssetSha256,
    FRAMEKIT_SILERO_VAD_MODEL: vadAssetPath,
    FRAMEKIT_SILERO_VAD_SHA256: vadAssetSha256,
    FRAMEKIT_SPEECH_REQUIRE_VAD: "1",
    FRAMEKIT_AUDIO_ANALYZER: audioAnalyzer,
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    await generateSegmentedSource(sourcePath, [{ color: "blue", duration: 5 }], 440);
    const unrelatedSource = {
      mediaId: "000-unrelated-project-media",
      source: join(directory, "unrelated.mp4"),
      sourceDigest: "f".repeat(64),
      mediaKind: "video",
      duration: 5,
    };
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(join(stateDirectory, "semantic-media-index.json"), JSON.stringify({
      schemaVersion: 1,
      entries: [{
        mediaId: unrelatedSource.mediaId,
        source: unrelatedSource.source,
        sourceIdentity: unrelatedSource,
        semantic: {
          subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [],
          usableRanges: [{ start: 0, end: 5 }], transcript: "highlight",
        },
        analysis: [{ capability: "speech", status: "analyzed" }],
        speech: {
          words: [{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }],
          vadSegments: [{ start: 0, end: 2, kind: "speech", confidence: 0.99 }],
        },
        analysisRevision: { id: "unrelated-revision", sequence: 1, timestamp: "2026-10-12T00:00:00.000Z" },
      }],
    }));
    ({ client, transport } = await connectProductionClient(here, environment));

    const connection = payload(await client.callTool({ name: "connection.status", arguments: {} }));
    assert.notEqual(connection.state, "ready");
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id;
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: {
      projectId,
      sourcePath,
      expectedRevision: created.timeline.revision,
    } }));

    const understanding = payload(await client.callTool({ name: "media.understand", arguments: {
      projectId,
      mediaId: registered.resource.id,
    } }));
    assert.equal(understanding.sourceIdentity.sourceDigest, registered.resource.sourceDigest);
    assert.equal(understanding.speech.capability, "transcription-plus-vad");
    assert.equal(understanding.audio.integratedLufs, -18);
    const pinArgs = { projectId, sequenceId: created.timeline.sequence.id, expectedRevision: registered.project.timeline.revision,
      mediaId: registered.resource.id, kind: "vad", range: { start: 0, end: 2 } };
    const pinned = payload(await client.callTool({ name: "headless.analysis.pin", arguments: pinArgs }));
    assert.equal(pinned.ref.kind, "vad");
    assert.equal(pinned.ref.provider.model, "fixture-model");
    assert.equal(pinned.ref.source.sourceDigest, registered.resource.sourceDigest);
    assert.deepEqual(payload(await client.callTool({ name: "headless.analysis.pin", arguments: pinArgs })).ref, pinned.ref);
    await writeFile(modelAssetPath, "changed model bytes");
    const changedModel = await client.callTool({ name: "headless.analysis.pin", arguments: pinArgs });
    assert.equal(changedModel.isError, true); assert.match(toolErrorText(changedModel), /ANALYZER_MODEL_CHANGED/);
    await writeFile(modelAssetPath, modelAssetBytes);
    await writeFile(vadAssetPath, "changed vad bytes");
    const changedVad = await client.callTool({ name: "headless.analysis.pin", arguments: pinArgs });
    assert.equal(changedVad.isError, true); assert.match(toolErrorText(changedVad), /ANALYZER_MODEL_CHANGED/);
    await writeFile(vadAssetPath, vadAssetBytes);
    assert.deepEqual(payload(await client.callTool({ name: "headless.analysis.pin", arguments: pinArgs })).ref, pinned.ref);
    const changedProvider = await connectProductionClient(here, { ...environment, FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "different-model" });
    try {
      const rejected = await changedProvider.client.callTool({ name: "headless.analysis.pin", arguments: pinArgs });
      assert.equal(rejected.isError, true);
      assert.match(toolErrorText(rejected), /ANALYSIS.*(PROVIDER|STALE)/);
    } finally { await changedProvider.client.close(); await changedProvider.transport.close(); }
    const missingProvider = await connectProductionClient(here, { ...environment, FRAMEKIT_SPEECH_ANALYZER: "" });
    try {
      const rejected = await missingProvider.client.callTool({ name: "headless.analysis.pin", arguments: pinArgs });
      assert.equal(rejected.isError, true);
      assert.match(toolErrorText(rejected), /ANALYSIS.*(PROVIDER|STALE)/);
    } finally { await missingProvider.client.close(); await missingProvider.transport.close(); }


    const stale = await client.callTool({ name: "headless.analysis.pin", arguments: { ...pinArgs, expectedRevision: { ...pinArgs.expectedRevision, sequence: 999 } } });
    assert.equal(stale.isError, true);

    assert.ok(understanding.analysis.every((status: any) => status.status === "analyzed" || status.status === "unavailable"));

    const directSpeech = payload(await client.callTool({ name: "speech.analyze", arguments: {
      projectId, mediaId: registered.resource.id, range: { start: 0, end: 3 },
    } }));
    assert.equal(directSpeech.sourceIdentity.sourceDigest, registered.resource.sourceDigest);
    assert.deepEqual(directSpeech.requestedRange, { start: 0, end: 3 });
    assert.equal(directSpeech.provider.version, "test-vad@1");
    assert.equal(directSpeech.words[0].text, "highlight");
    const directAudio = payload(await client.callTool({ name: "audio.analyze", arguments: {
      projectId, mediaId: registered.resource.id,
    } }));
    assert.equal(directAudio.sourceIdentity.sourceDigest, registered.resource.sourceDigest);
    assert.equal(directAudio.integratedLufs, -18);
    assert.equal(directAudio.signalScope, "source");

    const plan = payload(await client.callTool({ name: "rough-cut.plan", arguments: {
      projectId,
      query: "highlight",
      maxShots: 1,
    } }));
    assert.deepEqual(plan.revision, understanding.analysisRevision);
    assert.equal(plan.shots.length, 1);
    assert.equal(plan.shots[0].sourceIdentity.mediaId, registered.resource.id);
    assert.equal(plan.shots[0].evidence.vad.kind, "speech");
    assert.equal(plan.shots[0].evidence.audio.integratedLufs, -18);

    const preview = payload(await client.callTool({ name: "headless.rough-cut.preview", arguments: {
      projectId,
      sequenceId: created.timeline.sequence.id,
      plan,
      render: { outputPath: join(directory, "highlight.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      fcpxml: {
        path: join(directory, "highlight.fcpxml"),
        target: {
          provider: "final-cut",
          libraryUid: "codex-workflow-library",
          eventUid: "codex-workflow-event",
          projectUid: "codex-workflow-project",
          sequenceUid: "codex-workflow-sequence",
          materialization: "versioned",
        },
      },
    } }));
    const executed = payload(await client.callTool({ name: "headless.rough-cut.execute", arguments: {
      projectId,
      sequenceId: created.timeline.sequence.id,
      plan,
      render: preview.outputIntent.render,
      fcpxml: preview.outputIntent.fcpxml,
      approved: true,
      planDigest: preview.planDigest,
    } }));
    assert.equal(executed.committed, true);
    assert.deepEqual(executed.render.outcome.render.projectRevision, executed.after.timeline.revision);
    assert.deepEqual((executed.fcpxml as any).provenance.revision, executed.after.timeline.revision);
    const projects = payload(await client.callTool({ name: "headless.project.list", arguments: {} }));
    assert.ok(projects.some((project: any) => project.projectId === projectId));
    const reusedTarget = { projectId, sequenceId: created.timeline.sequence.id, expectedRevision: executed.after.timeline.revision };
    const reusedBrief = { schemaVersion: 1, id: "reuse-brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" },
      durationSeconds: { min: 1, max: 5 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [],
      speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "none" }, inferences: [], reviewPrompts: [] };
    const reusedDraft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...reusedTarget, brief: reusedBrief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...reusedTarget, expectedDigest: reusedDraft.record.digest, confirmed: true } }));
    const repinned = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pinArgs, expectedRevision: reusedTarget.expectedRevision, range: { start: 0, end: 5 } } })).ref;
    assert.notDeepEqual(repinned.analysisRevision, repinned.revision);
    const reusedClip = executed.after.timeline.sequence.occurrences.find((item: any) => item.mediaId === registered.resource.id);
    assert.ok(reusedClip);
    const reusedInput = { projectId, timelineId: reusedTarget.sequenceId, revision: reusedTarget.expectedRevision, occurrenceId: reusedClip.id, vadRef: repinned,
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music-plan", placement: { start: 0, end: 1 }, targetLane: -1,
        context: { speech: "present", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
    const reusedPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: reusedInput }));
    assert.equal(reusedPlan.status, "available", reusedPlan.reason);
    const oldPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: { ...reusedInput, vadRef: pinned.ref } }));
    assert.equal(oldPlan.status, "unavailable");
    const freshTimeline = emptyTimeline();
    freshTimeline.project.id = "decision-project"; freshTimeline.sequence.id = "decision-sequence";
    const freshSource = join(directory, "decision-source.mp4");
    await writeFile(freshSource, await readFile(sourcePath));
    const fresh = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: freshTimeline } }));
    const freshMedia = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: freshTimeline.project.id,
      sourcePath: freshSource, expectedRevision: fresh.timeline.revision } }));
    const placement = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId: freshTimeline.project.id,
      sequenceId: freshTimeline.sequence.id, expectedRevision: freshMedia.project.timeline.revision,
      operations: [{ type: "insert-occurrence", placement: "append", occurrence: { id: "decision-clip", name: "Interview", mediaId: freshMedia.resource.id,
        startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, track: 0, role: "video" } }] } }));
    const currentRevision = placement.after.timeline.revision;
    payload(await client.callTool({ name: "media.understand", arguments: { projectId: freshTimeline.project.id, mediaId: freshMedia.resource.id } }));
    const reviewTarget = { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, expectedRevision: currentRevision };
    const brief = { schemaVersion: 1, id: "production-brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" },
      durationSeconds: { min: 1, max: 5 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: ["intro"], excludedContent: [],
      sourceCoverage: [{ requirement: "intro", sourceId: freshMedia.resource.id, sourceDigest: freshMedia.resource.sourceDigest, start: 0, end: 1 }],
      speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const briefDraft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...reviewTarget, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...reviewTarget, expectedDigest: briefDraft.record.digest, confirmed: true } }));
    const newPin = { ...reviewTarget, mediaId: freshMedia.resource.id, range: { start: 0, end: 2 } };
    const speechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...newPin, kind: "speech" } })).ref;
    const vadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...newPin, kind: "vad" } })).ref;
    const beforePlan = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: freshTimeline.project.id } }));
    const decisionInput = {
      projectId: freshTimeline.project.id, timelineId: freshTimeline.sequence.id, revision: currentRevision, occurrenceId: "decision-clip", speechRef, vadRef,
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music-plan", placement: { start: 0, end: 1 }, targetLane: -1,
        context: { speech: "present", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } },
    };
    const decision = payload(await client.callTool({ name: "headless.decision.plan", arguments: decisionInput }));
    assert.equal(decision.status, "available", decision.reason);
    await writeFile(modelAssetPath, "changed model after pinning");
    const changedAssetDecision = payload(await client.callTool({ name: "headless.decision.plan", arguments: decisionInput }));
    assert.equal(changedAssetDecision.status, "unavailable");
    assert.match(changedAssetDecision.reason, /ANALYZER_MODEL_CHANGED/);
    await writeFile(modelAssetPath, modelAssetBytes);
    assert.equal(decision.plan.reviewRequired, true);
    assert.ok(decision.plan.decisions.some((item: any) => item.kind === "caption"));
    const captions = decision.plan.decisions.filter((item: any) => item.kind === "caption");
    const captionPreview = payload(await client.callTool({ name: "headless.decision.preview-captions", arguments: { ...decisionInput, planDigest: decision.plan.planDigest } }));
    assert.equal(captionPreview.scope, "headless-preview");
    assert.match(captionPreview.notice, /outline.*headless.*FCPXML/i);
    assert.deepEqual(captionPreview.preview.after.timeline.sequence.titles.map((title: any) => title.text), captions.map((item: any) => item.group.lines.join("\n")));
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: freshTimeline.project.id } })).timeline, beforePlan.timeline);
    const modelApproval = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...decisionInput, planDigest: decision.plan.planDigest } }));
    await writeFile(modelAssetPath, "changed after approval");
    const rejectedModel = await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: modelApproval.previewToken, approved: true } });
    assert.equal(rejectedModel.isError, true); assert.match(toolErrorText(rejectedModel), /STALE_DECISION_PLAN/);
    await writeFile(modelAssetPath, modelAssetBytes);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: freshTimeline.project.id } })).timeline, beforePlan.timeline);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: modelApproval.previewToken, approved: true } })).isError, true);
    const vadApproval = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...decisionInput, planDigest: decision.plan.planDigest } }));
    await writeFile(vadAssetPath, "changed vad after approval");
    const rejectedVad = await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: vadApproval.previewToken, approved: true } });
    assert.equal(rejectedVad.isError, true); assert.match(toolErrorText(rejectedVad), /STALE_DECISION_PLAN/);
    await writeFile(vadAssetPath, vadAssetBytes);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: freshTimeline.project.id } })).timeline, beforePlan.timeline);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: vadApproval.previewToken, approved: true } })).isError, true);
    const captionApproval = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...decisionInput, planDigest: decision.plan.planDigest } }));
    assert.deepEqual(captionApproval.preview.command.operations, captionPreview.preview.command.operations);
    const speechArtifactPath = join(stateDirectory, "analysis-artifacts", speechRef.artifactDigest.slice(7));
    const speechArtifact = await readFile(speechArtifactPath);
    await writeFile(speechArtifactPath, "changed after preview");
    const rejectedCaptions = await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: captionApproval.previewToken, approved: true } });
    assert.equal(rejectedCaptions.isError, true);
    await writeFile(speechArtifactPath, speechArtifact);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: freshTimeline.project.id } })).timeline, beforePlan.timeline);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: captionApproval.previewToken, approved: true } })).isError, true);
    const changedPlanningProvider = await connectProductionClient(here, { ...environment, FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "different-model" });
    try {
      const rejected = payload(await changedPlanningProvider.client.callTool({ name: "headless.decision.plan", arguments: decisionInput }));
      assert.equal(rejected.status, "unavailable");
      assert.match(rejected.reason, /PROVIDER/);
    } finally { await changedPlanningProvider.client.close(); await changedPlanningProvider.transport.close(); }
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: freshTimeline.project.id } })).timeline, beforePlan.timeline);
    const indexPath = join(stateDirectory, "semantic-media-index.json");
    const originalIndex = await readFile(indexPath, "utf8");
    const changedIndex = JSON.parse(originalIndex);
    const changedRecord = changedIndex.entries.find((entry: any) => entry.mediaId === freshMedia.resource.id);
    changedRecord.speech.words[0].text = "changed";
    await writeFile(indexPath, JSON.stringify(changedIndex));
    const staleDecision = payload(await client.callTool({ name: "headless.decision.plan", arguments: decisionInput }));
    assert.equal(staleDecision.status, "unavailable");
    assert.match(staleDecision.reason, /ANALYSIS_STALE/);
    await writeFile(indexPath, originalIndex);
    await writeFile(join(stateDirectory, "analysis-artifacts", speechRef.artifactDigest.slice(7)), "tampered");
    const tamperedDecision = payload(await client.callTool({ name: "headless.decision.plan", arguments: decisionInput }));
    assert.equal(tamperedDecision.status, "unavailable");
    assert.match(tamperedDecision.reason, /digest/i);
    await writeFile(speechArtifactPath, speechArtifact);
    const readyCaptions = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...decisionInput, planDigest: decision.plan.planDigest } }));
    const captionApplied = payload(await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: readyCaptions.previewToken, approved: true } }));
    assert.equal(captionApplied.status, "applied");
    const appliedTitle = captionApplied.edit.after.timeline.sequence.titles[0];
    assert.equal(appliedTitle.text, "highlight");
    assert.deepEqual(appliedTitle.startTime, captions[0].range.startTime);
    assert.deepEqual(appliedTitle.durationTime, captions[0].range.durationTime);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id, previewToken: readyCaptions.previewToken, approved: true } })).isError, true);
    const captionOutput = join(directory, "reviewed-captions.mp4");
    const captionRender = payload(await client.callTool({ name: "headless.render", arguments: { projectId: freshTimeline.project.id, sequenceId: freshTimeline.sequence.id,
      expectedRevision: captionApplied.edit.after.timeline.revision, parameters: { outputPath: captionOutput, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
    assert.equal(captionRender.status, "passed", JSON.stringify(captionRender));
    // Opt in to independent glyph recognition when Tesseract and English data are installed.
    if (process.env.FRAMEKIT_TEST_CAPTION_OCR === "1") {
      const sampledFrame = join(directory, "reviewed-caption-frame.png");
      await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", "0.8", "-i", captionOutput,
        "-frames:v", "1", "-vf", "scale=1280:720:flags=lanczos", "-y", sampledFrame]);
      const recognized = await execFileAsync(process.env.TESSERACT_BIN || "tesseract", [await realpath(sampledFrame), "stdout", "--psm", "7", "-l", "eng"]);
      assert.equal(recognized.stdout.trim().toLowerCase(), "highlight", "independent OCR must read the reviewed title in the rendered frame");
    }
    // The fixture word runs from 0.5 to 1.4 seconds: frames [15, 42) at 30 fps.
    for (const [frame, visible] of [[14, false], [15, true], [41, true], [42, false]] as const) {
      const { stdout } = await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", captionOutput,
        "-vf", `select=eq(n\\,${frame})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
      { encoding: "buffer", maxBuffer: 320 * 180 * 3 + 1024 });
      const pixels = stdout as unknown as Buffer;
      assert.equal(pixels.length, 320 * 180 * 3, `frame ${frame} must decode`);
      assert.equal(countBrightPixels(pixels) > 50, visible, `caption visibility at frame ${frame}`);
    }
    assert.ok(countBrightPixels(await readVideoFrame(captionOutput, 0.8)) > 50, "reviewed title must appear during the mapped range");
    assert.equal(countBrightPixels(await readVideoFrame(captionOutput, 0.2)), 0, "title must not appear before its mapped range");
    assert.equal(countBrightPixels(await readVideoFrame(captionOutput, 1.7)), 0, "title must not appear after its mapped range");
    await writeFile(sourcePath, "replaced source");
    const changedPin = await client.callTool({ name: "headless.analysis.pin", arguments: pinArgs });
    assert.equal(changedPin.isError, true);
    assert.match(toolErrorText(changedPin), /MEDIA_CHANGED/);
    for (const name of ["speech.analyze", "audio.analyze"]) {
      const changed = await client.callTool({ name, arguments: { projectId, mediaId: registered.resource.id } });
      assert.equal(changed.isError, true);
      assert.match(toolErrorText(changed), /MEDIA_CHANGED/);
    }
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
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
    assert.equal(unsampled.storyboard.total, 13);
    assert.equal(unsampled.storyboard.samples.length, 12);
    assert.equal((unsampledResult.content as any[])[1].type, "image");
    const resume = (storyboardCursor: string) => client!.callTool({ name: "headless.rough-cut.preview", arguments: { storyboardCursor } });
    const last = payload(await resume(unsampled.storyboard.nextCursor));
    assert.equal(last.planDigest, unsampled.planDigest);
    assert.equal(last.storyboard.samples.length, 1);
    assert.equal(last.storyboard.nextCursor, undefined);
    assert.equal(new Set([...unsampled.storyboard.samples, ...last.storyboard.samples].map(s => s.id)).size, 13);
    assert.deepEqual(payload(await resume(unsampled.storyboard.nextCursor)).storyboard.samples, last.storyboard.samples);
    assert.equal((await resume("00000000-0000-4000-8000-000000000000")).isError, true);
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

test("production brief verification fails silent and absent output without guessing masked music", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-brief-silent-output-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    const silentVideo = join(directory, "silent-video.mp4"); const silentMusic = join(directory, "silent-music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=green:s=320x180:r=30:d=2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-an", "-y", silentVideo]);
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2", "-c:a", "pcm_s16le", "-y", silentMusic]);
    connection = await connectProductionClient(here, environment); const { client } = connection;
    for (const kind of ["silent", "absent", "masked", "omitted"] as const) {
      const timeline = emptyTimeline(); timeline.project.id = `brief-${kind}`;
      const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
      const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
      const videoPath = kind === "masked" || kind === "omitted" ? join(directory, "fixture-red-440hz.mp4") : silentVideo;
      const video = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: videoPath, expectedRevision: created.timeline.revision } }));
      let revision = video.project.timeline.revision; let music: any;
      if (kind !== "absent" && kind !== "omitted") {
        music = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: silentMusic, expectedRevision: revision } }));
        revision = music.project.timeline.revision;
      }
      const edit = { schemaVersion: 1, clips: [{ id: "video", mediaId: video.resource.id, sourceStartTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" } }],
        ...(music ? { music: { id: "bed", mediaId: music.resource.id, sourceStartTime: { value: "0", timescale: "1" }, startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" }, gainDb: -24 } } : {}) };
      const args = { projectId, sequenceId, expectedRevision: revision, edit };
      const preview = payload(await client.callTool({ name: "headless.edit-json.preview", arguments: args }));
      const applied = payload(await client.callTool({ name: "headless.edit-json.execute", arguments: { ...args, approved: true, planDigest: preview.planDigest } }));
      revision = applied.after.timeline.revision; const target = { projectId, sequenceId, expectedRevision: revision };
      const brief = { schemaVersion: 1, id: `brief-${kind}`, version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" },
        durationSeconds: { min: 1, max: 3 }, aspectRatio: "16:9", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [],
        speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "background" }, captionPolicy: { kind: "specified", value: "none" }, inferences: [], reviewPrompts: [] };
      const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
      payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
      const outputPath = join(directory, `${kind}.mp4`);
      const rendered = payload(await client.callTool({ name: "headless.render", arguments: { ...target, parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
      assert.equal(rendered.status, "passed", JSON.stringify(rendered));
      const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "stream=codec_type,nb_read_frames", "-of", "json", outputPath])).stdout);
      assert.equal(Number(probe.streams.find((stream: any) => stream.codec_type === "video").nb_read_frames), 60);
      assert.equal(probe.streams.some((stream: any) => stream.codec_type === "audio"), kind !== "absent");
      if (kind === "silent") {
        const output = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-i", outputPath, "-map", "0:a:0", "-f", "s16le", "pipe:1"], { encoding: "buffer", maxBuffer: 1024 * 1024 });
        assert.ok((output.stdout as unknown as Buffer).every((byte) => byte === 0), "independently decoded audio must be digital zero");
      }
      const inspection = payload(await client.callTool({ name: "headless.brief.inspect-render", arguments: { ...target, renderId: rendered.renderId } }));
      const musicCheck = inspection.checks.find((check: any) => check.name === "music");
      assert.match(inspection.timelineMusic.notice, /not.*(audib|render)/i);
      assert.equal(inspection.timelineMusic.occurrences.length, kind === "silent" || kind === "masked" ? 1 : 0);
      if (kind === "silent" || kind === "masked") {
        assert.equal(inspection.timelineMusic.occurrences[0].occurrenceId, "bed");
        assert.equal(inspection.timelineMusic.occurrences[0].mediaId, music.resource.id);
        assert.equal(inspection.timelineMusic.occurrences[0].sourceDigest, music.resource.sourceDigest);
        assert.equal(inspection.timelineMusic.occurrences[0].sourceSignal, "silent", "the exact placed source range is digital silence");
        assert.deepEqual(inspection.timelineMusic.occurrences[0].durationTime, { value: "2", timescale: "1" });
      }
      if (kind === "masked" || kind === "omitted") {
        const samples = await readAudioWindow(outputPath, 0.5);
        assert.ok(toneAmplitude(samples, 440) > 0.01, "non-silent source audio must not be mistaken for audible music");
        assert.equal(inspection.status, "incomplete"); assert.equal(musicCheck.status, "unavailable");
        assert.match(musicCheck.detail, kind === "masked" ? /source range.*digital silence/i : /no music-role occurrence/i);
        assert.match(musicCheck.nextStep, /review/i);
      } else {
        assert.equal(inspection.status, "failed"); assert.equal(musicCheck.status, "does-not-match"); assert.equal(musicCheck.observed, kind);
      }
    }
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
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

test("production MCP reports an unavailable render as an error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-unavailable-mcp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    connection = await connectProductionClient(here, environment);
    const { client } = connection;
    const projectId = "mcp-headless-project"; const sequenceId = "mcp-headless-sequence";
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: {
      projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision,
    } }));
    const gapped = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: registered.project.timeline.revision,
      operations: [
        { type: "insert-occurrence", occurrence: occurrence("first", registered.resource.id) },
        { type: "insert-occurrence", occurrence: { ...occurrence("second", registered.resource.id), startTime: { value: "2", timescale: "1" } } },
      ],
    } }));
    const outputPath = join(directory, "unsupported-gap.mp4");
    const unavailable = await client.callTool({ name: "headless.render", arguments: {
      projectId, sequenceId, expectedRevision: gapped.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
    } });
    assert.equal(unavailable.isError, true, "an unavailable render is a tool-level error");
    const record = JSON.parse(toolErrorText(unavailable));
    assert.equal(record.status, "unavailable");
    assert.equal(record.outcome.error.code, "HEADLESS_RENDER_UNSUPPORTED");
    assert.equal(existsSync(outputPath), false);
    const stored = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: record.renderId } }));
    assert.equal(stored.status, "unavailable");
    assert.equal(stored.outcome.error.code, "HEADLESS_RENDER_UNSUPPORTED");
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, gapped.after.timeline);
  } finally {
    await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true });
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
    const motion = { expectedRevision: frameMetadata.revision, artifactDigest: frameMetadata.artifactDigest,
      centerSeconds: 0.5, radiusSeconds: 0.25 };
    const around = (fields = {}) => client!.callTool({ name: "headless.render.frames",
      arguments: { renderId: render.renderId, motion: { ...motion, ...fields } } });
    const evidence = payload(await around());
    assert.equal(evidence.artifactDigest, motion.artifactDigest);
    assert.equal(evidence.sequence, "sampled-stills");
    assert.deepEqual([...new Set(evidence.samples.map((item: any) => item.side))], ["before", "after"]);
    assert.equal(evidence.playback.status, "local");
    assert.equal(evidence.planDigest, undefined);
    assert.equal((await around({ artifactDigest: "sha256:" + "0".repeat(64) })).isError, true);
    assert.equal((await around({ expectedRevision: { ...motion.expectedRevision, id: "stale" } })).isError, true);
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
    assert.equal((await around()).isError, true);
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

test("headless rough-cut preview and execution preserve provenance and produce verified artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-rough-cut-"));
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    const service = new HeadlessProjectService({
      directory: join(directory, "projects"),
      mediaProbe: new FfmpegMediaMetadataProbe(),
      renderer: new FfmpegTimelineRenderer(),
      verifier: new FfmpegRenderVerifier(),
      clock: () => "2026-10-05T00:00:00.000Z",
    });
    const created = await service.create(emptyTimeline());
    const registered = await service.registerMedia(created.timeline.project.id, join(directory, "fixture-red-440hz.mp4"), created.timeline.revision);
    const source = registered.resource;
    const plan = {
      planner: { id: "framekit.rough-cut", version: 1 },
      revision: registered.project.timeline.revision,
      query: { query: "speech" },
      shots: [{
        order: 1,
        sourceIdentity: {
          mediaId: source.id,
          source: source.source!,
          sourceDigest: source.sourceDigest!,
          mediaKind: "video" as const,
          duration: 2,
        },
        range: { start: 0.25, end: 1.25 },
        confidence: 0.91,
        matchedProperties: ["query:speech"],
        rationale: "contains the approved speech highlight",
      }],
      warnings: [],
    };
    const request = {
      projectId: created.timeline.project.id,
      sequenceId: created.timeline.sequence.id,
      plan,
      render: {
        outputPath: join(directory, "rough-cut.mp4"),
        format: "mp4" as const,
        width: 320,
        height: 180,
        frameRate: { value: "30", timescale: "1" },
      },
      fcpxml: {
        path: join(directory, "rough-cut.fcpxml"),
        target: {
          provider: "final-cut" as const,
          libraryUid: "library-v017",
          eventUid: "event-v017",
          projectUid: "project-v017",
          sequenceUid: "sequence-v017",
        },
      },
    };
    // A render-only preview must not require invented Final Cut identifiers.
    const { fcpxml: omittedTarget, ...renderOnly } = request;
    const withoutExport = await service.previewRoughCut(renderOnly as any);
    assert.deepEqual(withoutExport.fcpxml, { status: "not-requested" });
    assert.equal(withoutExport.outputIntent.render.outputPath, request.render.outputPath);
    const withExport = await service.previewRoughCut(request);
    await assert.rejects(service.executeRoughCut({ ...renderOnly, approved: true, planDigest: withExport.planDigest } as any), /PLAN_MISMATCH/);
    await assert.rejects(service.executeRoughCut({ ...request, approved: true, planDigest: withoutExport.planDigest }), /PLAN_MISMATCH/);
    const reservation = join(directory, "projects", "canonical-recovery", "pending.json");
    await mkdir(dirname(reservation), { recursive: true });
    const reservationBytes = "synthetic retained reservation";
    await writeFile(reservation, reservationBytes);
    const reservationHardlink = join(directory, "reservation-hardlink.json");
    const reservationSymlink = join(directory, "reservation-symlink.json");
    await link(reservation, reservationHardlink);
    await symlink(reservation, reservationSymlink);
    // Static aliases beneath protected state are part of the protected subtree.
    const relocatedState = join(directory, "relocated-state");
    await mkdir(relocatedState, { recursive: true });
    const relocatedReservation = join(relocatedState, "pending.mp4");
    await writeFile(relocatedReservation, "synthetic reservation via directory link");
    const stateLink = join(directory, "projects", "relocated");
    await symlink(relocatedState, stateLink);
    await symlink(join(directory, "projects"), join(relocatedState, "cycle"));
    for (const path of [relocatedReservation, join(stateLink, "pending.mp4"), join(stateLink, "future.fcpxml")]) {
      await assert.rejects(service.previewRoughCut({ ...request, render: { ...request.render, outputPath: path, overwrite: true } }), /OUTPUT.*COLLISION/);
      await assert.rejects(service.render(created.timeline.project.id, created.timeline.sequence.id, { ...request.render, outputPath: path, overwrite: true }, registered.project.timeline.revision), /OUTPUT.*COLLISION/);
    }
    assert.equal(await readFile(relocatedReservation, "utf8"), "synthetic reservation via directory link");
    const unreadableLink = join(directory, "projects", "unresolved-state-link");
    await symlink(join(directory, "missing-state-target"), unreadableLink);
    await assert.rejects(service.previewRoughCut(request), /ENOENT/);
    await unlink(unreadableLink);

    const otherSource = join(directory, "other-project-source.mp4");
    await generateSegmentedSource(otherSource, [{ color: "blue", duration: 2 }], 440);
    const otherTimeline = emptyTimeline();
    otherTimeline.project.id = "other-project";
    const other = await service.create(otherTimeline);
    await service.registerMedia(other.timeline.project.id, otherSource, other.timeline.revision);
    // A valid project record may itself be a static symlink in the store.
    const otherProjectPath = join(directory, "projects", `${other.timeline.project.id}.json`);
    const relocatedProject = join(directory, "other-project-record.json");
    await rename(otherProjectPath, relocatedProject);
    await symlink(relocatedProject, otherProjectPath);
    const otherSourceLink = join(directory, "other-project-source-link.mp4");
    await link(otherSource, otherSourceLink);
    for (const path of [otherSource, otherSourceLink]) {
      await assert.rejects(service.previewRoughCut({ ...request, render: { ...request.render, outputPath: path, overwrite: true } }), /OUTPUT.*COLLISION/);
      await assert.rejects(service.render(created.timeline.project.id, created.timeline.sequence.id, { ...request.render, outputPath: path, overwrite: true }, registered.project.timeline.revision), /OUTPUT.*COLLISION/);
    }
    const protectedOutputs = [reservation, reservationHardlink, reservationSymlink, join(dirname(reservation), "new-artifact.fcpxml")];
    for (const path of protectedOutputs) {
      await assert.rejects(service.previewRoughCut({ ...request, fcpxml: { ...request.fcpxml, path, overwrite: true } }), /OUTPUT.*COLLISION/);
      await assert.rejects(service.exportFcpxml(created.timeline.project.id, created.timeline.sequence.id, registered.project.timeline.revision, path, request.fcpxml.target), /OUTPUT.*COLLISION/);
      await assert.rejects(service.render(created.timeline.project.id, created.timeline.sequence.id, { ...request.render, outputPath: path, overwrite: true }, registered.project.timeline.revision), /OUTPUT.*COLLISION/);
    }
    assert.equal(await readFile(reservation, "utf8"), reservationBytes);
    const hardlink = join(directory, "source-hardlink.mp4");
    const sourceAlias = join(directory, "source-symlink.mp4");
    await link(source.source!, hardlink);
    await symlink(source.source!, sourceAlias);
    for (const path of [source.source!, hardlink, sourceAlias, join(directory, "projects", `${created.timeline.project.id}.json`), request.render.outputPath]) {
      await assert.rejects(service.previewRoughCut({ ...request, fcpxml: { ...request.fcpxml, path, overwrite: true } }), /OUTPUT.*COLLISION/);
    }
    await assert.rejects(service.previewRoughCut({ ...request, render: { ...request.render, outputPath: source.source!, overwrite: true } }), /OUTPUT.*COLLISION/);
    const preview = await service.previewRoughCut(request);
    const collisionId = `${preview.planDigest}.approval`;
    const collisionPath = join(directory, "projects", `${collisionId}.json`);
    await rm(collisionPath);
    const collisionTimeline = emptyTimeline();
    collisionTimeline.project.id = collisionId;
    const collision = await service.create(collisionTimeline);
    await assert.rejects(service.previewRoughCut(request), /COLLISION|EXISTS/i);
    assert.deepEqual(await service.open(collisionId), collision);
    await rm(collisionPath);
    assert.equal((await service.previewRoughCut(request)).planDigest, preview.planDigest);
    assert.equal((await service.previewRoughCut(request)).planDigest, preview.planDigest);
    assert.equal(preview.before.timeline.sequence.occurrences.length, 0);
    assert.deepEqual(preview.after.timeline.sequence.occurrences[0]?.sourceStartTime, { value: "4", timescale: "15" });
    assert.equal(preview.after.timeline.sequence.occurrences[0]?.durationTime.value, "1");
    assert.deepEqual(preview.provenance[0]?.sourceRange.startTime, { value: "4", timescale: "15" });
    assert.deepEqual(preview.provenance[0]?.sourceRange.durationTime, { value: "1", timescale: "1" });
    assert.equal(preview.provenance[0]?.rationale, "contains the approved speech highlight");
    assert.equal(preview.outputIntent.fcpxml!.target.projectUid, "project-v017");
    await assert.rejects(
      service.executeRoughCut({ ...request, approved: false, planDigest: preview.planDigest }),
      /HEADLESS_ROUGH_CUT_APPROVAL_REQUIRED:/,
    );
    await assert.rejects(
      service.executeRoughCut({ ...request, approved: true, planDigest: "0".repeat(64) }),
      /HEADLESS_ROUGH_CUT_PLAN_MISMATCH:/,
    );
    await assert.rejects(
      service.previewRoughCut({ ...request, plan: { ...plan, revision: { ...plan.revision, sequence: plan.revision.sequence + 1 } } }),
      /HEADLESS_ROUGH_CUT_STALE_REVISION:/,
    );
    await assert.rejects(
      service.previewRoughCut({ ...request, plan: { ...plan, shots: [{ ...plan.shots[0]!, sourceIdentity: { ...plan.shots[0]!.sourceIdentity, sourceDigest: "f".repeat(64) } }] } }),
      /HEADLESS_ROUGH_CUT_SOURCE_MISMATCH:/,
    );

    await rm(collisionPath);
    for (const code of ["HEADLESS_STORYBOARD_SOURCE_CHANGED", "UNEXPECTED_RENDER_FAILURE"]) {
      const failing = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), storyboard: { render: async () => { throw new Error(`${code}: failure`); } } });
      await assert.rejects(failing.previewRoughCut(request, undefined, true), new RegExp(code));
      await assert.rejects(readFile(collisionPath), /ENOENT/);
    }
    const fallback = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(), clock: () => "2026-10-05T00:00:00.000Z", storyboard: { render: async () => { throw new Error("HEADLESS_STORYBOARD_UNSUPPORTED: composition"); } } });
    const fallbackPreview = await fallback.previewRoughCut(request, undefined, true);
    assert.equal(fallbackPreview.planDigest, preview.planDigest);
    assert.match(fallbackPreview.storyboardUnavailable!, /HEADLESS_STORYBOARD_UNSUPPORTED/);
    assert.equal(fallbackPreview.storyboard, undefined);

    const resumedAfterPreview = new HeadlessProjectService({
      directory: join(directory, "projects"),
      mediaProbe: new FfmpegMediaMetadataProbe(),
      renderer: new FfmpegTimelineRenderer(),
      verifier: new FfmpegRenderVerifier(),
    });
    const executed = await resumedAfterPreview.executeRoughCut({ ...request, approved: true, planDigest: fallbackPreview.planDigest });
    assert.equal(executed.committed, true);
    assert.equal(executed.render.status, "passed");
    assert.equal((executed.fcpxmlArtifact as any).verified, true);
    assert.deepEqual(executed.after.timeline.revision, executed.transaction.after.timeline.revision);
    assert.deepEqual((executed.render.outcome as any).render.projectRevision, executed.transaction.after.timeline.revision);
    assert.deepEqual((executed.fcpxml as any).provenance.revision, executed.transaction.after.timeline.revision);
    assert.equal(typeof (executed as any).executionId, "string");
    assert.equal(typeof (resumedAfterPreview as any).verifyPublishableRoughCut, "function");
    const executionId = (executed as any).executionId as string;
    const proof = await resumedAfterPreview.verifyPublishableRoughCut(executionId, request.fcpxml.path);
    // A legacy execution can refer to a project that predates connected-audio
    // stream-bound checks. Publication must not issue proof for that state.
    const legacyProofProject = await resumedAfterPreview.open(created.timeline.project.id);
    const legacyResource = structuredClone(legacyProofProject.timeline.resources[0]!);
    legacyResource.id = "legacy-unverified-audio";
    legacyResource.mediaKind = "audio";
    legacyResource.metadata = { durationTime: { value: "2", timescale: "1" }, streams: [{ kind: "audio", sampleRate: 48000, channels: 1 }] };
    legacyProofProject.timeline.resources.push(legacyResource);
    legacyProofProject.timeline.sequence.occurrences.push({ id: "legacy-music", name: "Legacy", mediaId: legacyResource.id,
      startTime: { value: "0", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, track: 1, role: "music" });
    const originalOpen = resumedAfterPreview.open;
    resumedAfterPreview.open = async () => structuredClone(legacyProofProject);
    try {
      await assert.rejects(resumedAfterPreview.verifyPublishableRoughCut(executionId, request.fcpxml.path), /audio stream bounds/);
      // Plausible but fabricated bounds must not turn an unobserved source into proof.
      legacyResource.metadata!.streams[0]!.sourceRange = { start: { value: "0", timescale: "1" }, duration: { value: "2", timescale: "1" } };
      await assert.rejects(resumedAfterPreview.verifyPublishableRoughCut(executionId, request.fcpxml.path), /MEDIA_METADATA_CHANGED/);
    } finally {
      resumedAfterPreview.open = originalOpen;
    }
    assert.equal(proof.sourceRevision.id, plan.revision.id);
    assert.equal(proof.canonicalRevision.id, executed.after.timeline.revision.id);
    assert.equal(proof.planDigest, preview.planDigest);
    assert.deepEqual(proof.renderer, (executed.render.outcome as any).plan.renderer);
    assert.equal(proof.destination.projectUid, (executed.fcpxml as any).destination.projectUid);
    assert.equal(proof.destination.sequenceUid, (executed.fcpxml as any).destination.sequenceUid);
    assert.deepEqual(proof.sourceMediaDigests, [{ source: source.source, sha256: source.sourceDigest }]);
    const renderedBytes = await readFile(request.render.outputPath);
    assert.deepEqual(proof.renderArtifact, {
      path: request.render.outputPath,
      digest: createHash("sha256").update(renderedBytes).digest("hex"),
      bytes: renderedBytes.length,
    });
    assert.equal("targetBinding" in proof, false);
    const restarted = new HeadlessProjectService({
      directory: join(directory, "projects"),
      mediaProbe: new FfmpegMediaMetadataProbe(),
      renderer: new FfmpegTimelineRenderer(),
      verifier: new FfmpegRenderVerifier(),
    });
    assert.deepEqual(await (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path), proof);
    // A render record is separate from the approved execution record. Even a
    // self-consistent digest must not authorize a different no-title render.
    const renderRecordPath = join(directory, "projects", `${executed.render.renderId}.json`);
    const originalRenderRecord = await readFile(renderRecordPath, "utf8");
    const stableRender = (value: any): string => value === null || typeof value !== "object" ? JSON.stringify(value)
      : Array.isArray(value) ? `[${value.map(stableRender).join(",")}]`
      : `{${Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stableRender(child)}`).join(",")}}`;
    for (const mutation of ["title", "target", "revision", "parameters", "output", "missing-verification", "artifact-digest", "artifact-path", "renderer", "renderer-all", "contract-version", "verification-required", "failed-check", "empty-checks"] as const) {
      const saved = JSON.parse(originalRenderRecord);
      if (mutation === "title") saved.outcome.plan.timeline.sequence.titles = [{ id: "injected", text: "not approved", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "2" }, lane: 1 }];
      if (mutation === "target") saved.outcome.plan.target.sequenceId = "other-sequence";
      if (mutation === "revision") saved.outcome.plan.projectRevision.sequence++;
      if (mutation === "parameters") saved.outcome.plan.parameters.width++;
      if (mutation === "output") saved.outcome.render.output.path = join(directory, "other.mp4");
      if (mutation === "missing-verification") delete saved.outcome.verification;
      if (mutation === "artifact-digest") saved.outcome.verification.artifact.fileDigest = "f".repeat(64);
      if (mutation === "artifact-path") delete saved.outcome.verification.artifact.path;
      if (mutation === "renderer") saved.outcome.render.renderer.id = "other-renderer";
      if (mutation === "renderer-all") {
        saved.outcome.plan.renderer.id = "other-renderer";
        saved.outcome.plan.capabilities.renderer.id = "other-renderer";
        saved.outcome.render.renderer.id = "other-renderer";
      }
      if (mutation === "contract-version") saved.outcome.render.contractVersion++;
      if (mutation === "verification-required") saved.outcome.render.verificationRequired = false;
      if (mutation === "failed-check") saved.outcome.verification.checks[0].passed = false;
      if (mutation === "empty-checks") saved.outcome.verification.checks = [];
      const { planDigest: _oldDigest, ...planBase } = saved.outcome.plan;
      saved.outcome.plan.planDigest = createHash("sha256").update(stableRender(planBase)).digest("hex");
      saved.outcome.render.planDigest = saved.outcome.plan.planDigest;
      await writeFile(renderRecordPath, JSON.stringify(saved));
      await assert.rejects(restarted.verifyPublishableRoughCut(executionId, request.fcpxml.path), /HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH/, mutation);
    }
    await writeFile(renderRecordPath, originalRenderRecord);
    assert.deepEqual(await restarted.verifyPublishableRoughCut(executionId, request.fcpxml.path), proof);
    const originalRender = await readFile(request.render.outputPath);
    const alteredRender = Buffer.from(originalRender);
    alteredRender[Math.floor(alteredRender.length / 2)]! ^= 1;
    await writeFile(request.render.outputPath, alteredRender);
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /HEADLESS_ROUGH_CUT_RENDER_CHANGED:/,
    );
    await rm(request.render.outputPath);
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /HEADLESS_ROUGH_CUT_RENDER_CHANGED:/,
    );
    await writeFile(request.render.outputPath, originalRender);
    assert.deepEqual(await (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path), proof);
    const relocatedRender = `${request.render.outputPath}.saved`;
    await rename(request.render.outputPath, relocatedRender);
    await symlink(relocatedRender, request.render.outputPath);
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /HEADLESS_ROUGH_CUT_RENDER_CHANGED:/,
    );
    await unlink(request.render.outputPath);
    await rename(relocatedRender, request.render.outputPath);
    assert.deepEqual(await (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path), proof);
    if (process.platform !== "win32") {
      await rename(request.render.outputPath, relocatedRender);
      await execFileAsync("mkfifo", [request.render.outputPath]);
      const result = (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path)
        .then(() => "unexpected success", (error: Error) => error.message);
      let timer: NodeJS.Timeout | undefined;
      const observed = await Promise.race([result, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("timed out"), 2000); })]);
      if (timer) clearTimeout(timer);
      if (observed === "timed out") {
        // Unblock a defective reader so the test can fail and clean up.
        const fifo = await open(request.render.outputPath, constants.O_RDWR | constants.O_NONBLOCK);
        await fifo.close();
        await result;
      }
      await unlink(request.render.outputPath);
      await rename(relocatedRender, request.render.outputPath);
      assert.match(observed, /HEADLESS_ROUGH_CUT_RENDER_CHANGED:/);
    }
    const originalSource = await readFile(source.source!);
    const alteredSource = Buffer.from(originalSource);
    alteredSource[Math.floor(alteredSource.length / 2)]! ^= 1;
    await writeFile(source.source!, alteredSource);
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /MEDIA_CHANGED:/,
    );
    await rm(source.source!);
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /MEDIA_MISSING:/,
    );
    await writeFile(source.source!, originalSource);
    assert.deepEqual(await (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path), proof);
    // Records predating either binding have valid checksums but cannot authorize publication.
    const executionPath = join(directory, "projects", `${executionId}.json`);
    const currentExecution = await readFile(executionPath, "utf8");
    const stable = (value: any): string => value === null || typeof value !== "object" ? JSON.stringify(value)
      : Array.isArray(value) ? `[${value.map(stable).join(",")}]`
      : `{${Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`;
    for (const missing of ["renderArtifact", "renderer"]) {
      const legacy = JSON.parse(currentExecution);
      delete legacy[missing];
      delete legacy.evidenceDigest;
      legacy.evidenceDigest = createHash("sha256").update(stable(legacy)).digest("hex");
      await writeFile(executionPath, JSON.stringify(legacy));
      await assert.rejects(
        (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
        /HEADLESS_ROUGH_CUT_RENDER_EVIDENCE_MISMATCH:/,
        missing,
      );
    }
    await writeFile(executionPath, currentExecution);
    assert.deepEqual(await (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path), proof);
    const savedXml = `${request.fcpxml.path}.saved`;
    await rename(request.fcpxml.path, savedXml);
    await symlink(savedXml, request.fcpxml.path);
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED:/,
    );
    await unlink(request.fcpxml.path);
    await rename(savedXml, request.fcpxml.path);
    assert.deepEqual(await (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path), proof);
    if (process.platform !== "win32") {
      await rename(request.fcpxml.path, savedXml);
      await execFileAsync("mkfifo", [request.fcpxml.path]);
      const result = (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path)
        .then(() => "unexpected success", (error: Error) => error.message);
      let timer: NodeJS.Timeout | undefined;
      const observed = await Promise.race([result, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("timed out"), 2000); })]);
      if (timer) clearTimeout(timer);
      if (observed === "timed out") {
        const fifo = await open(request.fcpxml.path, constants.O_RDWR | constants.O_NONBLOCK);
        await fifo.close();
        await result;
      }
      await unlink(request.fcpxml.path);
      await rename(savedXml, request.fcpxml.path);
      assert.match(observed, /HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED:/);
    }
    const originalXml = await readFile(request.fcpxml.path);
    const alteredXml = Buffer.from(originalXml);
    alteredXml[Math.floor(alteredXml.length / 2)]! ^= 1;
    await writeFile(request.fcpxml.path, alteredXml);
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED:/,
    );
    await writeFile(request.fcpxml.path, originalXml);
    const inspectRender = restarted.inspectRender.bind(restarted);
    (restarted as any).inspectRender = async (id: string) => {
      const inspected = await inspectRender(id);
      await writeFile(request.fcpxml.path, alteredXml);
      return inspected;
    };
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED:/,
    );
    (restarted as any).inspectRender = inspectRender;
    await writeFile(request.fcpxml.path, originalXml);
    await writeFile(request.fcpxml.path, "tampered FCPXML");
    await assert.rejects(
      (restarted as any).verifyPublishableRoughCut(executionId, request.fcpxml.path),
      /HEADLESS_ROUGH_CUT_ARTIFACT_CHANGED:/,
    );
    assert.equal(await readFile(request.fcpxml.path, "utf8"), "tampered FCPXML");
    const secondRequest = {
      ...request,
      plan: { ...plan, revision: executed.after.timeline.revision },
      render: { ...request.render, outputPath: join(directory, "second.mp4") },
      fcpxml: { ...request.fcpxml, path: join(directory, "second.fcpxml") },
    };
    const secondPreview = await resumedAfterPreview.previewRoughCut(secondRequest);
    assert.equal(secondPreview.after.timeline.sequence.occurrences.length, 2);
    assert.notEqual(secondPreview.provenance[0]?.occurrenceId, preview.provenance[0]?.occurrenceId);
    const secondExecuted = await resumedAfterPreview.executeRoughCut({ ...secondRequest, approved: true, planDigest: secondPreview.planDigest });
    assert.equal(secondExecuted.committed, true);
    assert.equal(secondExecuted.render.status, "passed");
    assert.equal((secondExecuted.fcpxmlArtifact as any).verified, true);
    assert.equal((await service.open(created.timeline.project.id)).timeline.revision.sequence, registered.project.timeline.revision.sequence + 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rough-cut history failure reports the committed revision without execution proof", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-rough-cut-history-failure-"));
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    const projects = join(directory, "projects");
    const service = new HeadlessProjectService({ directory: projects, mediaProbe: new FfmpegMediaMetadataProbe(), renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier() });
    const created = await service.create(emptyTimeline());
    const registered = await service.registerMedia(created.timeline.project.id, join(directory, "fixture-red-440hz.mp4"), created.timeline.revision);
    const source = registered.resource;
    const request = {
      projectId: created.timeline.project.id, sequenceId: created.timeline.sequence.id,
      plan: { planner: { id: "framekit.rough-cut", version: 1 }, revision: registered.project.timeline.revision, query: { query: "speech" }, shots: [{ order: 1, sourceIdentity: { mediaId: source.id, source: source.source!, sourceDigest: source.sourceDigest!, mediaKind: "video" as const, duration: 2 }, range: { start: 0.25, end: 1.25 }, confidence: 0.9, matchedProperties: ["query:speech"], rationale: "selected" }], warnings: [] },
      render: { outputPath: join(directory, "rough-cut.mp4"), format: "mp4" as const, width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
      fcpxml: { path: join(directory, "rough-cut.fcpxml"), target: { provider: "final-cut" as const, libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence" } },
    };
    const preview = await service.previewRoughCut(request);
    (service as any).saveRoughCutExecution = async () => { throw new Error("injected history failure"); };
    let message = "";
    await assert.rejects(service.executeRoughCut({ ...request, approved: true, planDigest: preview.planDigest }), (error: unknown) => {
      message = String(error);
      return /HEADLESS_ROUGH_CUT_HISTORY_UNCONFIRMED/.test(message);
    });
    assert.match(message, /reinspect.*before retry/i);
    assert.match(message, /no execution.*publish proof/i);
    const details = JSON.parse(message.slice(message.indexOf("{")));
    assert.equal(details.projectId, request.projectId);
    assert.equal(details.sequenceId, request.sequenceId);
    assert.match(details.executionId, /^rough-cut-/);
    const reopened = await new HeadlessProjectService({ directory: projects, mediaProbe: new FfmpegMediaMetadataProbe() }).open(request.projectId);
    assert.deepEqual(details.committedRevision, reopened.timeline.revision);
    assert.equal(reopened.timeline.revision.sequence, registered.project.timeline.revision.sequence + 1);
    await assert.rejects(service.verifyPublishableRoughCut(details.executionId, request.fcpxml.path), /HEADLESS_ROUGH_CUT_EXECUTION_NOT_FOUND/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("render and rough-cut execution history cannot replace projects with matching IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-history-collision-"));
  try {
    const service = new HeadlessProjectService({ directory });
    const cases = [
      { id: "render-00000000-0000-4000-8000-000000000001", method: "saveRender", field: "renderId" },
      { id: "rough-cut-00000000-0000-4000-8000-000000000002", method: "saveRoughCutExecution", field: "executionId" },
    ];
    for (const { id, method, field } of cases) {
      const timeline = emptyTimeline();
      timeline.project.id = id;
      const original = await service.create(timeline);
      await assert.rejects((service as any)[method]({ [field]: id }), /COLLISION|EXISTS/i);
      assert.deepEqual(await service.open(id), original);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("storyboard rejects stale media and cleans up after cancellation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-storyboard-test-"));
  try {
    const source = join(directory, "source.mp4");
    await generateVideoAtFrameRate(source, 30, 2);
    const sourceDigest = createHash("sha256").update(await readFile(source)).digest("hex");
    const timeline = emptyTimeline();
    timeline.sequence.durationTime = { value: "1", timescale: "1" };
    timeline.sequence.occurrences = [occurrence("shot", "media")];
    timeline.resources = [{ id: "media", name: "source", mediaKind: "video", source, sourceKind: "local-file", sourceDigest }];
    const renderer = new FfmpegStoryboardRenderer({ temporaryDirectory: directory });
    const alreadyCancelled = new AbortController();
    alreadyCancelled.abort();
    await assert.rejects(renderer.render(timeline, { width: 320, height: 180 }, alreadyCancelled.signal), /abort/i);
    const result = await renderer.render(timeline, { width: 320, height: 180 });
    assert.equal(result.samples[0]?.sourceDigest, sourceDigest);
    assert.equal(result.samples[0]?.sourceSeconds, 0);
    assert.ok(Buffer.from(result.data, "base64").length > 100);
    assert.equal((await readdir(directory)).filter((name) => name.startsWith("framekit-storyboard-")).length, 0);
    const missingGlyph = structuredClone(timeline);
    missingGlyph.sequence.titles = [{ id: "missing-glyph", text: "A\u{10ffff}", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, lane: 1 }];
    const fontPath = join(directory, "font.otf");
    await writeFile(fontPath, Buffer.from(await readFile(join(process.cwd(), "tests/fixtures/fonts/noto-sans-jp-test.otf.base64"), "utf8"), "base64"));
    const priorFont = process.env.FRAMEKIT_RENDER_FONT;
    try {
      process.env.FRAMEKIT_RENDER_FONT = relative(process.cwd(), fontPath);
      await assert.rejects(renderer.render(missingGlyph, { width: 320, height: 180 }), /selected font lacks glyph U\+10FFFF/i);
      const supported = structuredClone(missingGlyph);
      supported.sequence.titles![0]!.text = "A日";
      assert.ok(Buffer.from((await renderer.render(supported, { width: 320, height: 180 })).data, "base64").length > 100);
    } finally {
      if (priorFont === undefined) delete process.env.FRAMEKIT_RENDER_FONT;
      else process.env.FRAMEKIT_RENDER_FONT = priorFont;
    }
    const oversized = structuredClone(timeline);
    oversized.sequence.occurrences = Array.from({ length: 13 }, (_, index) => ({ ...occurrence(`shot-${index}`, "media"), startTime: { value: String(index), timescale: "1" } }));
    await assert.rejects(renderer.render(emptyTimeline(), { width: 320, height: 180 }), /HEADLESS_STORYBOARD_LIMIT/);
    for (const total of [1, 12, 13, 41]) {
      const count = total === 41 ? 40 : total;
      oversized.sequence.occurrences = Array.from({ length: count }, (_, index) => ({
        ...occurrence(`shot-${index}`, "media"), startTime: { value: String(index), timescale: "1" },
      }));
      oversized.sequence.durationTime = { value: String(count), timescale: "1" };
      oversized.sequence.titles = total === 41 ? [{ id: "boundary", text: "A", startTime: { value: "11", timescale: "1" },
        durationTime: { value: "1", timescale: "1" }, lane: 1 }] : [];
      const seen: string[] = [];
      for (let offset = 0; offset < total; offset += 12) {
        const page = await renderer.render(oversized, { width: 320, height: 180 }, undefined, offset);
        assert.equal(page.total, total);
        assert.equal(page.samples.length, Math.min(12, total - offset));
        assert.ok(Buffer.from(page.data, "base64").length > 100);
        seen.push(...page.samples.map(sample => sample.id));
      }
      const expected = oversized.sequence.occurrences.map(clip => clip.id);
      if (total === 41) expected.splice(12, 0, "boundary");
      assert.deepEqual(seen, expected);
      await assert.rejects(renderer.render(oversized, { width: 320, height: 180 }, undefined, total), /STORYBOARD_LIMIT/);
    }
    await assert.rejects(new FfmpegStoryboardRenderer({ temporaryDirectory: directory, ffmpegPath: join(directory, "missing-ffmpeg") }).render(timeline, { width: 320, height: 180 }), (error: unknown) => error instanceof Error && /^DEPENDENCY_MISSING:.*ffmpeg/.test(error.message) && !/ENOENT|spawn/.test(error.message));
    const failing = join(directory, "failing-ffmpeg");
    await writeFile(failing, "#!/usr/bin/env node\nprocess.exit(2);\n");
    await chmod(failing, 0o755);
    await assert.rejects(new FfmpegStoryboardRenderer({ temporaryDirectory: directory, ffmpegPath: failing }).render(timeline, { width: 320, height: 180 }));
    assert.equal((await readdir(directory)).filter((name) => name.startsWith("framekit-storyboard-")).length, 0);

    // No cached image may be reused after the source bytes change.
    await writeFile(source, "changed");
    await assert.rejects(renderer.render(timeline, { width: 320, height: 180 }), /HEADLESS_STORYBOARD_SOURCE_CHANGED/);
    await generateVideoAtFrameRate(source, 30, 2);
    timeline.resources[0]!.sourceDigest = createHash("sha256").update(await readFile(source)).digest("hex");
    const changing = join(directory, "changing-ffmpeg");
    await writeFile(changing, `#!/usr/bin/env node\nconst { spawnSync } = require('node:child_process'); const { appendFileSync } = require('node:fs'); const result = spawnSync('ffmpeg', process.argv.slice(2)); appendFileSync(${JSON.stringify(source)}, 'changed'); process.exit(result.status ?? 1);\n`);
    await chmod(changing, 0o755);
    await assert.rejects(new FfmpegStoryboardRenderer({ temporaryDirectory: directory, ffmpegPath: changing }).render(timeline, { width: 320, height: 180 }), /HEADLESS_STORYBOARD_SOURCE_CHANGED/);
    assert.equal((await readdir(directory)).filter((name) => name.startsWith("framekit-storyboard-")).length, 0);
    await generateVideoAtFrameRate(source, 30, 2);
    timeline.resources[0]!.sourceDigest = createHash("sha256").update(await readFile(source)).digest("hex");
    const slow = join(directory, "slow-ffmpeg");
    await writeFile(slow, "#!/usr/bin/env node\nsetTimeout(() => process.exit(0), 30000);\n");
    await chmod(slow, 0o755);
    const controller = new AbortController();
    const pending = new FfmpegStoryboardRenderer({ temporaryDirectory: directory, ffmpegPath: slow }).render(timeline, { width: 320, height: 180 }, controller.signal);
    const timer = setTimeout(() => controller.abort(), 200);
    await assert.rejects(pending, /abort/i);
    clearTimeout(timer);
    assert.equal((await readdir(directory)).filter((name) => name.startsWith("framekit-storyboard-")).length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("inferred rough-cut ranges align duration to the sequence frame grid", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headless-rough-cut-frame-grids-"));
  const sourcePath = join(directory, "source-24fps.mp4");
  try {
    await generateVideoAtFrameRate(sourcePath, 24, 2);
    const timeline = emptyTimeline();
    timeline.sequence.frameDuration = { value: "1", timescale: "30" };
    const service = new HeadlessProjectService({
      directory: join(directory, "projects"),
      mediaProbe: new FfmpegMediaMetadataProbe(),
    });
    const created = await service.create(timeline);
    const registered = await service.registerMedia(created.timeline.project.id, sourcePath, created.timeline.revision);
    const source = registered.resource;
    assert.deepEqual(source.metadata?.streams.find((stream) => stream.kind === "video")?.frameRate, {
      value: "24",
      timescale: "1",
    });
    const sourceDuration = Number(source.metadata!.durationTime.value) / Number(source.metadata!.durationTime.timescale);
    const makeRequest = (range: { start: number; end: number }) => ({
      projectId: created.timeline.project.id,
      sequenceId: created.timeline.sequence.id,
      plan: {
        planner: { id: "framekit.rough-cut", version: 1 },
        revision: registered.project.timeline.revision,
        query: { query: "frame grid" },
        shots: [{
          order: 1,
          sourceIdentity: {
            mediaId: source.id,
            source: source.source!,
            sourceDigest: source.sourceDigest!,
            mediaKind: "video" as const,
            duration: sourceDuration,
          },
          range,
          confidence: 0.9,
          matchedProperties: ["query:frame grid"],
          rationale: "verify common source and sequence frame timing",
        }],
        warnings: [],
      },
      render: {
        outputPath: join(directory, "rough-cut.mp4"),
        format: "mp4" as const,
        width: 320,
        height: 180,
        frameRate: { value: "30", timescale: "1" },
      },
      fcpxml: {
        path: join(directory, "rough-cut.fcpxml"),
        target: {
          provider: "final-cut" as const,
          libraryUid: "library-frame-grid",
          eventUid: "event-frame-grid",
          projectUid: "project-frame-grid",
          sequenceUid: "sequence-frame-grid",
        },
      },
    });

    await assert.rejects(service.previewRoughCut(makeRequest({ start: 0, end: 0.75 }), undefined, true), /HEADLESS_STORYBOARD_UNAVAILABLE/);
    const preview = await service.previewRoughCut(makeRequest({ start: 0, end: 0.75 }));
    assert.deepEqual(preview.after.timeline.sequence.occurrences[0]?.durationTime, { value: "23", timescale: "30" });
    assert.deepEqual(preview.provenance[0]?.sourceRange.durationTime, { value: "23", timescale: "30" });

    // Keep visual selections inside the observation in the asset clock.
    const visualRequest = (start: number, end: number, exact = false) => {
      const request = makeRequest({ start, end });
      if (exact) Object.assign(request.plan.shots[0]!.range, {
        startTime: { value: String(Math.round(start * 1000)), timescale: "1000" },
        durationTime: { value: String(Math.round((end - start) * 1000)), timescale: "1000" },
      });
      Object.assign(request.plan.shots[0]!, { visualEvidence: {
        kind: "scene", id: "measured", analyzer: { id: "fixture", provider: "fixture" }, confidence: 0.9,
      } });
      return request;
    };
    for (const [start, end] of [[0.04, 0.22], [0.08, 0.19]] as const) {
      for (const exact of [false, true]) {
        const result = await service.previewRoughCut(visualRequest(start, end, exact));
        const shot = result.provenance[0]!.sourceRange;
        const exportedStart = rationalSeconds(result.after.timeline.sequence.occurrences[0]!.sourceStartTime!);
        const duration = rationalSeconds(shot.durationTime!);
        assert.ok(shot.start >= start && shot.end <= end && duration > 0);
        assert.ok(exportedStart >= start && exportedStart + duration <= end + 1e-10);
      }
    }
    const single = await service.previewRoughCut(visualRequest(0.08, 0.12));
    assert.deepEqual(single.provenance[0]!.sourceRange.startTime, { value: "1", timescale: "12" });
    assert.deepEqual(single.provenance[0]!.sourceRange.durationTime, { value: "1", timescale: "30" });
    await assert.rejects(service.previewRoughCut(visualRequest(0.08, 0.11)), /HEADLESS_ROUGH_CUT_RANGE_INVALID/);

    // 24 fps and 24000/1001 fps share a frame only every 41.7 seconds.
    // A short valid range must not be rounded to that common interval.
    const fractionalTimeline = emptyTimeline();
    fractionalTimeline.sequence.frameDuration = { value: "1001", timescale: "24000" };
    const fractionalService = new HeadlessProjectService({ directory: join(directory, "fractional-projects"), mediaProbe: new FfmpegMediaMetadataProbe() });
    const fractionalCreated = await fractionalService.create(fractionalTimeline);
    const fractionalRegistered = await fractionalService.registerMedia(fractionalCreated.timeline.project.id, sourcePath, fractionalCreated.timeline.revision);
    const fractionalRequest = makeRequest({ start: 0, end: 0.75 });
    fractionalRequest.render.frameRate = { value: "24000", timescale: "1001" };
    fractionalRequest.projectId = fractionalCreated.timeline.project.id;
    fractionalRequest.sequenceId = fractionalCreated.timeline.sequence.id;
    fractionalRequest.plan.revision = fractionalRegistered.project.timeline.revision;
    fractionalRequest.plan.shots[0]!.sourceIdentity.mediaId = fractionalRegistered.resource.id;
    const fractionalPreview = await fractionalService.previewRoughCut(fractionalRequest);
    assert.deepEqual(fractionalPreview.after.timeline.sequence.occurrences[0]?.durationTime, { value: "3003", timescale: "4000" });
    const nearEnd = await fractionalService.previewRoughCut({ ...fractionalRequest, plan: { ...fractionalRequest.plan, shots: [{ ...fractionalRequest.plan.shots[0]!, range: { start: 1.5, end: sourceDuration } }] } });
    assert.ok(rationalSeconds(nearEnd.provenance[0]!.sourceRange.startTime!) + rationalSeconds(nearEnd.provenance[0]!.sourceRange.durationTime!) <= sourceDuration);

    // A fractional sequence can reach the asset boundary without moving its in-point.
    const longSourcePath = join(directory, "long-source.mp4");
    await generateVideoAtFrameRate(longSourcePath, 24, 1002 / 24);
    const longRegistered = await fractionalService.registerMedia(fractionalCreated.timeline.project.id, longSourcePath, fractionalRegistered.project.timeline.revision);
    const longSource = longRegistered.resource;
    const longDuration = rationalSeconds(longSource.metadata!.durationTime);
    const longRequest = { ...fractionalRequest, plan: { ...fractionalRequest.plan, revision: longRegistered.project.timeline.revision, shots: [{ ...fractionalRequest.plan.shots[0]!, sourceIdentity: { mediaId: longSource.id, source: longSource.source!, sourceDigest: longSource.sourceDigest!, mediaKind: "video" as const, duration: longDuration }, range: { start: 1 / 24, end: longDuration } }] } };
    const longPreview = await fractionalService.previewRoughCut(longRequest);
    const compiled = compileTimelineIrToFcpxml(longPreview.after.timeline, { target: longRequest.fcpxml.target });
    const clip = compiled.xml.match(/<asset-clip\b[^>]*>/)?.[0];
    assert.ok(clip);
    const start = clip.match(/\bstart="(\d+)(?:\/(\d+))?s"/)?.slice(1);
    const duration = clip.match(/\bduration="(\d+)(?:\/(\d+))?s"/)?.slice(1);
    assert.ok(start && duration);
    const renderedEnd = Number(start[0]) / Number(start[1] ?? 1) + Number(duration[0]) / Number(duration[1] ?? 1);
    assert.ok(renderedEnd <= longDuration, `exported source end ${renderedEnd} exceeds ${longDuration}`);

    await assert.rejects(
      service.previewRoughCut(makeRequest({ start: -0.01, end: 0.75 })),
      /HEADLESS_ROUGH_CUT_RANGE_INVALID: source range must be finite and non-empty/,
    );
    await assert.rejects(
      service.previewRoughCut(makeRequest({ start: sourceDuration - 0.5, end: sourceDuration + 0.01 })),
      /HEADLESS_ROUGH_CUT_RANGE_INVALID: source range exceeds/,
    );

    let startSampling!: () => void;
    let finishSampling!: () => void;
    const started = new Promise<void>((resolve) => { startSampling = resolve; });
    const finish = new Promise<void>((resolve) => { finishSampling = resolve; });
    const concurrent = new HeadlessProjectService({
      directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(),
      storyboard: { render: async () => { startSampling(); await finish; return { data: "", mimeType: "image/png", samples: [], limitations: [] }; } },
    });
    const approvalsBefore = (await readdir(join(directory, "projects"))).filter((name) => name.endsWith(".approval.json")).sort();
    const pending = concurrent.previewRoughCut(makeRequest({ start: 0, end: 0.5 }));
    await started;
    await service.executeEdit(created.timeline.project.id, {
      schemaVersion: 1, expectedRevision: registered.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: occurrence("concurrent", source.id) }],
    }, created.timeline.sequence.id);
    finishSampling();
    await assert.rejects(pending, /HEADLESS_ROUGH_CUT_STALE_REVISION/);
    assert.deepEqual((await readdir(join(directory, "projects"))).filter((name) => name.endsWith(".approval.json")).sort(), approvalsBefore);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function emptyTimeline(): TimelineIr {
  return {
    schemaVersion: 1,
    project: { id: "mcp-headless-project", name: "MCP Headless Project" },
    sequence: { id: "mcp-headless-sequence", name: "Master", durationTime: { value: "0", timescale: "1" }, frameDuration: { value: "1", timescale: "30" }, occurrences: [], storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
    resources: [],
    revision: { id: "mcp-revision-0", sequence: 0, timestamp: "2026-10-05T00:00:00.000Z" },
  };
}

function occurrence(id: string, mediaId: string) {
  return { id, name: id, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, track: 0, role: "video" as const, mediaId };
}

function payload(result: unknown): any {
  const value = result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
  assert.equal(value.isError, undefined);
  assert.equal(value.content?.[0]?.type, "text");
  return JSON.parse(value.content?.[0]?.text ?? "null");
}

function toolErrorText(result: unknown): string {
  const value = result as { content?: Array<{ type?: string; text?: string }> };
  return value.content?.[0]?.type === "text" ? value.content[0].text ?? "" : "";
}

async function connectProductionClient(here: string, environment: Record<string, string>): Promise<{ client: Client; transport: StdioClientTransport }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT
      ? [process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT]
      : ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
    env: environment,
    stderr: "pipe",
  });
  const client = new Client({ name: "headless-project-production-stdio-test", version: "0.1.0" });
  await client.connect(transport);
  return { client, transport };
}

async function makeHeadlessSpeechAnalyzer(directory: string): Promise<string> {
  const analyzerPath = join(directory, "speech-analyzer.mjs");
  await writeFile(analyzerPath, [
    "#!/usr/bin/env node",
    'let input = "";',
    'for await (const chunk of process.stdin) input += chunk;',
    "const request = JSON.parse(input);",
    "const range = request.range ?? { start: 0, end: request.media.duration };",
    "process.stdout.write(JSON.stringify({",
    "  schemaVersion: 1,",
    "  mediaId: request.media.mediaId,",
    "  sourceIdentity: request.media,",
    "  requestedRange: range,",
    "  observedRange: range,",
    "  revision: request.revision,",
    '  provider: { id: "command.speech", provider: "command", version: "test-vad@1" },',
    '  words: [{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }],',
    '  vadSegments: [{ start: 0, end: 2, kind: "speech", confidence: 0.99 }],',
    '  sourceTimebase: { value: "1", timescale: "1000" },',
    "}));",
  ].join("\n"));
  await chmod(analyzerPath, 0o755);
  return analyzerPath;
}

async function makeFixedAnalyzer(directory: string, name: string, output: string): Promise<string> {
  const analyzerPath = join(directory, `${name}-analyzer.mjs`);
  await writeFile(analyzerPath, [
    "#!/usr/bin/env node",
    `process.stdout.write(${JSON.stringify(output)});`,
  ].join("\n"));
  await chmod(analyzerPath, 0o755);
  return analyzerPath;
}

async function generateSegmentedSource(
  path: string,
  segments: Array<{ color: string; duration: number }>,
  frequency: number,
  quietWindow?: [number, number],
): Promise<void> {
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  for (const segment of segments) {
    args.push("-f", "lavfi", "-i", `color=c=${segment.color}:s=320x180:r=30:d=${segment.duration}`);
  }
  const audioIndex = segments.length;
  const duration = segments.reduce((total, segment) => total + segment.duration, 0);
  args.push("-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`);
  args.push(
    "-filter_complex", `${segments.map((_, index) => `[${index}:v]`).join("")}concat=n=${segments.length}:v=1:a=0[outv]`,
    "-map", "[outv]", "-map", `${audioIndex}:a`, "-t", String(duration),
    ...(quietWindow ? ["-af", `volume=0:enable='between(t,${quietWindow[0]},${quietWindow[1]})'`] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", path,
  );
  await execFileAsync("ffmpeg", args);
}

async function generateVideoAtFrameRate(path: string, frameRate: number, duration: number): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=red:s=320x180:r=${frameRate}:d=${duration}`,
    "-an", "-t", String(duration), "-c:v", "libx264", "-preset", "ultrafast",
    "-threads", "1", "-pix_fmt", "yuv420p", path,
  ]);
}

async function readVideoFrame(path: string, seconds: number): Promise<Buffer> {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-ss", String(seconds), "-i", path,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { encoding: "buffer", maxBuffer: 320 * 180 * 3 + 1024 });
  return stdout as unknown as Buffer;
}

async function readAudioWindow(path: string, seconds: number): Promise<Float32Array> {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-ss", String(seconds), "-t", "0.5", "-i", path,
    "-vn", "-f", "f32le", "-ac", "1", "-ar", "48000", "pipe:1",
  ], { encoding: "buffer", maxBuffer: 48_000 * 4 + 1024 });
  const buffer = stdout as unknown as Buffer;
  return new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));
}

function assertPixelDominates(frame: Buffer, color: "red" | "blue" | "green" | "yellow"): void {
  assert.equal(frame.length, 320 * 180 * 3);
  const offset = (10 * 320 + 10) * 3;
  const [red, green, blue] = [frame[offset]!, frame[offset + 1]!, frame[offset + 2]!];
  if (color === "red") assert.ok(red > blue + 100 && red > green + 100, `expected red source content, got RGB ${red},${green},${blue}`);
  if (color === "blue") assert.ok(blue > red + 100 && blue > green + 100, `expected blue source content, got RGB ${red},${green},${blue}`);
  if (color === "green") assert.ok(green > red + 50 && green > blue + 20, `expected green source content, got RGB ${red},${green},${blue}`);
  if (color === "yellow") assert.ok(red > blue + 100 && green > blue + 100, `expected yellow source content, got RGB ${red},${green},${blue}`);
}

function countBrightPixels(frame: Buffer): number {
  let count = 0;
  for (let offset = 0; offset < frame.length; offset += 3) {
    if (frame[offset]! > 160 && frame[offset + 1]! > 160 && frame[offset + 2]! > 160) count += 1;
  }
  return count;
}

function assertAudioMix(samples: Float32Array, sourceFrequency: number): void {
  assert.ok(samples.length >= 20_000);
  const sourceAmplitude = toneAmplitude(samples, sourceFrequency);
  const musicAmplitude = toneAmplitude(samples, 1760);
  assert.ok(sourceAmplitude > 0.01, `source audio at ${sourceFrequency} Hz is present (${sourceAmplitude})`);
  assert.ok(musicAmplitude > 0.002, `independent music at 1760 Hz is present (${musicAmplitude})`);
  const ratio = musicAmplitude / sourceAmplitude;
  assert.ok(ratio > 0.17 && ratio < 0.34, `music gain is approximately -12 dB (amplitude ratio ${ratio})`);
}

function toneAmplitude(samples: Float32Array, frequency: number, sampleRate = 48_000): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / sampleRate);
  let previous = 0;
  let previousPrevious = 0;
  for (const sample of samples) {
    const current = sample + coefficient * previous - previousPrevious;
    previousPrevious = previous;
    previous = current;
  }
  const power = previous * previous + previousPrevious * previousPrevious - coefficient * previous * previousPrevious;
  return (2 * Math.sqrt(Math.max(0, power))) / samples.length;
}

function rationalSeconds(time: { value: string; timescale: string }): number {
  return Number(time.value) / Number(time.timescale);
}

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

test("same-session and fresh-session renders retain all frames after JSON and gain edits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-session-render-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const fontPath = join(directory, "font.otf");
  await writeFile(fontPath, Buffer.from(await readFile(join(process.cwd(), "tests/fixtures/fonts/noto-sans-jp-test.otf.base64"), "utf8"), "base64"));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"), FRAMEKIT_RENDER_FONT: fontPath,
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const videos = Array.from({ length: 13 }, (_, index) => join(directory, `source-${index}.mp4`));
    for (const [index, video] of videos.entries()) await generateSegmentedSource(video, [{ color: index % 2 ? "blue" : "red", duration: 4 }], 440 + index * 10);
    ({ client, transport } = await connectProductionClient(here, environment));
    const initial = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = initial.timeline.project.id;
    const sequenceId = initial.timeline.sequence.id;
    let revision = initial.timeline.revision;
    const mediaIds: string[] = [];
    for (const video of videos) {
      const source = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: video, expectedRevision: revision } }));
      revision = source.project.timeline.revision;
      mediaIds.push(source.resource.id);
    }
    const clips = mediaIds.map((mediaId, index) => ({ id: `clip-${index}`, mediaId, sourceStartTime: { value: String(index % 9), timescale: "30" }, durationTime: { value: String(index === 12 ? 93 : 66 + index * 2), timescale: "30" } }));
    const args = { projectId, sequenceId, expectedRevision: revision, edit: { schemaVersion: 1, clips, title: { id: "title", text: "A", startTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "1" } } } };
    const previewResult = await client.callTool({ name: "headless.edit-json.preview", arguments: args });
    assert.notEqual(previewResult.isError, true, toolErrorText(previewResult));
    const preview = payload(previewResult);
    const executed = payload(await client.callTool({ name: "headless.edit-json.execute", arguments: { ...args, approved: true, planDigest: preview.planDigest } }));
    revision = executed.after.timeline.revision;
    for (const { id } of clips) {
      const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: revision,
        operations: [{ type: "set-gain", occurrenceId: id, gainDb: -6 }] } }));
      revision = edited.after.timeline.revision;
    }
    for (const label of ["same", "fresh"]) {
      if (label === "fresh") {
        await client.close();
        await transport!.close();
        ({ client, transport } = await connectProductionClient(here, environment));
      }
      const outputPath = join(directory, `${label}.mp4`);
      const rendered = payload(await client!.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: revision, parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
      assert.equal(rendered.status, "passed", JSON.stringify(rendered.outcome));
      const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,r_frame_rate,avg_frame_rate,duration:format=duration", "-of", "json", outputPath])).stdout);
      assert.equal(Number(probe.streams[0].nb_read_frames), 1017, label);
      assert.equal(probe.streams[0].avg_frame_rate, "30/1", label);
      assert.equal(probe.streams[0].r_frame_rate, "30/1", label);
      assert.ok(Math.abs(Number(probe.streams[0].duration) - 33.9) < 0.001, label);
      assert.ok(Math.abs(Number(probe.format.duration) - 33.9) < 0.001, label);
      let startFrame = 0;
      for (const [index, clip] of clips.entries()) {
        const durationFrames = Number(clip.durationTime.value);
        const expected = index % 2 ? "blue" : "red";
        for (const frame of [startFrame, startFrame + Math.floor(durationFrames / 2), startFrame + durationFrames - 1]) {
          // Seek just before the intended frame PTS: input seeking selects the next frame.
          const sample = Math.max(0, frame / 30 - 0.000001);
          const image = await readVideoFrame(outputPath, sample);
          assertPixelDominates(image, expected);
          if (frame === startFrame) assert.throws(() => assertPixelDominates(image, expected === "red" ? "blue" : "red"));
        }
        startFrame += durationFrames;
      }
    }
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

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
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("reviewed headless cuts preserve exact source ranges and reject other timeline content", async () => {
  const { reviewedCutOperations, verifyReviewedCutReadback } = await import("@framekit/headless-application");
  const timeline = emptyTimeline();
  timeline.sequence.occurrences = [{ id: "interview", name: "Interview", mediaId: "media", role: "video", track: 0,
    startTime: { value: "0", timescale: "1" }, durationTime: { value: "10", timescale: "1" }, sourceStartTime: { value: "5", timescale: "1" } }];
  timeline.sequence.durationTime = { value: "10", timescale: "1" };
  const candidate = { occurrenceId: "interview", sequenceRange: { start: 2, end: 3, startTime: { value: "2", timescale: "1" }, durationTime: { value: "1", timescale: "1" } },
    sourceRange: { start: 7, end: 8, startTime: { value: "7", timescale: "1" }, durationTime: { value: "1", timescale: "1" } } };
  const observed = structuredClone(timeline);
  observed.sequence.durationTime = { value: "9", timescale: "1" };
  observed.sequence.occurrences = [
    { ...structuredClone(timeline.sequence.occurrences[0]!), durationTime: { value: "2", timescale: "1" } },
    { ...structuredClone(timeline.sequence.occurrences[0]!), id: `decision-cut-${"a".repeat(16)}-right`, startTime: { value: "2", timescale: "1" },
      durationTime: { value: "7", timescale: "1" }, sourceStartTime: { value: "8", timescale: "1" } },
  ];
  assert.doesNotThrow(() => verifyReviewedCutReadback(timeline, observed, candidate, `sha256:${"a".repeat(64)}`));
  for (const corrupt of [
    (value: TimelineIr) => { value.sequence.occurrences[1]!.sourceStartTime = { value: "9", timescale: "1" }; },
    (value: TimelineIr) => { value.sequence.occurrences[1]!.mediaId = "other"; },
    (value: TimelineIr) => { value.sequence.occurrences[1]!.startTime = { value: "3", timescale: "1" }; },
    (value: TimelineIr) => { value.sequence.durationTime = { value: "10", timescale: "1" }; },
  ]) {
    const changed = structuredClone(observed); corrupt(changed);
    assert.throws(() => verifyReviewedCutReadback(timeline, changed, candidate, `sha256:${"a".repeat(64)}`), /READBACK_MISMATCH/);
  }
  const withNext = structuredClone(timeline);
  withNext.sequence.occurrences.push({ ...structuredClone(timeline.sequence.occurrences[0]!), id: "next", startTime: { value: "10", timescale: "1" } });
  withNext.sequence.durationTime = { value: "20", timescale: "1" };
  const shifted = structuredClone(observed);
  shifted.sequence.occurrences.push({ ...structuredClone(withNext.sequence.occurrences[1]!), startTime: { value: "9", timescale: "1" } });
  shifted.sequence.durationTime = { value: "19", timescale: "1" };
  assert.doesNotThrow(() => verifyReviewedCutReadback(withNext, shifted, candidate, `sha256:${"a".repeat(64)}`));
  shifted.sequence.occurrences[2]!.startTime = { value: "10", timescale: "1" };
  assert.throws(() => verifyReviewedCutReadback(withNext, shifted, candidate, `sha256:${"a".repeat(64)}`), /READBACK_MISMATCH/);
  const operations = reviewedCutOperations(timeline, candidate, "sha256:" + "a".repeat(64));
  assert.deepEqual(operations.map((item: any) => item.type), ["split-occurrence", "split-occurrence", "remove-occurrence", "move-occurrence"]);
  assert.equal(operations[0]?.type, "split-occurrence");
  assert.equal(operations[1]?.type, "split-occurrence");
  assert.equal(operations[3]?.type, "move-occurrence");
  if (operations[0]?.type !== "split-occurrence" || operations[1]?.type !== "split-occurrence" || operations[3]?.type !== "move-occurrence") return;
  assert.deepEqual(operations[0].splitOffsetTime, { value: "2", timescale: "1" });
  assert.deepEqual(operations[1].splitOffsetTime, { value: "1", timescale: "1" });
  assert.deepEqual(operations[3].startTime, { value: "2", timescale: "1" });
  const mismatch = structuredClone(candidate); mismatch.sourceRange.startTime.value = "8";
  assert.throws(() => reviewedCutOperations(timeline, mismatch, "sha256:" + "a".repeat(64)), /source/i);
  const overlay = structuredClone(timeline);
  overlay.sequence.titles = [{ id: "title", text: "existing", lane: 1, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } }];
  assert.throws(() => reviewedCutOperations(overlay, candidate, "sha256:" + "a".repeat(64)), /unavailable/i);
  const sequential = structuredClone(timeline);
  sequential.sequence.occurrences.push({ ...structuredClone(sequential.sequence.occurrences[0]!), id: "next", startTime: { value: "10", timescale: "1" } });
  sequential.sequence.durationTime = { value: "20", timescale: "1" };
  const ripple = reviewedCutOperations(sequential, candidate, "sha256:" + "a".repeat(64));
  assert.deepEqual(ripple.at(-1), { type: "move-occurrence", occurrenceId: "next", startTime: { value: "9", timescale: "1" } });
  const laterCandidate = structuredClone(candidate); laterCandidate.occurrenceId = "next";
  laterCandidate.sequenceRange = { start: 12, end: 13, startTime: { value: "12", timescale: "1" }, durationTime: { value: "1", timescale: "1" } };
  const laterCut = reviewedCutOperations(sequential, laterCandidate, "sha256:" + "b".repeat(64));
  assert.equal(laterCut[0]?.type, "split-occurrence");
  if (laterCut[0]?.type === "split-occurrence") assert.equal(laterCut[0].occurrenceId, "next");
  assert.equal(laterCut.length, 4, "the preceding clip does not move");
  const gap = structuredClone(sequential); gap.sequence.occurrences[1]!.startTime.value = "11";
  assert.throws(() => reviewedCutOperations(gap, candidate, "sha256:" + "a".repeat(64)), /unavailable/i);
});

test("production MCP persists reviewed take evidence and invalidates stale decisions across clients", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-decision-cut-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const sourcePath = join(directory, "source.mp4");
  const analyzer = await makeHeadlessSpeechAnalyzer(directory);
  const script = await readFile(analyzer, "utf8");
  const vadSegments = [[0.3,1],[1.9,2.4],[3.5,4.7]].map(([start,end])=>({start,end,kind:"speech"}));
  const words = [{text:"Today.",start:0.3,end:1,confidence:0.95},{text:"I went home.",start:3.5,end:4.7,confidence:0.96}];
  await writeFile(analyzer, script.replace('[{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }]',JSON.stringify(words))
    .replace('[{ start: 0, end: 2, kind: "speech", confidence: 0.99 }]',JSON.stringify(vadSegments)));
  const stateDirectory = join(directory, "state");
  const modelAssetPath = join(directory, "fixture-model.bin");
  const modelAssetBytes = Buffer.from("declared fixture model asset");
  await writeFile(modelAssetPath, modelAssetBytes);
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: stateDirectory,
    FRAMEKIT_SPEECH_ANALYZER: analyzer, FRAMEKIT_SPEECH_ANALYZER_VERSION: "test-vad@1", FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model", FRAMEKIT_SPEECH_REQUIRE_VAD: "1",
    FRAMEKIT_SPEECH_MODEL_ASSET_PATH: modelAssetPath, FRAMEKIT_SPEECH_MODEL_ASSET_SHA256: createHash("sha256").update(modelAssetBytes).digest("hex"), FRAMEKIT_AUDIO_ANALYZER: "" };
  let connection: { client: Client; transport: StdioClientTransport } | undefined;
  try {
    await generateSegmentedSource(sourcePath, [{ color: "blue", duration: 1 }, { color: "red", duration: 2 }, { color: "green", duration: 2 }], 440, [1,3]);
    const musicPath = join(directory, "music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=1760:duration=2", "-y", musicPath]);
    connection = await connectProductionClient(here, environment);
    const client = connection.client;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const media = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath, expectedRevision: created.timeline.revision } }));
    const registeredMusic = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: musicPath, expectedRevision: media.project.timeline.revision } }));
    const placed = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: registeredMusic.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { id: "interview", name: "Interview", mediaId: media.resource.id, role: "video", track: 0,
        startTime: { value: "0", timescale: "1" }, durationTime: { value: "5", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" } } },
        { type: "insert-occurrence", occurrence: { id: "next", name: "Next", mediaId: media.resource.id, role: "video", track: 0,
          startTime: { value: "5", timescale: "1" }, durationTime: { value: "5", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" } } }] } }));
    const revision = placed.after.timeline.revision; const target = { projectId, sequenceId, expectedRevision: revision };
    payload(await client.callTool({ name: "media.understand", arguments: { projectId, mediaId: media.resource.id } }));
    const brief = { schemaVersion: 1, id: "cut-brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 1, max: 5 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "background" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const pin = { ...target, mediaId: media.resource.id, range: { start: 0, end: 5 } };
    const speechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "speech" } })).ref;
    const vadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "vad" } })).ref;
    const input = { projectId, timelineId: sequenceId, revision, occurrenceId: "interview", speechRef, vadRef,
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music", music: { mediaId: registeredMusic.resource.id, source: musicPath, sourceDigest: registeredMusic.resource.sourceDigest, mediaKind: "audio", duration: Number(registeredMusic.resource.metadata.durationTime.value) / Number(registeredMusic.resource.metadata.durationTime.timescale) },
        placement: { start: 0, end: 1, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } }, gainDb: -12,
        targetLane: 1, context: { speech: "present", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: true, ducking: false, fades: false } } };
    const compare = {...input,takeReview:{}};
    const initial = payload(await client.callTool({name:"headless.decision.plan",arguments:compare}));
    const report = (r:any)=>r.plan.decisions.find((d:any)=>d.kind==="speech-evidence");
    assert.equal(report(initial).conflicts[0].reason,"untranscribed-speech");
    assert.ok(!initial.plan.decisions.some((d:any)=>["agent-cut","cut","take-review"].includes(d.kind)));
    const corrected = [words[0]!,{text:"I",start:1.8,end:2.1,confidence:0.95},{text:"went…",start:2.1,end:2.4,confidence:0.96},
      {text:"I",start:3.5,end:3.7,confidence:0.95},{text:"went",start:3.7,end:4,confidence:0.95},{text:"home.",start:4,end:4.7,confidence:0.95}];
    const review = {projectId,planRef:initial.planRef,planDigest:initial.plan.planDigest,words:corrected,reviewed:true};
    const name = "headless.analysis.review-speech";
    assert.equal((await client.callTool({name,arguments:{...review,reviewed:false}})).isError,true);
    const committed = payload(await client.callTool({name,arguments:review}));
    assert.equal(committed.review.originalArtifactDigest,speechRef.artifactDigest);
    assert.equal((await client.callTool({name,arguments:review})).isError,true);
    const current = payload(await client.callTool({name:"headless.decision.plan",arguments:compare}));
    assert.deepEqual(report(current).words,words);
    assert.deepEqual(report(current).vadSegments,vadSegments);
    assert.deepEqual(report(current).correction.words,corrected);
    assert.deepEqual(report(current).conflicts,[]);
    assert.equal(report(current).reviewedVadSegments[1].start,1.8);
    const group = current.plan.decisions.find((d:any)=>d.kind==="take-review").group;
    assert.ok(group.actions.includes("retain-second"));
    const selected = {...input,takeReview:{selection:{groupId:group.id,action:"retain-second"}}};
    const proposal = payload(await client.callTool({name:"headless.decision.plan",arguments:selected}));
    const preview = {...selected,planDigest:proposal.plan.planDigest,candidateIndex:proposal.plan.decisions.findIndex((d:any)=>d.kind==="agent-cut")};
    const approved = payload(await client.callTool({name:"headless.decision.approved-preview-cut",arguments:preview}));
    const second = await connectProductionClient(here,environment);
    try {
      const reopened = payload(await second.client.callTool({name:"headless.decision.plan",arguments:compare}));
      assert.deepEqual(reopened.plan,current.plan);
      const separate = payload(await second.client.callTool({name:"headless.decision.plan",arguments:{...compare,occurrenceId:"next"}}));
      assert.equal(report(separate).correction,undefined);
      payload(await second.client.callTool({name,arguments:{...review,planRef:reopened.planRef,planDigest:current.plan.planDigest,words:null}}));
    } finally { await second.client.close(); await second.transport.close(); }
    assert.equal((await client.callTool({name:"headless.decision.preview-cut",arguments:preview})).isError,true);
    const denied = await client.callTool({name:"headless.decision.approved-execute-cut",arguments:{projectId,sequenceId,approved:true,previewToken:approved.previewToken}});
    assert.equal(denied.isError,true);
    assert.match(toolErrorText(denied),/STALE_DECISION_PLAN/);
    assert.deepEqual(payload(await client.callTool({name:"headless.project.inspect",arguments:{projectId}})).timeline,placed.after.timeline);
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory,{recursive:true,force:true}); }
});

test("approved reviewed headless cut executes once and independently reads back", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-decision-cut-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const sourcePath = join(directory, "source.mp4");
  const analyzer = await makeHeadlessSpeechAnalyzer(directory);
  const script = await readFile(analyzer, "utf8");
  await writeFile(analyzer, script.replace('words: [{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }]', 'words: [{ text: "Hello.", start: 0.5, end: 1, confidence: 0.99 }, { text: "Again", start: 3, end: 3.5, confidence: 0.99 }]')
    .replace('vadSegments: [{ start: 0, end: 2, kind: "speech", confidence: 0.99 }]', 'vadSegments: [{ start: 0.5, end: 1, kind: "speech", confidence: 0.99 }, { start: 3, end: 3.5, kind: "speech", confidence: 0.99 }]'));
  const stateDirectory = join(directory, "state");
  const modelAssetPath = join(directory, "fixture-model.bin");
  const modelAssetBytes = Buffer.from("declared fixture model asset");
  await writeFile(modelAssetPath, modelAssetBytes);
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: stateDirectory,
    FRAMEKIT_SPEECH_ANALYZER: analyzer, FRAMEKIT_SPEECH_ANALYZER_VERSION: "test-vad@1", FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model", FRAMEKIT_SPEECH_REQUIRE_VAD: "1",
    FRAMEKIT_SPEECH_MODEL_ASSET_PATH: modelAssetPath, FRAMEKIT_SPEECH_MODEL_ASSET_SHA256: createHash("sha256").update(modelAssetBytes).digest("hex"), FRAMEKIT_AUDIO_ANALYZER: "" };
  let connection: { client: Client; transport: StdioClientTransport } | undefined;
  try {
    await generateSegmentedSource(sourcePath, [{ color: "blue", duration: 1 }, { color: "red", duration: 2 }, { color: "green", duration: 2 }], 440, [1,3]);
    const musicPath = join(directory, "music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=1760:duration=2", "-y", musicPath]);
    connection = await connectProductionClient(here, environment);
    const client = connection.client;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
    const media = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath, expectedRevision: created.timeline.revision } }));
    const registeredMusic = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: musicPath, expectedRevision: media.project.timeline.revision } }));
    const placed = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: registeredMusic.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { id: "interview", name: "Interview", mediaId: media.resource.id, role: "video", track: 0,
        startTime: { value: "0", timescale: "1" }, durationTime: { value: "5", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" } } },
        { type: "insert-occurrence", occurrence: { id: "next", name: "Next", mediaId: media.resource.id, role: "video", track: 0,
          startTime: { value: "5", timescale: "1" }, durationTime: { value: "5", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" } } }] } }));
    const revision = placed.after.timeline.revision; const target = { projectId, sequenceId, expectedRevision: revision };
    payload(await client.callTool({ name: "media.understand", arguments: { projectId, mediaId: media.resource.id } }));
    const brief = { schemaVersion: 1, id: "cut-brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 1, max: 5 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "background" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const pin = { ...target, mediaId: media.resource.id, range: { start: 0, end: 5 } };
    const speechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "speech" } })).ref;
    const vadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "vad" } })).ref;
    const input = { projectId, timelineId: sequenceId, revision, occurrenceId: "interview", speechRef, vadRef,
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music", music: { mediaId: registeredMusic.resource.id, source: musicPath, sourceDigest: registeredMusic.resource.sourceDigest, mediaKind: "audio", duration: Number(registeredMusic.resource.metadata.durationTime.value) / Number(registeredMusic.resource.metadata.durationTime.timescale) },
        placement: { start: 0, end: 1, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } }, gainDb: -12,
        targetLane: 1, context: { speech: "present", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: true, ducking: false, fades: false } } };
    const plan = payload(await client.callTool({ name: "headless.decision.plan", arguments: input }));
    assert.equal(plan.status, "available", plan.reason);
    const insertion = { text: "New words", reviewed: true, sourceStartTime: { value: "3", timescale: "2" },
      sequenceStartTime: { value: "3", timescale: "2" }, durationTime: { value: "1", timescale: "2" }, uncertaintySeconds: 0.05 };
    const insertedInput = { ...input, caption: { ...input.caption, insertions: [insertion] } };
    const insertedPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: insertedInput }));
    assert.equal(insertedPlan.status, "available", insertedPlan.reason);
    const previewInserted = (change = {}) => client.callTool({ name: "headless.decision.approved-preview-captions",
      arguments: { ...insertedInput, planDigest: insertedPlan.plan.planDigest, ...change } });
    for (const change of [{ text: "Other words" }, { durationTime: { value: "1", timescale: "1" } }, { uncertaintySeconds: 0.1 }]) {
      assert.equal((await previewInserted({ caption: { ...input.caption, insertions: [{ ...insertion, ...change }] } })).isError, true);
    }
    assert.equal((await previewInserted({ speechRef: { ...speechRef, artifactDigest: "sha256:" + "0".repeat(64) } })).isError, true);
    let pendingCaption = payload(await previewInserted());
    for (const revised of [
      { ...insertion, text: "Revised words" },
      { ...insertion, text: "Revised words", durationTime: { value: "1", timescale: "1" } },
      undefined,
    ]) {
      const next = { ...input, caption: { ...input.caption, ...(revised ? { insertions: [revised] } : {}) } };
      const proposed = payload(await client.callTool({ name: "headless.decision.plan", arguments: next }));
      const superseding = payload(await previewInserted({ ...next, planDigest: proposed.plan.planDigest }));
      const superseded = await client.callTool({ name: "headless.decision.approved-execute-captions",
        arguments: { projectId, sequenceId, previewToken: pendingCaption.previewToken, approved: true } });
      assert.equal(superseded.isError, true);
      assert.match(JSON.stringify(superseded.content), /DECISION_PREVIEW_INVALID/);
      assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, placed.after.timeline);
      pendingCaption = superseding;
    }
    const manualPreview = payload(await previewInserted());
    assert.deepEqual(manualPreview.preview.after.timeline.sequence.titles.map((title: { text: string }) => title.text), ["Hello.", "New words", "Again"]);
    assert.equal(manualPreview.insertions[0].origin, "reviewer");
    assert.equal(manualPreview.insertions[0].artifactDigest, speechRef.artifactDigest);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, placed.after.timeline);
    const beforeFillerPlan = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    const fillerPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: { ...input, includeFillerObservations: true } }));
    assert.equal(fillerPlan.status, "available", fillerPlan.reason);
    assert.equal(fillerPlan.plan.decisions.some((item: any) => item.kind === "filler-observation"), false);
    assert.ok(fillerPlan.plan.warnings.some((warning: string) => /not safe removals/i.test(warning)));
    assert.notEqual(fillerPlan.plan.planDigest, plan.plan.planDigest);
    const takes = payload(await client.callTool({ name: "headless.decision.plan", arguments: { ...input, takeReview: {} } }));
    assert.equal(takes.status, "available");
    assert.ok(!takes.plan.decisions.some((d:{kind:string}) => ["agent-cut","take-review","cut"].includes(d.kind)));
    const missing = payload(await client.callTool({name:"headless.decision.plan",arguments:{...input,
      takeReview:{selection:{groupId:"sha256:"+"a".repeat(64),action:"retain-first"}}}}));
    assert.equal(missing.status,"unavailable");
    assert.match(missing.reason,/TAKE_SELECTION_STALE/);
    const noSelection = payload(await client.callTool({name:"headless.decision.plan",arguments:{...input,
      takeReview:{pacing:{minimumGapSeconds:1,targetPauseSeconds:0.4}}}}));
    assert.equal(noSelection.status,"unavailable");
    assert.match(noSelection.reason,/TAKE_SELECTION_INVALID/);
    const invalidTake = await client.callTool({name:"headless.decision.plan",arguments:{...input,
      takeReview:{selection:{groupId:"sha256:"+"b".repeat(64),action:"remove-all"}}}});
    assert.equal(invalidTake.isError,true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, beforeFillerPlan.timeline);
    for (const start of ["0", "144"]) {
      const edgeInput = { ...input, agentCutProposals: [{ startTime: { value: start, timescale: "30" }, durationTime: { value: "6", timescale: "30" }, rationale: "Review edge trim.", intent: "semantic" }] };
      const edgePlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: edgeInput }));
      assert.equal(edgePlan.status, "available", edgePlan.reason);
      const edgeIndex = edgePlan.plan.decisions.findIndex((item: any) => item.kind === "agent-cut");
      const edgePreview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...edgeInput, planDigest: edgePlan.plan.planDigest, candidateIndex: edgeIndex } }));
      assert.equal(edgePreview.scope, "headless-preview");
      assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId, sequenceId, previewToken: edgePreview.previewToken, approved: false } })).isError, true);
    }
    const unsafeAgentInput = { ...input, agentCutProposals: [{ startTime: { value: "18", timescale: "30" }, durationTime: { value: "6", timescale: "30" }, rationale: "Remove a repeated phrase.", intent: "semantic" }] };
    const unsafePlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: unsafeAgentInput }));
    assert.equal(unsafePlan.status, "unavailable");
    assert.match(unsafePlan.reason, /AGENT_CUT_PARTIAL_WORD/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, beforeFillerPlan.timeline);
    const pauseInput = { ...input, pausePolicy: { minimumGapSeconds: 2, targetPauseSeconds: 0.6 } };
    const pauses = payload(await client.callTool({ name:"headless.decision.plan", arguments:pauseInput }));
    assert.equal(pauses.status,"available",pauses.reason);
    const pauseIndex = pauses.plan.decisions.findIndex((item: {kind:string}) => item.kind === "cut");
    const pause = pauses.plan.decisions[pauseIndex];
    assert.equal(pause.pause.kind,"sentence-break");
    assert.deepEqual([pause.range.start,pause.range.end],[1.3,2.7]);
    assert.ok(Math.abs(pause.pause.remainingSeconds - 0.6)<1e-9);
    const pauseArgs = {...pauseInput,planDigest:pauses.plan.planDigest,candidateIndex:pauseIndex};
    const changedPause = await client.callTool({name:"headless.decision.approved-preview-cut",
      arguments:{...pauseArgs,pausePolicy:{...pauseInput.pausePolicy,targetPauseSeconds:0.4}}});
    assert.equal(changedPause.isError,true);
    assert.match(JSON.stringify(changedPause.content),/STALE_DECISION_PLAN/);
    const protectedPause = payload(await client.callTool({name:"headless.decision.plan",
      arguments:{...pauseInput,pausePolicy:{...pauseInput.pausePolicy,protectedRanges:[{start:1,end:1.1}]}}}));
    assert.ok(!protectedPause.plan.decisions.some((item:{kind:string}) => item.kind === "cut"));
    assert.equal((await client.callTool({name:"headless.decision.plan",
      arguments:{...pauseInput,pausePolicy:{...pauseInput.pausePolicy,minimumGapSeconds:-1}}})).isError,true);
    const refineInput = { ...input, cutRefinement: { guardFrames: 3, maxAdjustmentFrames: 6 }, agentCutProposals: [{
      startTime: { value: "28", timescale: "30" }, durationTime: { value: "64", timescale: "30" },
      rationale: "Shorten the pause without clipping the next word.", intent: "silence" }] };
    const refined = payload(await client.callTool({ name: "headless.decision.plan", arguments: refineInput }));
    const refinedIndex = refined.plan.decisions.findIndex((item: { kind: string }) => item.kind === "agent-cut");
    const refinedCut = refined.plan.decisions[refinedIndex];
    assert.equal(refinedCut.refinement.status, "adjusted");
    assert.equal(refinedCut.range.start, 1.1);
    assert.equal(refinedCut.range.end, 2.9);
    const refinedArgs = { ...refineInput, planDigest: refined.plan.planDigest, candidateIndex: refinedIndex };
    assert.match(refined.planRef, /^decision-plan-/);
    assert.equal(unsafePlan.planRef, undefined);
    const compact = { projectId, planDigest: refined.plan.planDigest, planRef: refined.planRef, candidateIndex: refinedIndex };
    const tryCut = (args: Record<string, unknown>) => client.callTool({ name: "headless.decision.preview-cut", arguments: args });
    // No implicit lookup by digest. A missing or edited proposal must still fail full replay.
    const { agentCutProposals, ...omitted } = refinedArgs;
    for (const args of [omitted, { ...refinedArgs, agentCutProposals: [{ ...agentCutProposals[0], rationale: "New reason" }] },
      { ...compact, projectId: "wrong" }, { ...compact, planDigest: pauses.plan.planDigest }, { ...compact, planRef: "unknown" }]) {
      const denied = await tryCut(args);
      assert.equal(denied.isError, true);
      assert.match(JSON.stringify(denied.content), /STALE_DECISION_PLAN/);
      assert.equal((denied._meta?.["framekit/recovery"] as any).nextReadOnlyTool, "headless.decision.plan");
    }
    for (const args of [{ ...compact, candidateIndex: undefined }, { ...compact, projectId: undefined },
      { ...compact, planDigest: undefined }, { ...compact, agentCutProposals: [] }, { ...refinedArgs, planRef: refined.planRef },
      { ...compact, path: "headed" }, { ...compact, approved: true }]) {
      assert.match(JSON.stringify((await tryCut(args)).content), /INPUT_INVALID/);
    }
    const referenceAsGrant = await client.callTool({ name: "headless.decision.approved-execute-cut",
      arguments: { projectId, sequenceId, approved: true, previewToken: compact.planRef } });
    assert.equal(referenceAsGrant.isError, true);
    assert.match(toolErrorText(referenceAsGrant), /DECISION_PREVIEW_INVALID/);
    // Same persisted project, independent server. Closing that server must not retire our reference.
    const other = await connectProductionClient(here, environment);
    try {
      const foreign = await other.client.callTool({ name: "headless.decision.preview-cut", arguments: compact });
      assert.equal(foreign.isError, true);
      assert.match(toolErrorText(foreign), /STALE_DECISION_PLAN/);
    } finally {
      await other.client.close();
      await other.transport.close();
    }
    const concurrentRefs = await Promise.all([tryCut(compact), tryCut(compact),
      tryCut({ projectId, planRef: pauses.planRef, planDigest: pauses.plan.planDigest, candidateIndex: pauseIndex })]);
    assert.equal(concurrentRefs.filter(result => result.isError).length, 1);
    assert.match(JSON.stringify(concurrentRefs.find(result => result.isError)?.content), /STALE_DECISION_PLAN/);
    assert.deepEqual(payload(concurrentRefs.slice(0, 2).find(result => !result.isError)!).preview.after.timeline,
      payload(await tryCut(refinedArgs)).preview.after.timeline);
    assert.equal(payload(concurrentRefs[2]!).planDigest, pauses.plan.planDigest);
    const nextRef = payload(await client.callTool({ name: "headless.decision.plan", arguments: refineInput })).planRef;
    const refinedPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...compact, planRef: nextRef } }));
    assert.ok(refinedPreview.previewToken);
    const changedGuard = await client.callTool({ name: "headless.decision.approved-preview-cut",
      arguments: { ...refinedArgs, cutRefinement: { guardFrames: 4, maxAdjustmentFrames: 6 } } });
    assert.equal(changedGuard.isError, true);
    assert.match(JSON.stringify(changedGuard.content), /STALE_DECISION_PLAN/);
    const adjustedAgain = { ...refineInput, cutRefinement: { guardFrames: 4, maxAdjustmentFrames: 6 } };
    const revisedPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: adjustedAgain }));
    const revisedIndex = revisedPlan.plan.decisions.findIndex((item: {kind:string}) => item.kind === "agent-cut");
    const revisedPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut",
      arguments: { ...adjustedAgain, planDigest: revisedPlan.plan.planDigest, candidateIndex: revisedIndex } }));
    assert.notEqual(revisedPreview.previewToken, refinedPreview.previewToken);
    const superseded = await client.callTool({ name: "headless.decision.approved-execute-cut",
      arguments: { projectId, sequenceId, previewToken: refinedPreview.previewToken, approved: true } });
    assert.equal(superseded.isError, true);
    assert.match(JSON.stringify(superseded.content), /DECISION_PREVIEW_INVALID/);
    for (const guardFrames of [0,1.5,31]) {
      assert.equal((await client.callTool({ name: "headless.decision.plan",
        arguments: { ...refineInput, cutRefinement: { guardFrames, maxAdjustmentFrames: 6 } } })).isError, true);
    }
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, beforeFillerPlan.timeline);
    const agentInput = { ...input, agentCutProposals: [{ startTime: { value: "15", timescale: "30" }, durationTime: { value: "15", timescale: "30" }, rationale: "Review this spoken false start.", intent: "semantic" }] };
    const agentPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: agentInput }));
    assert.equal(agentPlan.status, "available", agentPlan.reason);
    const agentIndex = agentPlan.plan.decisions.findIndex((item: any) => item.kind === "agent-cut");
    assert.ok(agentIndex >= 0);
    assert.ok(agentPlan.plan.decisions[agentIndex].candidate.evidence.some((entry: string) => /VAD.*speech/i.test(entry)));
    const agentArgs = { ...agentInput, planDigest: agentPlan.plan.planDigest, candidateIndex: agentIndex };
    const agentPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: agentArgs }));
    assert.equal(agentPreview.scope, "headless-preview");
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId, sequenceId, previewToken: agentPreview.previewToken, approved: false } })).isError, true);
    assert.equal((await client.callTool({ name: "headless.decision.preview-cut", arguments: { ...agentArgs, agentCutProposals: [{ ...agentInput.agentCutProposals[0], rationale: "Changed rationale." }] } })).isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, beforeFillerPlan.timeline);
    const agentTimeline = emptyTimeline(); agentTimeline.project.id = "agent-cut-disposable";
    const agentCreated = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: agentTimeline } }));
    const agentProjectId = agentCreated.timeline.project.id;
    const agentMedia = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: agentProjectId, sourcePath, expectedRevision: agentCreated.timeline.revision } }));
    const agentPlaced = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId: agentProjectId, sequenceId, expectedRevision: agentMedia.project.timeline.revision,
      operations: [{ type: "insert-occurrence", occurrence: { id: "agent-clip", name: "Agent clip", mediaId: agentMedia.resource.id, role: "video", track: 0,
        startTime: { value: "0", timescale: "1" }, durationTime: { value: "5", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" } } }] } }));
    const agentRevision = agentPlaced.after.timeline.revision;
    const agentTarget = { projectId: agentProjectId, sequenceId, expectedRevision: agentRevision };
    payload(await client.callTool({ name: "media.understand", arguments: { projectId: agentProjectId, mediaId: agentMedia.resource.id } }));
    const agentBrief = { ...brief, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "none" } };
    const agentDraft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...agentTarget, brief: agentBrief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...agentTarget, expectedDigest: agentDraft.record.digest, confirmed: true } }));
    const agentPin = { ...agentTarget, mediaId: agentMedia.resource.id, range: { start: 0, end: 5 } };
    const agentSpeechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...agentPin, kind: "speech" } })).ref;
    const agentVadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...agentPin, kind: "vad" } })).ref;
    const disposableInput = { ...agentInput, projectId: agentProjectId, revision: agentRevision, occurrenceId: "agent-clip", speechRef: agentSpeechRef, vadRef: agentVadRef };
    const disposablePlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: disposableInput }));
    assert.equal(disposablePlan.status, "available", disposablePlan.reason);
    const disposableIndex = disposablePlan.plan.decisions.findIndex((item: any) => item.kind === "agent-cut");
    assert.ok(disposableIndex >= 0);
    const staleAgentPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...disposableInput, planDigest: disposablePlan.plan.planDigest, candidateIndex: disposableIndex } }));
    const agentArtifactPath = join(stateDirectory, "analysis-artifacts", agentSpeechRef.artifactDigest.slice(7));
    const agentArtifactBytes = await readFile(agentArtifactPath); await writeFile(agentArtifactPath, "changed agent evidence");
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: agentProjectId, sequenceId, previewToken: staleAgentPreview.previewToken, approved: true } })).isError, true);
    await writeFile(agentArtifactPath, agentArtifactBytes);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: agentProjectId, sequenceId, previewToken: staleAgentPreview.previewToken, approved: true } })).isError, true);
    const disposablePreview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...disposableInput, planDigest: disposablePlan.plan.planDigest, candidateIndex: disposableIndex } }));
    const agentExecuted = payload(await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: agentProjectId, sequenceId, previewToken: disposablePreview.previewToken, approved: true } }));
    assert.equal(agentExecuted.status, "applied");
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: agentProjectId, sequenceId, previewToken: disposablePreview.previewToken, approved: true } })).isError, true);
    const agentUndo = payload(await client.callTool({ name: "headless.edit.undo", arguments: { projectId: agentProjectId, sequenceId, undoId: agentExecuted.edit.undoId, expectedRevision: agentExecuted.edit.after.timeline.revision } }));
    assert.equal(agentUndo.verification.verified, true);
    assert.deepEqual(agentUndo.project.timeline.sequence, agentPlaced.after.timeline.sequence);
    const musicDecision = plan.plan.decisions.find((item: any) => item.kind === "music-proposal");
    assert.deepEqual(musicDecision.vadRef, vadRef);
    assert.deepEqual(musicDecision.musicPlan.dialogueProtection.speechOverlap, { occurrenceId: "interview", coverage: "complete",
      ranges: [{ start: 0.5, end: 1 }], verification: "unverified" });
    const cut = plan.plan.decisions.find((item: any) => item.kind === "cut"); assert.ok(cut);
    const args = { ...input, planDigest: plan.plan.planDigest, candidateIndex: plan.plan.decisions.indexOf(cut) };
    const shorter = payload(await client.callTool({ name: "headless.decision.plan", arguments: { ...input, pauseMarginSeconds: 0.1 } }));
    assert.equal(shorter.status, "available", shorter.reason);
    const shorterCut = shorter.plan.decisions.find((item: any) => item.kind === "cut");
    assert.ok(shorterCut && shorterCut.range.end - shorterCut.range.start > cut.range.end - cut.range.start);
    assert.notEqual(shorter.plan.planDigest, plan.plan.planDigest);
    assert.ok(shorter.plan.warnings.some((warning: string) => /reduced.*margin.*listen/i.test(warning)));
    assert.equal((await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...args, pauseMarginSeconds: 0.1 } })).isError, true);
    assert.equal((await client.callTool({ name: "headless.decision.plan", arguments: { ...input, pauseMarginSeconds: 0.05 } })).isError, true);
    const before = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    const assetApproval = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: args }));
    await writeFile(modelAssetPath, "changed declared model asset");
    const rejectedAsset = await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId, sequenceId, previewToken: assetApproval.previewToken, approved: true } });
    assert.equal(rejectedAsset.isError, true);
    assert.match(toolErrorText(rejectedAsset), /ANALYZER_MODEL_CHANGED|STALE_DECISION_PLAN/);
    await writeFile(modelAssetPath, modelAssetBytes);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId, sequenceId, previewToken: assetApproval.previewToken, approved: true } })).isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const musicApproval = payload(await client.callTool({ name: "headless.decision.approved-preview-music",
      arguments: { projectId, planRef: plan.planRef, planDigest: plan.plan.planDigest } }));
    const staleEvidence = { projectId, sequenceId, previewToken: payload(await client.callTool({ name: "headless.decision.approved-preview-captions",
      arguments: { projectId, planRef: insertedPlan.planRef, planDigest: insertedPlan.plan.planDigest } })).previewToken, approved: true };
    const vadArtifact = join(stateDirectory, "analysis-artifacts", vadRef.artifactDigest.slice(7));
    const vadBytes = await readFile(vadArtifact);
    await writeFile(vadArtifact, "changed VAD artifact");
    assert.equal((await client.callTool({ name: "headless.decision.preview-music",
      arguments: { projectId, planRef: fillerPlan.planRef, planDigest: fillerPlan.plan.planDigest } })).isError, true);
    assert.equal((await client.callTool({ name: "headless.decision.preview-music", arguments: { ...input, planDigest: plan.plan.planDigest } })).isError, true);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: musicApproval.previewToken, approved: true } })).isError, true);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: staleEvidence })).isError, true);
    await writeFile(vadArtifact, vadBytes);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: staleEvidence })).isError, true);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: musicApproval.previewToken, approved: true } })).isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    assert.equal((await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...args, candidateIndex: 999 } })).isError, true);
    const preview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: args }));
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const execute = { projectId, sequenceId, previewToken: preview.previewToken, approved: true };
    const artifact = join(stateDirectory, "analysis-artifacts", vadRef.artifactDigest.slice(7)); const bytes = await readFile(artifact);
    await writeFile(artifact, "changed");
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: execute })).isError, true);
    await writeFile(artifact, bytes);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: execute })).isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const approved = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: args }));
    const evidence = payload(await client.callTool({ name: "headless.evidence.begin", arguments: { ...target, confirmed: true } }));
    const concurrent = await Promise.all([0, 1].map(() => client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { ...execute, previewToken: approved.previewToken } })));
    assert.equal(concurrent.filter((result) => result.isError).length, 1);
    const applied = payload(concurrent.find((result) => !result.isError));
    assert.equal(applied.status, "applied");
    const observed = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(observed.timeline, applied.edit.after.timeline);
    assert.equal(observed.timeline.sequence.occurrences.length, 3);
    const rightStart = observed.timeline.sequence.occurrences[1].sourceStartTime;
    const sourceStart = cut.candidate.sourceRange.startTime; const removedDuration = cut.candidate.sourceRange.durationTime;
    assert.equal(BigInt(rightStart.value) * BigInt(sourceStart.timescale) * BigInt(removedDuration.timescale),
      (BigInt(sourceStart.value) * BigInt(removedDuration.timescale) + BigInt(removedDuration.value) * BigInt(sourceStart.timescale)) * BigInt(rightStart.timescale));
    const staleRef = await tryCut({ projectId, planRef: shorter.planRef, planDigest: shorter.plan.planDigest, candidateIndex: shorter.plan.decisions.indexOf(shorterCut) });
    assert.equal(staleRef.isError, true);
    assert.match(toolErrorText(staleRef), /STALE_DECISION_PLAN/);
    const staleInsertion = { projectId, sequenceId, previewToken: manualPreview.previewToken, approved: true };
    for (let i = 0; i < 2; i++) {
      assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: staleInsertion })).isError, true);
      assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, observed.timeline);
    }
    const observedTarget = { projectId, sequenceId, expectedRevision: observed.timeline.revision };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...observedTarget, expectedDigest: draft.record.digest, confirmed: true } }));
    const outputPath = join(directory, "approved-cut.mp4");
    const rendered = payload(await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: observed.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
    assert.equal(rendered.status, "passed", JSON.stringify(rendered));
    const evidenceResult = payload(await client.callTool({ name: "headless.evidence.inspect", arguments: { ...observedTarget, sessionId: evidence.sessionId, renderId: rendered.renderId } }));
    assert.equal(evidenceResult.status, "observed", JSON.stringify(evidenceResult));
    assert.equal(evidenceResult.steps.length, 1);
    assert.equal(evidenceResult.steps[0].kind, "approved-decision");
    assert.equal(evidenceResult.nativeAcceptance, "unavailable");
    assert.equal(evidenceResult.conformance, "failed");
    assert.equal(evidenceResult.briefChecks.find((check: any) => check.name === "duration").status, "does-not-match");
    assert.equal(evidenceResult.briefChecks.find((check: any) => check.name === "aspect-ratio").status, "does-not-match");
    assert.equal(evidenceResult.briefChecks.find((check: any) => check.name === "music").status, "unavailable");
    assert.deepEqual(evidenceResult.timelineMusic.occurrences, []);
    assert.match(evidenceResult.timelineMusic.notice, /not.*(audib|render)/i);
    const directInspection = payload(await client.callTool({ name: "headless.brief.inspect-render", arguments: { ...observedTarget, renderId: rendered.renderId } }));
    assert.equal(directInspection.status, "failed");
    assert.ok(directInspection.checks.filter((check: any) => check.status === "does-not-match").every((check: any) => check.nextStep));
    const correction = payload(await client.callTool({ name: "headless.brief.preview-render-correction", arguments: { ...observedTarget, renderId: rendered.renderId } }));
    assert.equal(correction.status, "available");
    assert.equal(correction.reviewRequired, true);
    const probe = JSON.parse((await execFileAsync(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_read_frames,duration:format=duration", "-of", "json", outputPath])).stdout);
    const expectedDuration = 10 - Number(removedDuration.value) / Number(removedDuration.timescale);
    assert.ok(Math.abs(Number(probe.format.duration) - expectedDuration) < 0.05);
    assert.equal(probe.streams[0].width, 320);
    assert.equal(probe.streams[0].height, 180);
    assert.ok(Math.abs(Number(probe.streams[0].nb_read_frames) - expectedDuration * 30) <= 1);
    const sample = async (at: number, path = outputPath) => (await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(at), "-i", path, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer" })).stdout;
    const first = await sample(0.5); const sourceAtCut = await sample(1.7, sourcePath); const afterCut = await sample(1.7); const last = await sample(expectedDuration - 0.5);
    assert.ok(sourceAtCut[0]! > sourceAtCut[1]! + 50 && sourceAtCut[0]! > sourceAtCut[2]! + 50, "uncut source is red at the checked position");
    assert.ok(first[2]! > first[0]! + 50 && first[2]! > first[1]! + 50, "first segment remains blue");
    assert.ok(afterCut[1]! > afterCut[0]! + 50 && afterCut[1]! > afterCut[2]! + 50, "the cut advances the green source segment to the reviewed output position");
    assert.ok(last[1]! > last[0]! + 50 && last[1]! > last[2]! + 50, "last segment remains green");
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { ...execute, previewToken: approved.previewToken } })).isError, true);
    const undone = payload(await client.callTool({ name: "headless.edit.undo", arguments: { projectId, sequenceId, undoId: applied.edit.undoId, expectedRevision: observed.timeline.revision } }));
    assert.equal(undone.verification.verified, true);
    assert.deepEqual(undone.project.timeline.sequence, before.timeline.sequence);
    // Brief acceptance is revision-bound. Reapprove the same brief and repin
    // source analysis at each new revision before a second reviewed cut.
    let current = undone.project;
    let continuedEvidence: any;
    for (const occurrenceId of ["interview", "next"]) {
      const currentTarget = { projectId, sequenceId, expectedRevision: current.timeline.revision };
      payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...currentTarget, expectedDigest: draft.record.digest, confirmed: true } }));
      continuedEvidence ??= payload(await client.callTool({ name: "headless.evidence.begin", arguments: { ...currentTarget, confirmed: true } }));
      const currentPin = { ...currentTarget, mediaId: media.resource.id, range: { start: 0, end: 5 } };
      const currentSpeech = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...currentPin, kind: "speech" } })).ref;
      const currentVad = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...currentPin, kind: "vad" } })).ref;
      const nextInput = { ...input, revision: current.timeline.revision, occurrenceId, speechRef: currentSpeech, vadRef: currentVad };
      const nextPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: nextInput }));
      assert.equal(nextPlan.status, "available", nextPlan.reason);
      const index = nextPlan.plan.decisions.findIndex((item: any) => item.kind === "cut"); assert.ok(index >= 0);
      const nextPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...nextInput, planDigest: nextPlan.plan.planDigest, candidateIndex: index } }));
      const nextApplied = payload(await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId, sequenceId, previewToken: nextPreview.previewToken, approved: true } }));
      assert.equal(nextApplied.status, "applied");
      current = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
      assert.deepEqual(current.timeline, nextApplied.edit.after.timeline);
    }
    assert.equal(current.timeline.sequence.occurrences.length, 4);
    const beforeCaptionPath = join(directory, "approved-cuts-before-caption.mp4");
    const beforeCaptionRender = payload(await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: current.timeline.revision,
      parameters: { outputPath: beforeCaptionPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
    assert.equal(beforeCaptionRender.status, "passed", JSON.stringify(beforeCaptionRender));
    const captionTarget = { projectId, sequenceId, expectedRevision: current.timeline.revision };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...captionTarget, expectedDigest: draft.record.digest, confirmed: true } }));
    const captionPin = { ...captionTarget, mediaId: media.resource.id, range: { start: 0, end: 5 } };
    const captionSpeech = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...captionPin, kind: "speech" } })).ref;
    const captionVad = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...captionPin, kind: "vad" } })).ref;
    const lastClip = current.timeline.sequence.occurrences.at(-1);
    const captionInput = { ...input, revision: current.timeline.revision, occurrenceId: lastClip.id, speechRef: captionSpeech, vadRef: captionVad };
    const captionPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: captionInput }));
    assert.equal(captionPlan.status, "available", captionPlan.reason);
    assert.ok(captionPlan.plan.decisions.some((item: any) => item.kind === "caption"));
    const captionPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...captionInput, planDigest: captionPlan.plan.planDigest } }));
    const captionApplied = payload(await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId, sequenceId, previewToken: captionPreview.previewToken, approved: true } }));
    assert.equal(captionApplied.status, "applied");
    const final = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(final.timeline, captionApplied.edit.after.timeline);
    const finalTitle = final.timeline.sequence.titles.find((title: any) => title.text.includes("Again")); assert.ok(finalTitle);
    const musicTarget = { projectId, sequenceId, expectedRevision: final.timeline.revision };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...musicTarget, expectedDigest: draft.record.digest, confirmed: true } }));
    const musicPin = { ...musicTarget, mediaId: media.resource.id, range: { start: 0, end: 5 } };
    const musicSpeech = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...musicPin, kind: "speech" } })).ref;
    const musicVad = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...musicPin, kind: "vad" } })).ref;
    const musicInput = { ...captionInput, revision: final.timeline.revision, speechRef: musicSpeech, vadRef: musicVad };
    const musicPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: musicInput }));
    assert.equal(musicPlan.status, "available", musicPlan.reason);
    assert.ok(musicPlan.plan.decisions.some((item: any) => item.kind === "music-proposal"));
    const musicPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-music", arguments: { ...musicInput, planDigest: musicPlan.plan.planDigest } }));
    const musicApplied = payload(await client.callTool({ name: "headless.decision.approved-execute-music", arguments: { projectId, sequenceId, previewToken: musicPreview.previewToken, approved: true } }));
    assert.equal(musicApplied.status, "applied");
    const musicFinal = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(musicFinal.timeline, musicApplied.edit.after.timeline);
    const finalTarget = { projectId, sequenceId, expectedRevision: musicFinal.timeline.revision };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...finalTarget, expectedDigest: draft.record.digest, confirmed: true } }));
    const finalPath = join(directory, "approved-cuts-caption-music.mp4");
    const finalRender = payload(await client.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: musicFinal.timeline.revision,
      parameters: { outputPath: finalPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
    assert.equal(finalRender.status, "passed", JSON.stringify(finalRender));
    const replanPin = { ...finalTarget, mediaId: media.resource.id, range: { start: 0, end: 5 } };
    const replanSpeech = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...replanPin, kind: "speech" } })).ref;
    const replanVad = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...replanPin, kind: "vad" } })).ref;
    const replanInput = { ...musicInput, revision: musicFinal.timeline.revision, speechRef: replanSpeech, vadRef: replanVad };
    const replan = payload(await client.callTool({ name: "headless.decision.plan", arguments: replanInput }));
    assert.equal(replan.status, "available", replan.reason);
    for (const name of ["headless.decision.preview-captions", "headless.decision.approved-preview-captions"]) {
      const overlap = await client.callTool({ name, arguments: { ...replanInput, planDigest: replan.plan.planDigest } });
      assert.equal(overlap.isError, true, `${name} must not append titles over existing captions`);
      assert.match(toolErrorText(overlap), /CAPTION_PREVIEW_OVERLAP/);
    }
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, musicFinal.timeline);

    const chain = payload(await client.callTool({ name: "headless.evidence.inspect", arguments: { ...finalTarget, sessionId: continuedEvidence.sessionId, renderId: finalRender.renderId } }));
    assert.equal(chain.status, "observed", JSON.stringify(chain));
    assert.equal(chain.steps.length, 4);
    assert.equal(chain.conformance, "failed");
    const interrupted = payload(await client.callTool({ name: "headless.evidence.inspect", arguments: { ...finalTarget, sessionId: evidence.sessionId, renderId: finalRender.renderId } }));
    assert.equal(interrupted.status, "unavailable");
    assertAudioMix(await readAudioWindow(finalPath, 0.25), 440);
    // Each five-second occurrence loses the same source pause. The second
    // occurrence's word at source 3 s therefore starts at 8 s minus both cuts.
    const removedSeconds = Number(removedDuration.value) / Number(removedDuration.timescale);
    const expectedStartFrame = Math.round((8 - 2 * removedSeconds) * 30);
    const expectedEndFrame = expectedStartFrame + 15; // source word duration: 0.5 s
    assert.equal(Number(finalTitle.startTime.value) / Number(finalTitle.startTime.timescale) * 30, expectedStartFrame);
    assert.equal(Number(finalTitle.durationTime.value) / Number(finalTitle.durationTime.timescale) * 30, 15);
    const frameAt = async (path: string, frame: number) => {
      const { stdout } = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", path,
        "-vf", `select=eq(n\\,${frame})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
      { encoding: "buffer", maxBuffer: 320 * 180 * 3 + 1024 });
      const pixels = stdout as unknown as Buffer;
      assert.equal(pixels.length, 320 * 180 * 3, `frame ${frame} must decode`);
      return countBrightPixels(pixels);
    };
    for (const [frame, visible] of [[expectedStartFrame - 1, false], [expectedStartFrame, true],
      [expectedEndFrame - 1, true], [expectedEndFrame, false]] as const) {
      const difference = await frameAt(finalPath, frame) - await frameAt(beforeCaptionPath, frame);
      assert.equal(difference > 20, visible, `caption visibility at frame ${frame}: ${difference}`);
    }
    const titleTime = Number(finalTitle.startTime.value) / Number(finalTitle.startTime.timescale)
      + Number(finalTitle.durationTime.value) / Number(finalTitle.durationTime.timescale) / 2;
    const bright = countBrightPixels(await readVideoFrame(finalPath, titleTime));
    const baselineBright = countBrightPixels(await readVideoFrame(beforeCaptionPath, titleTime));
    assert.ok(bright > baselineBright + 20, `the final caption frame has more bright pixels (${bright} vs ${baselineBright})`);
    if (process.env.FRAMEKIT_TEST_CAPTION_OCR === "1") {
      const framePath = join(directory, "final-caption.png");
      await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(titleTime), "-i", finalPath,
        "-frames:v", "1", "-vf", "scale=1280:720:flags=lanczos", "-y", framePath]);
      const recognized = await execFileAsync(process.env.TESSERACT_BIN || "tesseract", [await realpath(framePath), "stdout", "--psm", "7", "-l", "eng"]);
      assert.equal(recognized.stdout.trim().toLowerCase(), "again");
    }
    const correctionInput = { ...replanInput, caption: { ...replanInput.caption, wordCorrections: [{ wordIndex: 1, text: "Again!" }] } };
    const correctedPlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: correctionInput }));
    assert.equal(correctedPlan.status, "available", correctedPlan.reason);
    const oldIds = captionPreview.preview.command.operations.map((operation: any) => operation.title.id);
    const readableInput = { ...replanInput, caption: { ...replanInput.caption, readability: {
      language: "en", maxCharactersPerSecond: 12, minDurationSeconds: 1, minGapSeconds: 0.1, retimeExisting: true,
    } } };
    const readablePlan = payload(await client.callTool({ name: "headless.decision.plan", arguments: readableInput }));
    assert.equal(readablePlan.status, "available", readablePlan.reason);
    const readableArgs = { ...readableInput, planDigest: readablePlan.plan.planDigest, replaceTitleIds: oldIds };
    const readablePreview = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: readableArgs }));
    assert.equal(readablePreview.readability.length, oldIds.length);
    assert.deepEqual(readablePreview.readability[0].unmet, []);
    const extended = readablePreview.preview.after.timeline.sequence.titles.find((title: any) => title.id === finalTitle.id);
    assert.equal(Number(extended.durationTime.value) / Number(extended.durationTime.timescale), 1);
    assert.deepEqual({ ...extended, durationTime: finalTitle.durationTime }, finalTitle);
    assert.equal((await client.callTool({ name: "headless.decision.preview-captions", arguments: { ...readableArgs,
      caption: { ...readableInput.caption, readability: { ...readableInput.caption.readability, minDurationSeconds: 1.5 } } } })).isError, true);
    const correctionArgs = { ...correctionInput, planDigest: correctedPlan.plan.planDigest, replaceTitleIds: oldIds };
    const invalidReplacement = await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...correctionArgs, replaceTitleIds: ["unrelated"] } });
    assert.equal(invalidReplacement.isError, true);
    assert.match(toolErrorText(invalidReplacement), /CAPTION_REPLACEMENT_INVALID/);
    const transcriptBefore = await readFile(vadArtifact);
    const staleCorrection = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: correctionArgs }));
    const correctionPreview = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: correctionArgs }));
    assert.deepEqual(correctionPreview.replacedTitleIds, oldIds);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, musicFinal.timeline);
    const replaced = payload(await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId, sequenceId, previewToken: correctionPreview.previewToken, approved: true } }));
    assert.equal(replaced.status, "applied");
    const updated = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    const newTitle = updated.timeline.sequence.titles.find((title: any) => title.id === finalTitle.id);
    assert.deepEqual({ ...newTitle, text: finalTitle.text }, finalTitle);
    assert.match(newTitle.text, /Again!/);
    assert.equal(updated.timeline.sequence.titles.length, musicFinal.timeline.sequence.titles.length);
    assert.deepEqual(await readFile(vadArtifact), transcriptBefore);
    const staleExecution = await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId, sequenceId, previewToken: staleCorrection.previewToken, approved: true } });
    assert.equal(staleExecution.isError, true);
    const staleReadability = await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: {
      projectId, sequenceId, previewToken: readablePreview.previewToken, approved: true } });
    assert.equal(staleReadability.isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, updated.timeline);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId, sequenceId, previewToken: correctionPreview.previewToken, approved: true } })).isError, true);

  } finally { if (connection) { await connection.client.close(); await connection.transport.close(); } await rm(directory, { recursive: true, force: true }); }
});

test("production MCP keeps an independent cut reviewable when short captions cannot be grouped", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-short-caption-decision-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const source = join(directory, "source.mp4");
  const analyzer = await makeHeadlessSpeechAnalyzer(directory);
  const script = await readFile(analyzer, "utf8");
  await writeFile(analyzer, script.replace('[{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }]', '[{ text: "Third", start: 0.201, end: 0.205, confidence: 0.9 }, { text: "Fourth", start: 0.206, end: 0.210, confidence: 0.9 }, { text: "Hello.", start: 1, end: 2, confidence: 0.98 }, { text: "Again", start: 4, end: 5, confidence: 0.96 }]')
    .replace('[{ start: 0, end: 2, kind: "speech", confidence: 0.99 }]', '[{ start: 1, end: 2, kind: "speech", confidence: 0.99 }, { start: 4, end: 5, kind: "speech", confidence: 0.99 }]'));
  const environment: Record<string, string> = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"),
    FRAMEKIT_SPEECH_ANALYZER: analyzer, FRAMEKIT_SPEECH_ANALYZER_VERSION: "test-vad@1", FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model", FRAMEKIT_SPEECH_REQUIRE_VAD: "1" };
  let client: Client | undefined; let transport: StdioClientTransport | undefined;
  try {
    await generateSegmentedSource(source, [{ color: "blue", duration: 5 }], 440);
    ({ client, transport } = await connectProductionClient(here, environment));
    const timeline = emptyTimeline(); timeline.project.id = "short-caption-project"; timeline.sequence.id = "short-caption-sequence";
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: timeline.project.id, sourcePath: source, expectedRevision: created.timeline.revision } }));
    const inserted = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId: timeline.project.id, sequenceId: timeline.sequence.id,
      expectedRevision: registered.project.timeline.revision, operations: [{ type: "insert-occurrence", placement: "append", occurrence: { ...occurrence("clip", registered.resource.id), durationTime: { value: "5", timescale: "1" } } }] } }));
    const revision = inserted.after.timeline.revision;
    const understandingResult = await client.callTool({ name: "media.understand", arguments: { projectId: timeline.project.id, mediaId: registered.resource.id } });
    assert.equal(understandingResult.isError, undefined, toolErrorText(understandingResult));
    assert.ok(payload(understandingResult).speech, JSON.stringify(payload(understandingResult)));
    const target = { projectId: timeline.project.id, sequenceId: timeline.sequence.id, expectedRevision: revision };
    const brief = { schemaVersion: 1, id: "short-caption", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 1, max: 5 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const pin = { ...target, mediaId: registered.resource.id, range: { start: 0, end: 5 } };
    const speechResult = await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "speech" } });
    assert.equal(speechResult.isError, undefined, toolErrorText(speechResult));
    const speechRef = payload(speechResult).ref;
    const vadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "vad" } })).ref;
    const input = { projectId: timeline.project.id, timelineId: timeline.sequence.id, revision, occurrenceId: "clip", speechRef, vadRef,
      caption: { style: "basic", maxWordsPerGroup: 1, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: -1, context: { speech: "present", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
    const before = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: timeline.project.id } }));
    const plan = payload(await client.callTool({ name: "headless.decision.plan", arguments: input }));
    assert.equal(plan.status, "available", JSON.stringify(plan));
    assert.match(plan.plan.decisions.find((item: any) => item.kind === "caption-unavailable")?.rationale ?? "", /Third|Fourth/);
    const candidateIndex = plan.plan.decisions.findIndex((item: any) => item.kind === "cut");
    assert.ok(candidateIndex >= 0, JSON.stringify(plan));
    const preview = payload(await client.callTool({ name: "headless.decision.preview-cut", arguments: { ...input, candidateIndex, planDigest: plan.plan.planDigest } }));
    assert.ok(preview.preview);
    const captionPreview = await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...input, planDigest: plan.plan.planDigest } });
    assert.equal(captionPreview.isError, true);
    const rejected = await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: timeline.project.id, sequenceId: timeline.sequence.id, previewToken: "tampered", approved: true } });
    assert.equal(rejected.isError, true);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: timeline.project.id } })).timeline, before.timeline);
    const approval = payload(await client.callTool({ name: "headless.decision.approved-preview-cut", arguments: { ...input, candidateIndex, planDigest: plan.plan.planDigest } }));
    const executed = payload(await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: timeline.project.id, sequenceId: timeline.sequence.id, previewToken: approval.previewToken, approved: true } }));
    assert.equal(executed.status, "applied", JSON.stringify(executed));
    const replay = await client.callTool({ name: "headless.decision.approved-execute-cut", arguments: { projectId: timeline.project.id, sequenceId: timeline.sequence.id, previewToken: approval.previewToken, approved: true } });
    assert.equal(replay.isError, true);
  } finally { await client?.close(); await transport?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("reviewed agent cuts can trim either occurrence edge with verified ripple", async () => {
  const { reviewedCutOperations, verifyReviewedCutReadback } = await import("@framekit/headless-application");
  const { EditingSession } = await import("../../../packages/runtime/src/index.js");
  const before = emptyTimeline(); before.resources.push({id:"m",name:"Source",mediaKind:"video"});
  const clip = { id: "a", name: "A", mediaId: "m", role: "video" as const, track: 0, startTime: {value:"0",timescale:"1"}, durationTime:{value:"10",timescale:"1"},sourceStartTime:{value:"5",timescale:"1"} };
  before.sequence.occurrences=[clip,{...clip,id:"b",startTime:{value:"10",timescale:"1"}}]; before.sequence.durationTime={value:"20",timescale:"1"};
  const digest=`sha256:${"a".repeat(64)}`;
  for (const start of [0, 9]) {
    const candidate={occurrenceId:"a",sequenceRange:{start,end:start+1,startTime:{value:String(start),timescale:"1"},durationTime:{value:"1",timescale:"1"}},sourceRange:{start:5+start,end:6+start,startTime:{value:String(5+start),timescale:"1"},durationTime:{value:"1",timescale:"1"}}};
    const ops=reviewedCutOperations(before,candidate,digest);
    assert.equal(ops[0]?.type,"split-occurrence");
    const actual = EditingSession.create({base:before}).preview(ops).after;
    assert.doesNotThrow(()=>verifyReviewedCutReadback(before,actual,candidate,digest));
    const after=structuredClone(before);after.sequence.durationTime={value:"19",timescale:"1"};
    after.sequence.occurrences=[{...clip,id:start===0?`decision-cut-${"a".repeat(16)}-right`:"a",durationTime:{value:"9",timescale:"1"},sourceStartTime:{value:String(start===0?6:5),timescale:"1"}}, {...clip,id:"b",startTime:{value:"9",timescale:"1"}}];
    assert.doesNotThrow(()=>verifyReviewedCutReadback(before,after,candidate,digest));
    after.sequence.occurrences[0]!.sourceStartTime={value:"7",timescale:"1"};
    assert.throws(()=>verifyReviewedCutReadback(before,after,candidate,digest),/READBACK_MISMATCH/);
  }
  const entire={occurrenceId:"a",sequenceRange:{start:0,end:10,startTime:{value:"0",timescale:"1"},durationTime:{value:"10",timescale:"1"}},sourceRange:{start:5,end:15,startTime:{value:"5",timescale:"1"},durationTime:{value:"10",timescale:"1"}}};
  assert.throws(()=>reviewedCutOperations(before,entire,digest),/UNAVAILABLE/);

});

test("production MCP previews and applies reviewed word omissions without altering speech evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-caption-omissions-"));
  const here = dirname(fileURLToPath(import.meta.url)); const source = join(directory, "source.mp4");
  const analyzer = await makeHeadlessSpeechAnalyzer(directory); const script = await readFile(analyzer, "utf8");
  await writeFile(analyzer, script.replace('[{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }]', '[{ text: "first.", start: 0.5, end: 1.4, confidence: 0.99 }, { text: "you", start: 1.5, end: 1.6, confidence: 0.9 }, { text: "know", start: 1.6, end: 1.7, confidence: 0.9 }, { text: "second", start: 3, end: 4, confidence: 0.99 }]')
    .replace('[{ start: 0, end: 2, kind: "speech", confidence: 0.99 }]', '[{ start: 0, end: 2, kind: "speech", confidence: 0.99 }, { start: 3, end: 5, kind: "speech", confidence: 0.99 }]'));
  const environment: Record<string, string> = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"), FRAMEKIT_SPEECH_ANALYZER: analyzer,
    FRAMEKIT_SPEECH_ANALYZER_VERSION: "test-vad@1", FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model", FRAMEKIT_SPEECH_REQUIRE_VAD: "1" };
  let client: Client | undefined; let transport: StdioClientTransport | undefined;
  try {
    await generateSegmentedSource(source, [{ color: "blue", duration: 5 }], 440);
    ({ client, transport } = await connectProductionClient(here, environment));
    const timeline = emptyTimeline(); timeline.project.id = "omission-project"; timeline.sequence.id = "sequence";
    const projectId = timeline.project.id, sequenceId = timeline.sequence.id;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: source, expectedRevision: created.timeline.revision } }));
    const inserted = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: registered.project.timeline.revision,
      operations: [{ type: "insert-occurrence", placement: "append", occurrence: { ...occurrence("clip", registered.resource.id), durationTime: { value: "5", timescale: "1" } } }] } }));
    const revision = inserted.after.timeline.revision; assert.ok(payload(await client.callTool({ name: "media.understand", arguments: { projectId, mediaId: registered.resource.id } })).speech);
    const target = { projectId, sequenceId, expectedRevision: revision };
    const brief = { schemaVersion: 1, id: "omission", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 1, max: 5 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const pin = { ...target, mediaId: registered.resource.id, range: { start: 0, end: 5 } };
    const speechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "speech" } })).ref;
    const vadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "vad" } })).ref;
    const evidencePath = join(directory, "state", "analysis-artifacts", speechRef.artifactDigest.replace(/^sha256:/, "")); const evidence = await readFile(evidencePath);
    const input = { projectId, timelineId: sequenceId, revision, occurrenceId: "clip", speechRef, vadRef,
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2, omitWordIndices: [1, 2] },
      music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: -1, context: { speech: "present", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
    const before = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    const plan = payload(await client.callTool({ name: "headless.decision.plan", arguments: input })); assert.equal(plan.status, "available", JSON.stringify(plan));
    assert.deepEqual(plan.plan.decisions.filter((item: any) => item.kind === "caption-word-omission").map((item: any) => item.word.text), ["you", "know"]);
    const groups = plan.plan.decisions.filter((item: any) => item.kind === "caption"); assert.deepEqual(groups.flatMap((item: any) => item.group.lines), ["first.", "second"]);
    const changed = await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...input, caption: { ...input.caption, omitWordIndices: [1] }, planDigest: plan.plan.planDigest } });
    assert.equal(changed.isError, true);
    const approval = payload(await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...input, planDigest: plan.plan.planDigest } }));
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
    const applied = payload(await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId, sequenceId, previewToken: approval.previewToken, approved: true } }));
    assert.equal(applied.status, "applied");
    const after = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(after.timeline.sequence.titles.map((title: any) => title.text), ["first.", "second"]);
    assert.deepEqual(await readFile(evidencePath), evidence);
    assert.equal((await client.callTool({ name: "headless.decision.approved-execute-captions", arguments: { projectId, sequenceId, previewToken: approval.previewToken, approved: true } })).isError, true);
    const newRevision = after.timeline.revision; const next = { projectId, sequenceId, expectedRevision: newRevision };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...next, expectedDigest: draft.record.digest, confirmed: true } }));
    const newSpeech = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, expectedRevision: newRevision, kind: "speech" } })).ref;
    const newVad = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, expectedRevision: newRevision, kind: "vad" } })).ref;
    const nextInput = { ...input, revision: newRevision, speechRef: newSpeech, vadRef: newVad };
    const replan = payload(await client.callTool({ name: "headless.decision.plan", arguments: nextInput }));
    assert.equal(replan.status, "available");
    const overlap = await client.callTool({ name: "headless.decision.approved-preview-captions", arguments: { ...nextInput, planDigest: replan.plan.planDigest } });
    assert.equal(overlap.isError, true); assert.match(toolErrorText(overlap), /CAPTION_PREVIEW_OVERLAP/);
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, after.timeline);
  } finally { await client?.close(); await transport?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production MCP rebinds source speech after split reorder and restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-speech-rebind-"));
  const here = dirname(fileURLToPath(import.meta.url)); const source = join(directory, "source.mp4");
  const analyzer = await makeHeadlessSpeechAnalyzer(directory);
  const script = await readFile(analyzer, "utf8");
  await writeFile(analyzer, script.replace('[{ text: "highlight", start: 0.5, end: 1.4, confidence: 0.99 }]', '[{ text: "first", start: 0.5, end: 1.4, confidence: 0.99 }, { text: "second", start: 3, end: 4, confidence: 0.99 }]')
    .replace('[{ start: 0, end: 2, kind: "speech", confidence: 0.99 }]', '[{ start: 0, end: 2, kind: "speech", confidence: 0.99 }, { start: 3, end: 5, kind: "speech", confidence: 0.99 }]'));
  const environment: Record<string, string> = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state"),
    FRAMEKIT_SPEECH_ANALYZER: analyzer, FRAMEKIT_SPEECH_ANALYZER_VERSION: "test-vad@1", FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model", FRAMEKIT_SPEECH_REQUIRE_VAD: "1" };
  let client: Client | undefined; let transport: StdioClientTransport | undefined;
  try {
    await generateSegmentedSource(source, [{ color: "blue", duration: 5 }], 440);
    ({ client, transport } = await connectProductionClient(here, environment));
    const timeline = emptyTimeline(); timeline.project.id = "speech-rebind"; timeline.sequence.id = "sequence";
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId: timeline.project.id, sourcePath: source, expectedRevision: created.timeline.revision } }));
    const inserted = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId: timeline.project.id, sequenceId: timeline.sequence.id, expectedRevision: registered.project.timeline.revision,
      operations: [{ type: "insert-occurrence", placement: "append", occurrence: { ...occurrence("clip", registered.resource.id), durationTime: { value: "5", timescale: "1" } } }] } }));
    const revision = inserted.after.timeline.revision; const projectId = timeline.project.id, sequenceId = timeline.sequence.id;
    const understood = await client.callTool({ name: "media.understand", arguments: { projectId, mediaId: registered.resource.id } });
    assert.ok(payload(understood).speech);
    const target = { projectId, sequenceId, expectedRevision: revision };
    const brief = { schemaVersion: 1, id: "rebind", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 1, max: 5 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    const pin = { ...target, mediaId: registered.resource.id, range: { start: 0, end: 5 } };
    const oldSpeech = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "speech" } })).ref;
    const oldVad = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, kind: "vad" } })).ref;
    const split = payload(await client.callTool({ name: "headless.edit.execute", arguments: { ...target, operations: [{ type: "split-occurrence", occurrenceId: "clip", splitOffsetTime: { value: "5", timescale: "2" }, newOccurrenceId: "right" }] } }));
    const moved = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: split.after.timeline.revision,
      operations: [{ type: "move-occurrence", occurrenceId: "clip", startTime: { value: "5", timescale: "2" } }, { type: "move-occurrence", occurrenceId: "right", startTime: { value: "0", timescale: "1" } }] } }));
    await client.close(); await transport.close(); ({ client, transport } = await connectProductionClient(here, environment));
    const before = payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } }));
    assert.deepEqual(before.timeline.revision, moved.after.timeline.revision);
    const current = { projectId, sequenceId, expectedRevision: before.timeline.revision };
    payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...current, expectedDigest: draft.record.digest, confirmed: true } }));
    const input = { projectId, timelineId: sequenceId, revision: current.expectedRevision, occurrenceId: "clip", speechRef: oldSpeech, vadRef: oldVad,
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 }, music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: -1,
        context: { speech: "present", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
    assert.equal(payload(await client.callTool({ name: "headless.decision.plan", arguments: input })).status, "unavailable");
    const speechRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, expectedRevision: current.expectedRevision, kind: "speech" } })).ref;
    const vadRef = payload(await client.callTool({ name: "headless.analysis.pin", arguments: { ...pin, expectedRevision: current.expectedRevision, kind: "vad" } })).ref;
    assert.equal(speechRef.artifactDigest, oldSpeech.artifactDigest); assert.deepEqual(speechRef.analysisRevision, oldSpeech.analysisRevision);
    for (const [id, text, expected] of [["clip", "first", 3], ["right", "second", 0.5]] as const) {
      const result = payload(await client.callTool({ name: "headless.decision.plan", arguments: { ...input, occurrenceId: id, speechRef, vadRef } }));
      assert.equal(result.status, "available", JSON.stringify(result));
      const words = result.plan.decisions.filter((item: any) => item.kind === "caption").flatMap((item: any) => item.group.words);
      assert.equal(words.length, 1); assert.equal(words[0].text, text); assert.equal(words[0].sequenceRange.start, expected);
    }
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, before.timeline);
  } finally { await client?.close(); await transport?.close(); await rm(directory, { recursive: true, force: true }); }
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
  const mediaHint = /operations\[1\]\.kit\.logo\.mediaId.*headless\.media\.register/;
  const digestHint = /operations\[1\]\.kit\.logo\.sourceDigest.*headless\.media\.register/;
  for (const [fields, hint] of [
    [{}, mediaHint], [{ mediaId: " " }, mediaHint], [{ mediaId: "missing" }, mediaHint],
    [{ mediaId: base.resource.id }, mediaHint], [{ resourceId: image.resource.id }, mediaHint],
    [{ mediaId: image.resource.id, resourceId: base.resource.id }, mediaHint],
    [{ mediaId: image.resource.id, sourceDigest: "" }, digestHint],
    [{ mediaId: image.resource.id, sourceDigest: "0".repeat(64) }, digestHint],
  ] as const) {
    const invalid = [operations[1], { type: "set-brand-kit", kit: { ...kit, logo: { transform: kit.logo.transform, ...fields } } }];
    for (const name of ["headless.edit.preview", "headless.edit.approved-preview", "headless.edit.execute"]) {
      const result = await client.callTool({ name, arguments: { projectId, ...target, operations: invalid } });
      assert.equal(result.isError, true);
      assert.match(toolErrorText(result), hint);
      assert.doesNotMatch(toolErrorText(result), /previewToken/);
    }
    await assert.rejects(service.previewApprovedEdit(projectId, { schemaVersion: 1, expectedRevision: target.expectedRevision,
      operations: invalid } as any, sequenceId), hint);
  }
  assert.deepEqual(await inspect(), image.project.timeline);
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

test("guided rough-cut carries a brief through review, cancellation, stale inputs and local delivery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-guided-"));
  const environment = {
    ...Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => item[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  };
  const { client, transport } = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), environment);
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    const source = join(directory, "fixture-red-440hz.mp4");
    const guided = { brief: "Open with red", name: "First shot", sources: [source],
      width: 320, height: 180, fps: 30, videoPath: join(directory, "cut.mp4"), xmlPath: join(directory, "cut.fcpxml") };
    const preview = (args = guided) => client.callTool({ name: "headless.rough-cut.preview", arguments: { guided: args } });
    const accept = (review: any, approved = true) => client.callTool({ name: review.next.tool, arguments: { ...review.next.arguments, approved } });
    const inspect = async (review: any) => payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId: review.projectId } })).timeline;
    const reviewResult = await preview();
    assert.equal(reviewResult.isError, undefined, toolErrorText(reviewResult));
    const review = payload(reviewResult);
    assert.equal(review.plan.query.query, guided.brief);
    assert.ok(review.provenance[0].sourceIdentity.sourceDigest);
    assert.deepEqual(review.next.arguments, { planDigest: review.planDigest });
    assert.equal(review.next.tool, "headless.rough-cut.execute");
    assert.ok(review.progress);
    assert.equal((reviewResult.content as any[])[1].type, "image");
    const before = await inspect(review);
    assert.equal(payload(await accept(review, false)).status, "cancelled");
    assert.equal((await accept(review)).isError, true);
    assert.deepEqual(await inspect(review), before);
    assert.equal((await preview({ ...guided, sources: [join(directory, "missing.mp4")] })).isError, true);
    assert.equal((await preview({ ...guided, sources: [source], xmlPath: source })).isError, true);
    const stale = payload(await preview());
    const original = await readFile(source);
    await writeFile(source, "changed");
    assert.equal((await accept(stale)).isError, true);
    await writeFile(source, original);
    assert.deepEqual((await inspect(stale)).revision, stale.plan.revision);
    const changed = payload(await preview());
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: {
      projectId: changed.projectId, sourcePath: join(directory, "fixture-blue-880hz.mp4"), expectedRevision: changed.plan.revision,
    } }));
    assert.equal((await accept(changed)).isError, true);
    assert.deepEqual(await inspect(changed), registered.project.timeline);
    for (const path of [guided.videoPath, guided.xmlPath]) {
      await writeFile(path, "preserve");
      const blocked = await preview();
      if (!blocked.isError) {
        const pending = payload(blocked);
        assert.equal((await accept(pending)).isError, true);
        assert.deepEqual((await inspect(pending)).revision, pending.plan.revision);
      }
      assert.equal(await readFile(path, "utf8"), "preserve");
      await rm(path);
      await rm(guided.videoPath, { force: true });
    }
    const ready = payload(await preview());
    const result = await accept(ready);
    assert.equal(result.isError, undefined, toolErrorText(result));
    const local = payload(result);
    assert.equal(local.status, "local-complete");
    assert.equal(local.render.status, "passed");
    assert.equal(local.fcpxmlArtifact.verified, true);
    assert.equal(local.planDigest, ready.planDigest);
    assert.deepEqual(local.after.timeline.revision, (await inspect(ready)).revision);
    assert.equal(local.next, null);
    assert.equal((await accept(ready)).isError, true);
    assert.equal((await inspect(ready)).sequence.occurrences.length, 1);
  } finally {
    await client.close();
    await transport.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("guided rough-cut discovers footage, follows brief order and binds optional native preview", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-guided-publish-"));
  const footage = join(directory, "footage");
  const { client, transport } = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
    ...Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => item[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_FCPXML_PATH: join(directory, "missing.fcpxml"), FRAMEKIT_STATE_DIR: join(directory, "state"),
  });
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", footage]);
    const guided = { brief: "Start with green, then blue, then red", name: "Three shots", sources: [footage],
      width: 320, height: 180, fps: 30, videoPath: join(directory, "cut.mp4"), xmlPath: join(directory, "cut.fcpxml"),
      targetLibraryPath: join(directory, "Disposable.fcpbundle") };
    const review = payload(await client.callTool({ name: "headless.rough-cut.preview", arguments: { guided } }));
    assert.deepEqual(review.plan.shots.map((shot: any) => shot.sourceIdentity.source.split("/").pop()),
      ["fixture-green-1320hz.mp4", "fixture-blue-880hz.mp4", "fixture-red-440hz.mp4"]);
    const local = payload(await client.callTool({ name: review.next.tool, arguments: { ...review.next.arguments, approved: true } }));
    assert.equal(local.status, "local-complete");
    assert.equal(local.next.tool, "artifact.publish.preview");
    const prepare = () => client.callTool({ name: local.next.tool, arguments: local.next.arguments });
    const wrong = await client.callTool({ name: local.next.tool, arguments: {
      ...local.next.arguments, targetLibraryPath: join(directory, "Other.fcpbundle"),
    } });
    assert.equal(wrong.isError, true);
    const prepared = payload(await prepare());
    assert.equal(review.delivery.preflight.operations.import.status, "blocked");
    assert.equal(prepared.deliveryProgress.lastVerifiedStage, "mp4-fcpxml");
    assert.equal(prepared.deliveryProgress.jobId, prepared.jobId);
    assert.deepEqual(prepared.deliveryProgress.outputs, local.delivery.outputs);
    assert.deepEqual(prepared.deliveryProgress.revision, local.delivery.revision);
    const status = payload(await client.callTool({ name: "artifact.publish.status", arguments: { jobId: prepared.jobId } }));
    assert.deepEqual(status.deliveryProgress, prepared.deliveryProgress);
    const originalXml = await readFile(guided.xmlPath);
    await writeFile(guided.xmlPath, "changed after approval");
    const stale = payload(await client.callTool({ name: "artifact.publish.status", arguments: { jobId: prepared.jobId } }));
    assert.equal(stale.jobId, prepared.jobId);
    assert.equal(stale.nextAction, "inspect");
    assert.equal(stale.nativeVerified, false);
    assert.notEqual(stale.next?.tool, "artifact.publish.execute");
    await writeFile(guided.xmlPath, originalXml);
    assert.equal(prepared.sourceProof.planDigest, review.planDigest);
    assert.equal(prepared.sourceProof.renderId, local.render.renderId);
    assert.equal(prepared.nativeVerified, false);
    assert.deepEqual(prepared.next.arguments, { jobId: prepared.jobId });
    assert.equal((await client.callTool({ name: prepared.next.tool, arguments: prepared.next.arguments })).isError, true);
    assert.equal(prepared.resume.projectId, prepared.sourceProof.projectId);
    assert.deepEqual(prepared.resume.expectedRevision, prepared.sourceProof.canonicalRevision);
    // A synthetic receipt exercises restart ordering without operating Final Cut.
    const jobs = join(directory, "state", "publish-jobs");
    const path = join(jobs, prepared.jobId + ".json");
    const stored = JSON.parse(await readFile(path, "utf8"));
    const target = { kind: "editor.project", libraryId: "l", eventId: "e", projectId: "p", sequenceId: "s",
      projectName: "Fixture", libraryPath: prepared.targetLibraryPath };
    const digest = "f".repeat(64);
    const { sourceTransactionId, sourcePath, sourceTarget, targetLibraryPath } = stored.job;
    Object.assign(stored.job, { state: "verified", nextAction: "none", createdTarget: target,
      result: { verified: true, createdTarget: target, sourceTransactionId, sourcePath, sourceTarget, targetLibraryPath,
        sourceMediaIntegrity: { unchanged: true, digests: [...prepared.sourceProof.sourceMediaDigests].reverse() },
        semanticReadback: { verified: true, expectedDigest: digest, observedDigest: digest, checked: FINAL_CUT_PUBLISH_READBACK_CHECKS } } });
    await writeFile(path, JSON.stringify(stored));
    const restarted = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
      PATH: process.env.PATH!, HOME: directory, FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
      FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_STATE_DIR: join(directory, "state"),
      FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    });
    try {
      const inspect = async () => payload(await restarted.client.callTool({ name: "editor.native.handoff.readiness",
        arguments: { resume: prepared.resume } }));
      const verifiedJob = structuredClone(stored.job);
      stored.runtime = { importAttempted: true, targetLibraryPath: stored.job.targetLibraryPath };
      delete stored.job.result;
      delete stored.job.createdTarget;
      Object.assign(stored.job, { state: "verification-pending", nextAction: "status",
        error: { code: "PUBLISH_EVIDENCE_UNAVAILABLE", message: "Unknown dispatch" } });
      await writeFile(path, JSON.stringify(stored));
      const uncertain = await inspect();
      assert.equal(uncertain.status, "blocked");
      assert.equal(uncertain.deliveryProgress.jobId, prepared.jobId);
      assert.deepEqual(uncertain.deliveryProgress.outputs, local.delivery.outputs);
      assert.equal(uncertain.deliveryProgress.nativeVerified, false);
      assert.equal(uncertain.next.tool, "artifact.publish.status");
      assert.deepEqual(uncertain.next.arguments, { jobId: prepared.jobId });
      stored.job = verifiedJob;
      delete stored.runtime;
      await writeFile(path, JSON.stringify(stored));
      const historical = await inspect();
      assert.equal(historical.status, "historical");
      assert.equal(historical.deliveryProgress.lastVerifiedStage, "verified");
      assert.equal(historical.currentTargetVerified, false);
      assert.deepEqual(historical.deliveryProgress.outputs, local.delivery.outputs);
      assert.equal(historical.deliveryProgress.destination, "final-cut");
      assert.equal(historical.deliveryProgress.jobId, prepared.jobId);
      await writeFile(path + ".writing", "another writer");
      assert.equal((await inspect()).deliveryGuidance.nextAction, "inspect");
      await unlink(path + ".writing");
      await writeFile(guided.xmlPath, "changed");
      assert.equal((await inspect()).status, "blocked");
      assert.equal(await readFile(path, "utf8"), JSON.stringify(stored));
      assert.deepEqual(await readdir(jobs), [prepared.jobId + ".json"]);
    } finally {
      await restarted.client.close();
      await restarted.transport.close();
    }
    assert.equal((await prepare()).isError, true);
    await writeFile(path, "{");
    const conflicting = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
      PATH: process.env.PATH!, HOME: directory, FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
      FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_STATE_DIR: join(directory, "state"),
      FRAMEKIT_FCPXML_PATH: join(directory, "missing.fcpxml"), FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    });
    try {
      const response = payload(await conflicting.client.callTool({ name: "editor.native.handoff.readiness",
        arguments: { resume: prepared.resume } }));
      assert.equal(response.deliveryGuidance.nextAction, "inspect");
      assert.equal(await readFile(path, "utf8"), "{");
    } finally {
      await conflicting.client.close();
      await conflicting.transport.close();
    }
  } finally {
    await client.close(); await transport.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("visual shot review ranks repeated scenes and preserves selected frames through approval", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-visual-review-"));
  const sourcePath = join(directory, "silent.mp4");
  const analyzer = join(directory, "scenes.sh");
  const visual = {
    observedRange: { start: 0, end: 2 },
    scenes: [
      { id: "early", label: "pour", start: 0, end: 1, confidence: 0.5 },
      { id: "repeat", label: "pour", start: 1, end: 2, confidence: 0.7 },
      { id: "best", label: "pour", start: 1, end: 2, confidence: 0.95 },
    ],
    motion: { score: 0.2, label: "low" }, subjects: [], keyframes: [],
  };
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_VISUAL_ANALYZER_VERSION: "test-v1", FRAMEKIT_VISUAL_ANALYZER_MODEL_ID: "fixture-model",
    FRAMEKIT_STATE_DIR: join(directory, "state"), FRAMEKIT_VISUAL_ANALYZER: analyzer,
    FRAMEKIT_SPEECH_ANALYZER: "", FRAMEKIT_AUDIO_ANALYZER: "",
  };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await writeFile(analyzer, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify(visual)}'\n`, { mode: 0o755 });
    const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
    await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2", "-an", sourcePath]);
    const here = dirname(fileURLToPath(import.meta.url));
    connection = await connectProductionClient(here, env);
    const { client } = connection;
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const created = payload(await call("headless.project.create", { timeline: emptyTimeline() }));
    const projectId = created.timeline.project.id;
    const registered = payload(await call("headless.media.register", { projectId, sourcePath, expectedRevision: created.timeline.revision }));
    const { id: mediaId, sourceDigest } = registered.resource;
    const visualReview = { mediaIds: [mediaId], actions: ["pour", "serve"] };
    const review = payload(await call("rough-cut.plan", { projectId, visualReview }));
    assert.deepEqual(review.missingActions, ["serve"]);
    assert.equal(review.localReviews, undefined);
    assert.equal(payload(await call("media.understand", { projectId, mediaId })).signalDiscovery, undefined);
    const indexed = payload(await call("rough-cut.plan", { projectId, scene: "pour" }));
    assert.ok(indexed.shots.length > 0, "production MCP reuses pinned visual evidence");
    assert.deepEqual(review.candidates.map((c: any) => [c.startFrame, c.endFrame, c.confidence]), [[30, 60, 0.95], [0, 30, 0.5]]);
    assert.equal(review.sources[0].audio, "absent");
    assert.deepEqual(review.sources[0].motion, visual.motion);
    const selection = { mediaId, sourceDigest, action: "pour", startFrame: 36, endFrame: 51 };
    const select = (startFrame: number) => call("rough-cut.plan", { projectId, visualReview: { ...visualReview, selections: [{ ...selection, startFrame }] } });
    assert.equal((await select(29)).isError, true);
    const { plan } = payload(await select(36));
    const request = { projectId, sequenceId: created.timeline.sequence.id, plan,
      render: { outputPath: join(directory, "edit.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } };
    const ordinary = payload(await call("rough-cut.plan", { projectId, scene: "pour" }));
    assert.deepEqual(ordinary.shots.map((shot: any) => shot.visualEvidence.id), ["best", "early"]);
    assert.equal(ordinary.candidateDiagnostics.rejected.duplicate, 1);
    const ordinaryPreview = payload(await call("headless.rough-cut.preview", { ...request, plan: ordinary }));
    assert.equal(ordinaryPreview.storyboard.samples.length, 2);
    assert.deepEqual(ordinaryPreview.provenance[0].visualEvidence, ordinary.shots[0].visualEvidence);
    const clipped = payload(await call("rough-cut.plan", { projectId, scene: "pour", range: { start: 0.011, end: 0.989 } }));
    const trimmed = payload(await call("headless.rough-cut.preview", { ...request, plan: clipped }));
    const shown = trimmed.provenance[0].sourceRange;
    assert.ok(shown.start >= 0.011 && shown.end <= 0.989 && shown.end > shown.start);
    const previewResult = await call("headless.rough-cut.preview", request);
    const preview = payload(previewResult);
    const sample = preview.storyboard.samples[0];
    assert.deepEqual([sample.mediaId, sample.sourceDigest, sample.sourceSeconds], [mediaId, sourceDigest, 1.2]);
    const panel = join(directory, "panel.png");
    await writeFile(panel, Buffer.from((previewResult.content as any[])[1].data, "base64"));
    const checksum = async (path: string, filter: string) => (await execFileAsync(ffmpeg, ["-v", "error", "-i", path, "-vf", filter,
      "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "md5", "-"])).stdout;
    assert.equal(await checksum(panel, "null"), await checksum(sourcePath, "select=eq(n\\,36),scale=640:360"));
    assert.deepEqual(payload(await call("headless.project.inspect", { projectId })).timeline, registered.project.timeline);
    const executed = payload(await call("headless.rough-cut.execute", { ...request, approved: true, planDigest: preview.planDigest }));
    const [clip] = executed.after.timeline.sequence.occurrences;
    const frames = (t: { value: string; timescale: string }) => Number(t.value) * 30 / Number(t.timescale);
    assert.deepEqual([clip.mediaId, frames(clip.sourceStartTime), frames(clip.durationTime)], [mediaId, 36, 15]);
    await client.close();
    connection = await connectProductionClient(here, { ...env, FRAMEKIT_VISUAL_ANALYZER: "" });
    const discover = () => connection!.client.callTool({ name: "rough-cut.plan", arguments: { projectId, visualReview } });
    const unavailable = payload(await discover());
    assert.equal(unavailable.sources[0].visual, "unavailable");
    assert.deepEqual(unavailable.plan.shots, []);
    assert.deepEqual(unavailable.missingActions, visualReview.actions);
    await writeFile(sourcePath, "changed");
    assert.equal((await discover()).isError, true);
  } finally {
    await connection?.client.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("workflow discovery checks project inputs and render dependencies during retained search", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-workflow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
  const source = join(directory, "fixture-red-440hz.mp4");
  const options = { directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe() };
  const service = new HeadlessProjectService({ ...options, renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier() });
  const { timeline } = await service.create(emptyTimeline());
  const projectId = timeline.project.id;
  const sequenceId = timeline.sequence.id;
  const registered = await service.registerMedia(projectId, source, timeline.revision);
  const edit = await service.executeEdit(projectId, { schemaVersion: 1, expectedRevision: registered.project.timeline.revision,
    operations: [{ type: "insert-occurrence", occurrence: occurrence("clip", registered.resource.id) }] }, sequenceId);
  const target = { provider: "final-cut" as const, libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence" };
  const artifactPath = join(directory, "existing.fcpxml");
  const expectedRevision = edit.after.timeline.revision;
  await service.exportFcpxml(projectId, sequenceId, expectedRevision, artifactPath, target);
  const workflow = { projectId, sequenceId, expectedRevision, artifactPath,
    render: { outputPath: join(directory, "out.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
    fcpxml: { outputPath: join(directory, "out.fcpxml"), target } };
  const path = join(directory, "pending.json");
  const canonicalRecovery = new FileCanonicalRecoveryGuard(path);
  await canonicalRecovery.beginNative("native.searchmedia");
  const before = await readFile(path);
  let probes = 0;
  async function inspect(headlessProjects: HeadlessProjectService, input: object) {
    const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId, timelineId: sequenceId, projectName: "Test", timelineName: "Main", clips: [] }));
    runtime.inspectEditor = async () => { probes++; throw new Error("unexpected bridge inspection"); };
    const server = createMcpServer(runtime, { headlessProjects, canonicalRecovery, processMode: "headed",
      connectionStatus: () => { probes++; throw new Error("unexpected connection"); },
      inspectConsole: async () => { probes++; return "unlocked"; } });
    const client = new Client({ name: "workflow", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      const read = async (name: string) => payload(await client.callTool({ name, arguments: { workflow: input } }));
      const result = await read("editor.native.handoff.readiness");
      assert.deepEqual((await read("connection.status")).nativeHandoffReadiness, result);
      assert.equal(JSON.stringify(result).includes(directory), false);
      return result.workflowCapabilities.operations;
    } finally {
      await client.close();
      await server.close();
    }
  }
  const steps = await inspect(service, workflow);
  for (const name of ["search", "render", "xmlGeneration", "xmlValidation", "recoveryInspection"]) {
    assert.equal(steps[name].status, "ready", JSON.stringify(steps[name]));
  }
  assert.equal(steps.import.status, "blocked");
  assert.equal(steps.nativeEditing.status, "blocked");
  assert.equal(steps.planning.status, "blocked", "no analyzed shots");
  assert.equal(steps.planning.diagnostics.nextAction, "configure_provider");
  assert.deepEqual(steps.planning.diagnostics.requirements.silentVisual, ["visual"]);
  assert.equal((await inspect(service, {})).search.status, "unknown");
  assert.equal((await inspect(service, { projectId })).render.status, "unknown");
  assert.equal((await inspect(new HeadlessProjectService(options), workflow)).render.status, "blocked");
  const missing = new HeadlessProjectService({ ...options, renderer: new FfmpegTimelineRenderer({ ffmpegPath: join(directory, "absent") }), verifier: new FfmpegRenderVerifier() });
  assert.equal((await inspect(missing, workflow)).render.status, "blocked");
  assert.equal(existsSync(workflow.render.outputPath), false);
  assert.equal(existsSync(workflow.fcpxml.outputPath), false);
  const untested = new HeadlessProjectService({ ...options, renderer: new FfmpegTimelineRenderer(),
    verifier: { verify: async () => { throw new Error("must not execute"); } } });
  assert.equal((await inspect(untested, workflow)).render.status, "unknown");
  const stale = await inspect(service, { ...workflow, expectedRevision: timeline.revision });
  assert.equal(stale.render.status, "blocked");
  assert.equal(stale.xmlGeneration.status, "blocked");
  const malformed = join(directory, "truncated.fcpxml");
  await writeFile(malformed, (await readFile(artifactPath, "utf8")).split("</fcpxml>")[0]!);
  assert.equal((await inspect(service, { artifactPath: malformed })).xmlValidation.status, "blocked");
  await unlink(source);
  const offline = await inspect(service, workflow);
  for (const name of ["search", "planning", "render", "xmlGeneration"]) assert.equal(offline[name].status, "blocked");
  assert.equal(probes, 0);
  assert.deepEqual(await readFile(path), before);
});

for (const [width, height, durations] of [
  [640, 360, [5]], [640, 360, [1, 1, 1, 2]], [320, 180, [5]], [1920, 1080, [5]],
] as const) {
  test(`approved canvas ${width}x${height} at 24 fps maps ${durations.length} sources to editable XML`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "rough-canvas-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { client } = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
      HOME: dir, PATH: process.env.PATH!, FRAMEKIT_STATE_DIR: join(dir, "state"),
      FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
      FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(dir, "absent.sock"),
    });
    t.after(() => client.close());
    const sources = [];
    for (const [i, duration] of durations.entries()) {
      const path = join(dir, `take-${i}.mp4`);
      await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
        `color=c=${["red", "green", "blue", "yellow"][i]}:s=320x180:r=30:d=${duration}`, "-an", path]);
      sources.push(path);
    }
    const guided = { name: "Canvas", brief: "montage", sources, width, height,
      videoPath: join(dir, "review.mp4"), xmlPath: join(dir, "edit.fcpxml") };
    const review = payload(await client.callTool({ name: "headless.rough-cut.preview", arguments: { guided } }));
    const result = payload(await client.callTool({ name: "headless.rough-cut.execute",
      arguments: { planDigest: review.planDigest, approved: true } }));
    assert.equal(result.fcpxmlArtifact.verified, true);
    assert.equal(result.fcpxmlArtifact.digest, review.fcpxml.digest);
    const expected = review.after.timeline as TimelineIr;
    const render = review.outputIntent.render;
    assert.deepEqual([render.width, render.height, rationalSeconds(render.frameRate)], [width, height, 24]);
    assert.equal(rationalSeconds(expected.sequence.frameDuration), 1 / 24);
    assert.equal(rationalSeconds(expected.sequence.durationTime), 5);
    const probe = await execFileAsync(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-count_frames",
      "-show_entries", "stream=width,height,avg_frame_rate,nb_read_frames", "-of", "json", guided.videoPath]);
    assert.deepEqual(JSON.parse(probe.stdout).streams, [{ width, height, avg_frame_rate: "24/1", nb_read_frames: "120" }]);
    const { resources, library } = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "",
      isArray: (name, _path, _leaf, attribute) => !attribute && ["format", "asset", "asset-clip"].includes(name) }).parse(await readFile(guided.xmlPath, "utf8")).fcpxml;
    const sequence = library.event.project.sequence;
    const format = (id: string) => {
      const { width, height, frameDuration } = resources.format.find((item: { id: string }) => item.id === id);
      return [Number(width), Number(height), frameDuration];
    };
    assert.deepEqual(format(sequence.format), [width, height, "1/24s"]);
    assert.equal(sequence.duration, "5s");
    const clips = sequence.spine["asset-clip"];
    assert.equal(clips.length, durations.length);
    assert.equal(clips.length, expected.sequence.occurrences.length);
    let offset = 0;
    for (const [i, duration] of durations.entries()) {
      const clip = clips[i];
      const asset = resources.asset.find((item: { id: string }) => item.id === clip.ref);
      assert.deepEqual(format(asset.format), [320, 180, "1/30s"]);
      const occurrence = expected.sequence.occurrences[i]!;
      const resource = expected.resources.find(item => item.id === occurrence.mediaId)!;
      assert.equal(fileURLToPath(asset["media-rep"].src), resource.source);
      assert.equal(resource.source, review.plan.shots[i].sourceIdentity.source);
      assert.deepEqual([rationalSeconds(occurrence.startTime), rationalSeconds(occurrence.sourceStartTime!),
        rationalSeconds(occurrence.durationTime)], [offset, 0, duration]);
      assert.deepEqual([clip.offset, clip.start, clip.duration], [`${offset}s`, "0s", `${duration}s`]);
      offset += duration;
    }
  });
}

for (const [input, output, scale, cuts, variable = false, inferred = false] of [
  [30, 24, 1, [[1, 6], [12, 6], [20, 4]], false, true],
  [30, 30, 1, [[1, 8], [12, 7], [20, 5]], false, true],
  [30, 24, 1, [[1, 8], [15, 4], [1, 1], [3, 2]]],
  [30, 24, 1, [[1, 8], [11, 4], [3, 4]], true],
  [30, 24, 1, Array.from({ length: 48 }, (_, i) => [i % 20, i % 3 + 1] as const)],
  [24, 24, 1, [[1, 8], [9, 1]]],
  [30, 30, 1, [[1, 8], [9, 1]]],
  [30000, 24000, 1001, [[1, 8], [11, 4]]],
] as const) {
  test(`source clock ${input}/${scale} to ${output}/${scale} preserves approved frame IDs (${cuts.length} cuts, VFR ${variable})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "frame-clock-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const sourcePath = join(dir, "ids.mp4");
    const video = join(dir, "review.mp4");
    const xml = join(dir, "edit.fcpxml");
    const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
    // Frame n is a uniform luma 24 + 6n. File PTS starts two seconds after zero.
    await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
      `nullsrc=s=64x64:r=${input}/${scale},geq=lum='24+6*N':cb=128:cr=128`, ...(variable ? ["-vf", "select='not(eq(n,3)+eq(n,8))'", "-fps_mode", "vfr"] : []),
      "-frames:v", variable ? "28" : "30", "-output_ts_offset", "2", "-c:v", "libx264", "-qp", "0", sourcePath]);
    const omitted = (id: number) => variable && (id === 3 || id === 8);
    async function clock(path: string, rate: number, count: number, origin: number) {
      const probe = await execFileAsync(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=time_base,duration_ts:frame=pts", "-of", "json", path]);
      const { streams: [stream], frames } = JSON.parse(probe.stdout);
      const [n, d] = stream.time_base.split("/").map(Number);
      assert.equal(stream.duration_ts * n * rate, count * scale * d);
      assert.deepEqual(frames.map(({ pts }: { pts: number }) => (pts * n - origin * d) * rate),
        Array.from({ length: count }, (_, i) => i).filter(i => !origin || !omitted(i)).map(i => i * scale * d));
    }
    await clock(sourcePath, input, 30, 2);
    const { client } = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
      HOME: dir, PATH: process.env.PATH!, FRAMEKIT_STATE_DIR: join(dir, "state"),
      FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    });
    t.after(() => client.close());
    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, toolErrorText(result));
      return payload(result);
    }
    const time = (frames: number, rate: number) => ({ value: String(frames * scale), timescale: String(rate) });
    const timeline = emptyTimeline();
    timeline.sequence.frameDuration = time(1, output);
    const { project: { id: projectId }, sequence: { id: sequenceId }, revision } =
      (await call("headless.project.create", { timeline })).timeline;
    const { resource, project } = await call("headless.media.register", { projectId, sourcePath, expectedRevision: revision });
    // Inferred windows [1,9), [12,19), [20,25) shrink, grow and hold at 24 fps.
    const sourceEnds = [9, 19, 25];
    const shots = cuts.map(([first, length], i) => ({
      order: i + 1, sourceIdentity: { mediaId: resource.id, source: resource.source, sourceDigest: resource.sourceDigest,
        mediaKind: "video", duration: rationalSeconds(resource.metadata.durationTime) },
      range: inferred ? { start: first / input, end: sourceEnds[i]! / input }
        : { start: first * scale / input, end: first * scale / input + length * scale / output,
        startTime: time(first, input), durationTime: time(length, output) },
      confidence: 1, matchedProperties: ["frame"], rationale: "frame identity",
    }));
    const request = { projectId, sequenceId, plan: { planner: { id: "framekit.rough-cut", version: 1 },
      revision: project.timeline.revision, query: { query: "frame" }, shots, warnings: [] },
      render: { outputPath: video, format: "mp4", width: 64, height: 64, frameRate: { value: String(output), timescale: String(scale) } },
      fcpxml: { path: xml, target: { provider: "final-cut", libraryUid: "lib", eventUid: "event", projectUid: projectId, sequenceUid: sequenceId } } };
    if (input !== output) {
      const short = { ...shots[0], range: { start: 0, end: scale / input, startTime: time(0, input), durationTime: time(1, input) } };
      const rejected = await client.callTool({ name: "headless.rough-cut.preview",
        arguments: { ...request, plan: { ...request.plan, shots: [short] } } });
      assert.equal(rejected.isError, true);
      assert.match(toolErrorText(rejected), /whole sequence frames/);
      const incompatible = await client.callTool({ name: "headless.rough-cut.preview",
        arguments: { ...request, render: { ...request.render, frameRate: { value: "25", timescale: "1" } } } });
      assert.equal(incompatible.isError, true);
      assert.match(toolErrorText(incompatible), /whole output frames/);
    }
    const preview = await client.callTool({ name: "headless.rough-cut.preview", arguments: request });
    const review = payload(preview);
    const sheet = (preview.content as Array<{ type: string; data: string }>).find(item => item.type === "image");
    assert.ok(sheet);
    const png = join(dir, "sheet.png");
    await writeFile(png, Buffer.from(sheet.data, "base64"));
    const tiles = await execFileAsync(ffmpeg, ["-v", "error", "-i", png, "-vf", "format=yuv420p,extractplanes=y",
      "-f", "rawvideo", "pipe:1"], { encoding: "buffer", maxBuffer: 2_000_000 });
    const result = await call("headless.rough-cut.execute", { ...request, planDigest: review.planDigest, approved: true });
    assert.equal(result.fcpxmlArtifact.digest, review.fcpxml.digest);
    const expected = cuts.flatMap(([first, length]) => Array.from({ length }, (_, j) => {
      const id = first + Math.floor(j * input / output);
      return omitted(id) ? id - 1 : id;
    }));
    await clock(video, output, expected.length, 0);
    const raw = await execFileAsync(ffmpeg, ["-v", "error", "-i", video, "-vf", "extractplanes=y",
      "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"], { encoding: "buffer" });
    const frameId = (luma: number) => Math.floor((luma - 24) / 6 + 0.5);
    const ids = Array.from({ length: raw.stdout.length / 4096 }, (_, i) => frameId(raw.stdout[i * 4096]!));
    const { resources, library } = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "",
      isArray: (name, _path, _leaf, attr) => !attr && ["asset-clip", "format"].includes(name) }).parse(await readFile(xml, "utf8")).fcpxml;
    const sequence = library.event.project.sequence;
    const clips = sequence.spine["asset-clip"];
    assert.equal(fileURLToPath(resources.asset["media-rep"].src), resource.source);
    assert.equal(clips.length, cuts.length);
    function check(actual: string | { value: string; timescale: string }, frames: number, rate: number) {
      const [n, d = "1"] = typeof actual === "string" ? actual.replace(/s$/, "").split("/") : [actual.value, actual.timescale];
      assert.equal(BigInt(n!) * BigInt(rate), BigInt(frames * scale) * BigInt(d), JSON.stringify(actual));
    }
    const format = (id: string) => resources.format.find((row: { id: string }) => row.id === id);
    check(format(sequence.format).frameDuration, 1, output);
    check(format(resources.asset.format).frameDuration, 1, input);
    assert.ok(review.fcpxml.coverage.exact.includes("source-ranges"));
    check(sequence.duration, expected.length, output);
    check(review.after.timeline.sequence.durationTime, expected.length, output);
    let offset = 0;
    for (const [i, [first, length]] of cuts.entries()) {
      const occurrence = review.after.timeline.sequence.occurrences[i];
      check(occurrence.sourceStartTime, first, input);
      check(occurrence.startTime, offset, output);
      check(occurrence.durationTime, length, output);
      check(review.provenance[i].sourceRange.startTime, first, input);
      assert.equal(clips[i].ref, resources.asset.id);
      assert.equal(occurrence.mediaId, resource.id);
      if (i < 12) {
        assert.equal(review.storyboard.samples[i].sourceSeconds.toFixed(9), (first * scale / input).toFixed(9));
        const pixel = Math.floor(i / 3) * 360 * Math.min(3, cuts.length) * 360 + i % 3 * 360;
        assert.equal(frameId(tiles.stdout[pixel]!), expected[offset], `storyboard shot ${i}`);
      }
      if (input !== output) assert.equal(review.provenance[i].conform.sampling, "hold-at-output-pts");
      check(clips[i].start, first, input);
      check(clips[i].offset, offset, output);
      check(clips[i].duration, length, output);
      if (inferred) {
        assert.deepEqual(review.plan.shots[i].range, shots[i]!.range);
        check(review.provenance[i].sourceRange.durationTime, length, output);
        // Exact difference from the original request in 1/120 s ticks.
        // At 24 fps one cut shrinks and one grows before approval.
        const requestedTicks = (sourceEnds[i]! - first) * 4;
        const approvedTicks = requestedTicks + (output === input ? 0 : [-2, 2, 0][i]!);
        check(clips[i].duration, approvedTicks, 120);
        assert.equal(review.provenance[i].sourceRange.start, first / input);
        assert.equal(review.provenance[i].sourceRange.end, (first * 4 + approvedTicks) / 120);
      }
      offset += length;
    }
    assert.deepEqual(ids, expected);
    assert.equal(review.videoSampling, "hold-at-output-pts");
  });
}

for (const agent of [false, true]) {
  test(`ordinary silent video reaches source review without a provider (agent=${agent})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "ordinary-review-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const sourcePath = join(dir, "nonexistent.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "color=red:size=320x180:rate=30:duration=2", "-an", "-c:v", "libx264", sourcePath]);
    const { client } = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
      HOME: dir, PATH: process.env.PATH!, FRAMEKIT_STATE_DIR: join(dir, "state"),
      FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_AUTO_CONNECT: "0",
      ...(process.env.FFMPEG_BIN ? { FFMPEG_BIN: process.env.FFMPEG_BIN } : {}),
      ...(process.env.FFPROBE_BIN ? { FFPROBE_BIN: process.env.FFPROBE_BIN } : {}),
      ...(agent ? { FRAMEKIT_VISUAL_REVIEW: "agent" } : {}),
    });
    t.after(() => client.close());
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const created = payload(await call("headless.project.create", { timeline: emptyTimeline() }));
    const projectId = created.timeline.project.id;
    const otherPath = join(dir, "other.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "color=blue:size=320x180:rate=30:duration=2", "-an", "-c:v", "libx264", otherPath]);
    const other = payload(await call("headless.media.register", {
      projectId, sourcePath: otherPath, expectedRevision: created.timeline.revision,
    }));
    const { resource, project } = payload(await call("headless.media.register", {
      projectId, sourcePath, expectedRevision: other.project.timeline.revision,
    }));
    const mediaId = resource.id;
    const analysis = payload(await call("media.understand", { projectId, mediaId }));
    const ordinary = payload(await call("rough-cut.plan", { projectId, capabilities: ["visual"] }));
    const actions = ["red", "nonexistent"];
    const review = payload(await call("rough-cut.plan", { projectId, visualReview: { mediaIds: [mediaId], actions, maxShots: 1 } }));
    assert.equal(analysis.analysis.find((item: { capability: string }) => item.capability === "visual").outcome, "unconfigured");
    assert.equal(analysis.visual, undefined);
    assert.deepEqual(ordinary.shots, []);
    assert.equal(review.sources[0].audio, "absent");
    assert.equal(review.sources[0].visual, "unavailable");
    assert.deepEqual(review.missingActions, actions);
    assert.deepEqual(review.plan.shots, []);
    assert.deepEqual(review.candidates, []);
    assert.equal(analysis.signalDiscovery.provider, "ffmpeg");
    assert.equal(analysis.signalDiscovery.sourceDigest, resource.sourceDigest);
    assert.ok(analysis.signalDiscovery.coverage.ranges.length);
    assert.match(ordinary.nextAction, /frameReview/);
    const next = review.localReviews[0].review;
    const base = next.arguments.frameReview;
    assert.deepEqual(base, { expectedRevision: project.timeline.revision, mediaId, actions, scopeMediaIds: [mediaId], policy: { maxShots: 1 } });
    const result = await call(next.tool, next.arguments);
    const page = payload(result);
    assert.equal(page.sourceDigest, resource.sourceDigest);
    const frame = page.frames[0];
    const observation = { pageId: page.pageId, sourceDigest: page.sourceDigest, frameId: frame.id, start: frame.start, end: frame.end };
    const submit = (fields: object) => call("rough-cut.plan", { projectId, frameReview: { ...base, ...fields } });
    if (!agent) {
      assert.equal((result.content as unknown[]).length, 1);
      assert.ok((await stat(join(dir, "state", "visual-reviews", frame.localFile))).size > 0);
      const unknown = payload(await submit({ observation: { ...observation, kind: "unknown", confidence: null } }));
      assert.deepEqual(unknown.shots, []);
      assert.deepEqual(unknown.missingActions, actions);
      assert.equal(unknown.reviewProposal, undefined);
      return;
    }
    const image = (result.content as { type: string; data: string }[])[1]!;
    assert.equal(image.type, "image");
    const png = join(dir, "issued.png");
    await writeFile(png, Buffer.from(image.data, "base64"));
    const { stdout } = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-i", png,
      "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { encoding: "buffer" });
    assert.ok(stdout[0]! > 230 && stdout[1]! < 20 && stdout[2]! < 20);
    const interpreted = { ...observation, kind: "interpretation", label: "red", confidence: 0.95 };
    assert.equal((await submit({ observation: { ...interpreted, end: frame.end + 1 } })).isError, true);
    const submitted = payload(await submit({ observation: interpreted }));
    const plan = payload(await submit({ replan: true }));
    assert.deepEqual(plan.shots, submitted.shots);
    assert.deepEqual(plan.missingActions, ["nonexistent"]);
    assert.equal(plan.shots[0].observation.frameId, frame.id);
    assert.equal(plan.shots[0].observation.label, "red");
    const seconds = (tick: number) => tick * Number(page.timebase.value) / Number(page.timebase.timescale);
    const time = (tick: number) => ({ value: String(tick * Number(page.timebase.value)), timescale: page.timebase.timescale });
    assert.deepEqual(plan.shots[0].range, { start: seconds(frame.start), end: seconds(frame.end),
      startTime: time(frame.start), durationTime: time(frame.end - frame.start) });
    assert.ok(plan.reviewProposal);
    assert.equal(plan.planDigest, undefined);
    assert.equal((await call("headless.rough-cut.execute", { approved: true, planDigest: plan.reviewProposal })).isError, true);
    const preview = payload(await call("headless.rough-cut.preview", { reviewProposal: plan.reviewProposal,
      render: { outputPath: join(dir, "review.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } }));
    assert.deepEqual(preview.plan.shots[0].range, plan.shots[0].range);
    assert.equal(preview.plan.shots[0].sourceIdentity.sourceDigest, resource.sourceDigest);
    assert.equal(payload(await call("headless.rough-cut.execute", { approved: false, planDigest: preview.planDigest })).status, "cancelled");
    assert.deepEqual(payload(await call("headless.project.inspect", { projectId })).timeline.revision, project.timeline.revision);
    const scopedPlan = async (mediaIds: string[]) => {
      const scoped = payload(await call("rough-cut.plan", { projectId, visualReview: { mediaIds, actions } }));
      const request = scoped.localReviews[0].review.arguments.frameReview;
      return payload(await call("rough-cut.plan", { projectId, frameReview: { ...request, replan: true } }));
    };
    assert.equal((await submit({ scopeMediaIds: [other.resource.id], replan: true })).isError, true);
    const unrelated = await scopedPlan([other.resource.id]);
    assert.deepEqual(unrelated.shots, []);
    assert.equal(unrelated.reviewProposal, undefined);
    assert.deepEqual((await scopedPlan([other.resource.id, mediaId])).shots, plan.shots);
    await writeFile(sourcePath, "changed");
    assert.equal((await submit({ replan: true })).isError, true);
  });
}

test("scene resolution scopes approved previews across isolated treatments and preserves output timing", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-scenes-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state") };
  const { client } = await connectProductionClient(here, environment);
  t.after(async () => { await client.close(); await rm(directory, { recursive: true, force: true }); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(toolErrorText(result));
    return payload(result);
  };
  const time = (value: number, timescale = 1) => ({ value: String(value), timescale: String(timescale) });
  const sourcePath = join(directory, "action.mp4");
  await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v","error","-f","lavfi","-i","testsrc2=s=320x180:r=30:d=4",
    "-c:v","libx264","-pix_fmt","yuv420p",sourcePath]);
  for (const [projectId, focus, length] of [["luxury", "B", 30], ["social", "A", 15], ["tutorial", "B", 45]] as const) {
    const timeline = emptyTimeline();
    timeline.project.id = projectId;
    const sequenceId = timeline.sequence.id;
    const created = await call("headless.project.create", { timeline });
    const media = await call("headless.media.register", { projectId, sourcePath, expectedRevision: created.timeline.revision });
    const ids = focus === "B" ? ["A", "end", "B"] : ["B", "end", "A"];
    const edit = await call("headless.edit.execute", { projectId, sequenceId, expectedRevision: media.project.timeline.revision,
      operations: ids.map(id => ({ type: "insert-occurrence", placement: "append", occurrence: {
        ...occurrence(id, media.resource.id), durationTime: id === focus ? time(length,30) : time(1) } })) });
    const target = { projectId, sequenceId, expectedRevision: edit.after.timeline.revision };
    const query = { role: "extraction" };
    assert.equal((await call("headless.scene.query", { ...target, query })).status, "missing");
    async function artifacts(label: string) {
      const outputPath = join(directory, label + ".mp4");
      const render = await call("headless.render", { ...target, parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: time(30) } });
      assert.equal(render.status, "passed");
      const frames = (await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v","error","-i",outputPath,"-map","0:v","-f","framemd5","-"])).stdout;
      assert.equal(frames.split("\n").filter(row => row.startsWith("0,")).length, 60 + length);
      const path = join(directory, label + ".fcpxml");
      await call("headless.fcpxml.export", { ...target, outputPath: path, target: { provider: "final-cut", libraryUid: "library",
        eventUid: "event", projectUid: "project", sequenceUid: "sequence", materialization: "versioned" } });
      const xml = await readFile(path, "utf8");
      const clips = xml.match(/<asset-clip\b[^>]*>/g);
      assert.equal(clips?.length, 3);
      return { frames, clips };
    }
    const baseline = projectId === "luxury" ? await artifacts("before") : undefined;
    const annotations = ids.map(id => ({ sceneId: projectId + id, occurrenceId: id, role: id === "end" ? "ending" : "extraction",
      protected: id === "end", origin: "inferred", rationale: "Show the action", evidence: [{ ref: "fixture", start: time(0), end: time(1,4) }] }));
    async function annotate(rows: typeof annotations) {
      const preview = await call("headless.edit.approved-preview", { ...target, operations: [], annotations: rows });
      const result = await call("headless.edit.approved-execute", { projectId, sequenceId, previewToken: preview.previewToken, approved: true });
      target.expectedRevision = result.after.timeline.revision;
      return result.after;
    }
    const conflict = { ...annotations[2]!, role: "other", sceneId: "conflict" };
    await annotate([...annotations, conflict]);
    const scoped = { ...query, occurrenceId: focus };
    assert.equal((await call("headless.scene.query", { ...target, query: scoped })).status, "clarify");
    const saved = await annotate(annotations);
    assert.deepEqual(await call("headless.project.open", { projectId }), saved);
    if (baseline) assert.deepEqual(await artifacts("after"), baseline);
    await assert.rejects(call("headless.scene.query", { ...target, expectedRevision: edit.after.timeline.revision, query }), /stale/i);
    const hits = await call("headless.scene.query", { ...target, query });
    assert.deepEqual(hits.matches.map((m: any) => m.occurrenceId), [ids[0], focus]);
    assert.equal(hits.status, "clarify");
    const preview = (filter: object, extendBy = time(1, 2)) => call("headless.scene.preview", { ...target, query: filter, extendBy });
    assert.equal((await preview(query)).previewToken, undefined);
    assert.equal((await preview({ role: "missing" })).status, "missing");
    await assert.rejects(preview({ occurrenceId: ids[0] }), /protected/i);
    await assert.rejects(preview(scoped, time(5)), /source range|handles/i);
    const proposal = await preview(scoped);
    assert.deepEqual(proposal.changedOccurrenceIds, [focus]);
    assert.equal(proposal.selection.matches[0].sceneId, projectId + focus);
    assert.deepEqual(await call("headless.project.inspect", { projectId }), saved);
    const execute = (previewToken: string) => call("headless.edit.approved-execute", { projectId, sequenceId, previewToken, approved: true });
    const projectPath = join(environment.FRAMEKIT_STATE_DIR, "projects", projectId + ".json");
    const original = await readFile(projectPath, "utf8");
    const variant = JSON.parse(original);
    variant.scenes.bindings[0].rationale = "Revised outside this session";
    await writeFile(projectPath, JSON.stringify(variant));
    await assert.rejects(execute(proposal.previewToken), /mismatch/i);
    await writeFile(projectPath, original);
    const prior = await preview(scoped);
    await annotate(annotations.map(row => ({ ...row, rationale: "Updated observation" })));
    await assert.rejects(execute(prior.previewToken), /stale|mismatch/i);
    const applied = await execute((await preview(scoped)).previewToken);
    assert.deepEqual(applied.changedOccurrenceIds, [focus]);
    assert.deepEqual(applied.after.timeline.sequence.occurrences.find((o: any) => o.id === "end"),
      saved.timeline.sequence.occurrences.find((o: any) => o.id === "end"));
  }
});

test("scene planning compares treatments on identical local footage and rejects stale bindings", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-narrative-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourcePath = join(directory, "launch.mp4");
  await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "testsrc2=s=160x90:r=24:d=27", "-c:v", "libx264", "-pix_fmt", "yuv420p", sourcePath]);
  const original = await readFile(sourcePath);
  const { client } = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
    ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"),
  });
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(toolErrorText(result));
    return payload(result);
  };
  const timeline = emptyTimeline();
  timeline.sequence.frameDuration = { value: "1", timescale: "24" };
  const created = await call("headless.project.create", { timeline });
  const projectId = created.timeline.project.id;
  const registered = await call("headless.media.register", { projectId, sourcePath, expectedRevision: created.timeline.revision });
  const target = { projectId, sequenceId: timeline.sequence.id, expectedRevision: registered.project.timeline.revision };
  const actions = ["finished product", "input", "operation", "outcome"];
  const scenes = ["reveal", "setup", "demo", "benefit"].map((sceneId, i) => ({
    sceneId, purpose: "Show " + actions[i], requires: [actions[i]], minSeconds: [2, 3, 4, 2][i],
    pacing: ["unhurried", "brisk", "brisk", "unhurried"][i],
  }));
  const none = { kind: "no-preference" };
  const brief = { schemaVersion: 1, id: "launch", version: 1, purpose: { kind: "specified", value: "Launch film" },
    audience: none, speechPolicy: none, musicPolicy: none, captionPolicy: none, reviewPrompts: [], inferences: [],
    aspectRatio: "16:9", theme: "product", visualDirection: "clear", requiredContent: actions, excludedContent: [],
    direction: { schemaVersion: 1, intentId: "promo", scenes }, durationSeconds: { min: 20, max: 20 },
    sourceCoverage: actions.map((requirement, i) => ({ requirement, sourceId: registered.resource.id,
      sourceDigest: registered.resource.sourceDigest, start: [0, 6, 11, 21][i], end: [6, 11, 21, 27][i] })) };
  const create = await call("headless.brief.create", { ...target, brief });
  const plan = (expectedDigest: string, overrides = {}) => call("headless.brief.plan-scenes", { ...target, expectedDigest, ...overrides });
  const accept = (expectedDigest: string) => call("headless.brief.accept", { ...target, expectedDigest, confirmed: true });
  const revise = async (record: any, patch: object) => (await call("headless.brief.revise", {
    ...target, expectedDigest: record.digest, brief: { ...record.brief, ...patch },
  })).record;
  assert.equal((await plan(create.record.digest)).status, "review-required");
  await accept(create.record.digest);
  const promo = await plan(create.record.digest);
  assert.equal(promo.status, "proposed");
  assert.equal(promo.binding.briefDigest, create.record.digest);
  assert.deepEqual(promo.binding.revision, target.expectedRevision);
  assert.deepEqual(promo.frameDuration, timeline.sequence.frameDuration);
  assert.deepEqual(promo.scenes.map((s: any) => s.budgetFrames), [129, 99, 123, 129]);
  assert.equal(promo.scenes[0].events[0].evidence.sourceDigest, registered.resource.sourceDigest);
  assert.equal(promo.previewToken, undefined);
  assert.equal(promo.scenes[0].occurrenceId, undefined);
  const tutorial = await revise(create.record, { direction: { ...brief.direction, intentId: "tutorial",
    scenes: [1, 2, 0, 3].map((index, i) => ({ ...scenes[index], pacing: ["measured", "deliberate", "brisk", "brisk"][i] })) } });
  await assert.rejects(plan(create.record.digest), /STALE_BRIEF/);
  await assert.rejects(accept(create.record.digest), /STALE_BRIEF/);
  await accept(tutorial.digest);
  const next = await plan(tutorial.digest);
  assert.equal(next.binding.intentId, "tutorial");
  assert.deepEqual(next.scenes.map((s: any) => s.budgetFrames), [120, 208, 76, 76]);
  assert.deepEqual(next.scenes.map((s: any) => s.sceneId), ["setup", "demo", "reveal", "benefit"]);
  await assert.rejects(plan(tutorial.digest, { expectedRevision: created.timeline.revision }), /STALE_CONTEXT/);
  const short = await revise(tutorial, { durationSeconds: { min: 10, max: 10 } });
  const insufficient = await plan(short.digest);
  assert.equal(insufficient.status, "infeasible");
  assert.equal(insufficient.conflicts[0].shortfallFrames, 24);
  assert.equal(insufficient.totalFrames, undefined);
  const long = await revise(short, { durationSeconds: { min: 28, max: 28 } });
  assert.equal((await plan(long.digest)).conflicts[0].shortfallFrames, 24);
  const absent = await revise(long, { durationSeconds: brief.durationSeconds, sourceCoverage: brief.sourceCoverage.filter(c => c.requirement !== "operation") });
  assert.deepEqual((await plan(absent.digest)).missingEvents, ["operation"]);
  const clash = await revise(absent, { sourceCoverage: brief.sourceCoverage, direction: { ...brief.direction,
    scenes: scenes.map((s, i) => i < 2 ? { ...s, position: "first" } : s) } });
  assert.equal((await plan(clash.digest)).conflicts[0].kind, "order");
  await assert.rejects(accept(clash.digest), /order/);
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline, registered.project.timeline);
  assert.deepEqual(await readFile(sourcePath), original);
  await writeFile(sourcePath, "changed");
  await assert.rejects(plan(clash.digest), /source|media|digest/i);
});

test("editorial memory resumes across processes with project-local analysis and scoped decisions", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-memory-"));
  const state = join(directory, "state");
  const counter = join(directory, "calls");
  const analyzer = join(directory, "provider.mjs");
  const decoder = join(directory, "decode");
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const env = { ...Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: state, FRAMEKIT_VISUAL_ANALYZER: analyzer, FRAMEKIT_VISUAL_ANALYZER_VERSION: "v1",
    FRAMEKIT_VISUAL_ANALYZER_MODEL_ID: "fixture", FRAMEKIT_AUDIO_ANALYZER: "", FRAMEKIT_SPEECH_ANALYZER: "",
    FFMPEG_BIN: decoder };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  t.after(async () => { await connection?.client.close(); await rm(directory, { recursive: true, force: true }); });
  await writeFile(decoder, `#!/bin/sh
set -eu
"${ffmpeg}" "$@"
printf 'decode %s\\n' "$*" >>"${counter}"
`, { mode: 0o755 });
  await writeFile(analyzer, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
let body = "";
for await (const chunk of process.stdin) body += chunk;
const {media} = JSON.parse(body);
appendFileSync(${JSON.stringify(counter)}, "provider " + media.source + "\\n");
const frame = execFileSync(${JSON.stringify(decoder)}, ["-v","error","-i",media.source,"-frames:v","1","-f","rawvideo","-pix_fmt","gray","-"]);
if (frame.length !== 160*90) throw new Error("expected one decoded frame");
console.log(JSON.stringify({ observedRange:{start:0,end:2}, scenes:[{id:"take",label:"pour",start:0,end:2}], subjects:[], keyframes:[] }));
`, { mode: 0o755 });
  const generate = (id: string, color: string) => execFileAsync(ffmpeg, ["-v","error","-y","-f","lavfi","-i",
    "color=c=" + color + ":s=160x90:r=30:d=2","-an",join(directory, id + ".mp4")]);
  await generate("A","red"); await generate("B","blue");
  const restart = async (overrides = {}) => {
    const pid = connection?.transport.pid;
    await connection?.client.close();
    if (pid) assert.throws(() => process.kill(pid, 0), /ESRCH/);
    connection = await connectProductionClient(dirname(fileURLToPath(import.meta.url)), { ...env, ...overrides });
    assert.ok(connection.transport.pid && pid !== connection.transport.pid);
    await writeFile(counter, "");
  };
  let requests = 0;
  async function call(name: string, args: Record<string, unknown>) {
    requests++;
    const result = await connection!.client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(toolErrorText(result));
    return payload(result);
  }
  async function counts(expected: string[]) {
    const rows = (await readFile(counter, "utf8")).split("\n").filter(Boolean);
    for (const kind of ["provider", "decode"]) {
      assert.deepEqual(rows.filter(row => row.startsWith(kind)).map(row => row.match(/([AB])\.mp4/)?.[1]).sort(), expected);
    }
    await writeFile(counter, "");
  }
  async function setup(projectId: string) {
    const timeline = emptyTimeline(); timeline.project.id = projectId;
    const { sequence } = timeline;
    let revision = (await call("headless.project.create", { timeline })).timeline.revision;
    const ids: string[] = [];
    for (const source of ["A","B"]) {
      const registered = await call("headless.media.register", { projectId, sourcePath: join(directory, source + ".mp4"), expectedRevision: revision });
      ids.push(registered.resource.id);
      revision = registered.project.timeline.revision;
    }
    const target = { projectId, sequenceId: sequence.id, expectedRevision: revision };
    const operations = ["A1","A2","B"].map((id, i) => ({ type: "insert-occurrence", placement: "append",
      occurrence: occurrence(id, ids[i === 2 ? 1 : 0]!) }));
    const preview = await call("headless.edit.approved-preview", { ...target, operations });
    const edit = await call("headless.edit.approved-execute", { projectId, sequenceId: sequence.id, approved: true, previewToken: preview.previewToken });
    target.expectedRevision = edit.after.timeline.revision;
    return { target, preview, ids };
  }
  await restart();
  const { target, preview, ids } = await setup("P");
  const brief = { schemaVersion: 1, id: "brief", version: 1, purpose: { kind: "specified", value: "coffee" }, audience: { kind: "no-preference" },
    durationSeconds: { min: 1, max: 5 }, aspectRatio: "16:9", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [],
    sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" },
    captionPolicy: { kind: "specified", value: "none" }, inferences: [], reviewPrompts: [] };
  const draft = await call("headless.brief.create", { ...target, brief });
  await call("headless.brief.accept", { ...target, expectedDigest: draft.record.digest, confirmed: true });
  const projectPath = join(state, "projects", "P.json");
  const approved = await readFile(projectPath, "utf8");
  const scope = { ...target, treatmentId: "T1" };
  const plan = (args = scope) => call("headless.memory.plan", args);
  const inspect = () => call("headless.memory.inspect", target);
  const cold = await plan();
  assert.equal(cold.history.length, 0);
  assert.equal(cold.evidence.length, 2);
  assert.ok(cold.evidence.every((item: any) => item.evidenceId && item.reason === "cold"));
  await counts(["A","B"]);
  const record = async (choice: object, supersedes?: string) => call("headless.memory.record", {
    ...scope, expectedDigest: (await inspect()).digest, decision: { origin: "explicit", author: "editor", rationale: "pacing", ...choice }, supersedes });
  await record({ kind: "direction", value: "luxury" });
  const preference = await record({ kind: "preference", key: "pace", value: "slow", origin: "inferred" });
  await record({ kind: "preference", key: "light", value: "soft" });
  const shot = { kind: "shot", occurrenceId: "A2", value: "reject", evidenceId: cold.evidence.find((e: any) => e.mediaId === ids[0]).evidenceId };
  const rejection = await record(shot);
  await record({ ...shot, occurrenceId: "B", evidenceId: cold.evidence.find((e: any) => e.mediaId === ids[1]).evidenceId });
  await counts([]);
  await restart();
  const resumed = await inspect();
  assert.equal(resumed.selectedTreatmentId, "T1");
  assert.equal(resumed.history.length, 5);
  const warm = await plan();
  assert.equal(warm.direction.value, "luxury");
  assert.equal(warm.explicitPreferences[0].value, "soft");
  assert.equal(warm.inferredPreferences[0].value, "slow");
  assert.equal(warm.rejected.find((r: any) => r.occurrenceId === "A2").rationale, "pacing");
  assert.equal(warm.history[0].author, "editor");
  assert.equal(warm.history[0].brief.version, 1);
  assert.deepEqual(warm.shots.map((s: any) => s.occurrenceId), ["A1"]);
  assert.deepEqual(warm.evidence.map((e: any) => e.evidenceId), cold.evidence.map((e: any) => e.evidenceId));
  assert.ok(warm.evidence.every((e: any) => e.reason === "verified-reuse"));
  assert.equal(warm.previewToken, undefined);
  await assert.rejects(call("headless.edit.approved-execute", { projectId: "P", sequenceId: target.sequenceId,
    previewToken: preview.previewToken, approved: true }), /PREVIEW_INVALID/);
  const alternative = await plan({ ...scope, treatmentId: "T2" });
  assert.equal(alternative.history.length, 0);
  assert.equal(alternative.shots.length, 3);
  await counts([]);
  const baseline = join(directory, "baseline");
  await connection!.client.close();
  connection = undefined;
  await cp(state, baseline, { recursive: true });
  const reset = async (overrides = {}) => {
    await connection?.client.close();
    connection = undefined;
    await rm(state, { recursive: true, force: true });
    await cp(baseline, state, { recursive: true });
    await restart(overrides);
  };
  const indexPath = join(state, "editorial-memory", createHash("sha256").update("P").digest("hex"), "visual.json");
  for (const field of ["samplingPolicy","schemaVersion","configurationDigest","digest","id","sequence","timestamp"]) {
    await reset();
    const index = JSON.parse(await readFile(indexPath,"utf8"));
    for (const entry of index.entries) {
      const provenance = entry.analysis.find((a: any) => a.capability === "visual").provenance;
      if (field === "digest") {
        if (entry.mediaId === ids[0]) provenance.visualDigest = "0".repeat(64);
      } else if (["id","sequence","timestamp"].includes(field)) {
        entry.analysisRevision[field] = field === "sequence" ? 900 : "different";
      } else provenance.analyzer[field] = field === "schemaVersion" ? 2 : "different";
    }
    await writeFile(indexPath, JSON.stringify(index));
    const refreshed = await plan();
    assert.ok(refreshed.evidence.some((e: any) => e.reason.includes(field)), field);
    await counts(field === "digest" ? ["A"] : ["A","B"]);
  }
  await reset({ FRAMEKIT_VISUAL_ANALYZER_VERSION: "v2" });
  const upgraded = await plan();
  assert.ok(upgraded.evidence.every((e: any) => e.reason.includes("version")));
  assert.equal(upgraded.rejected.length, 0);
  await counts(["A","B"]);
  await reset({ FRAMEKIT_VISUAL_ANALYZER: "" });
  assert.equal((await plan()).shots.length, 0);
  await counts([]);
  await reset();
  const originalB = await readFile(join(directory, "B.mp4"));
  await generate("B", "green");
  const replaced = await plan();
  assert.equal(replaced.rejected.length, 1);
  assert.equal(replaced.rejected[0].occurrenceId, "A2");
  assert.ok(replaced.reconsider.some((item: any) => item.reason === "source-changed"));
  assert.ok(!replaced.shots.some((s: any) => s.occurrenceId === "B"));
  await counts(["B"]);
  await writeFile(join(directory,"B.mp4"), originalB);
  await reset();
  const competing = await record({ kind: "direction", value: "tutorial" });
  assert.equal((await inspect()).selectedTreatmentId, undefined, "conflicting directions require clarification");
  const undecided = await plan();
  assert.equal(undecided.direction, undefined);
  assert.ok(undecided.conflicts.some((item: any) => item.subject === "direction"));
  await call("headless.memory.forget", { ...scope, expectedDigest: undecided.digest, decisionId: competing.record.id });
  await assert.rejects(call("headless.memory.forget", { ...scope, treatmentId: "T2", expectedDigest: (await inspect()).digest,
    decisionId: preference.record.id }), /MEMORY_INVALID/);
  await assert.rejects(record({ ...shot, occurrenceId: "B" }), /MEMORY_STALE/);
  const replacement = await record({ kind: "preference", key: "pace", value: "slower", origin: "inferred" }, preference.record.id);
  const correction = await record({ ...shot, value: "select" }, rejection.record.id);
  assert.equal((await plan()).shots[0].occurrenceId, "A2");
  await record(shot);
  const conflict = await plan();
  assert.ok(conflict.conflicts.some((c: any) => c.ids.includes(correction.record.id)));
  assert.ok(!conflict.shots.some((s: any) => s.occurrenceId === "A2"));
  await assert.rejects(call("headless.memory.forget", { ...scope, expectedDigest: resumed.digest, decisionId: preference.record.id }), /STALE/);
  await call("headless.memory.forget", { ...scope, expectedDigest: conflict.digest, decisionId: replacement.record.id });
  for (let i = 0; i < 2; i++) {
    await restart();
    const current = await plan();
    assert.equal(current.inferredPreferences.length, 0);
    assert.equal(current.explicitPreferences.length, 1);
    assert.ok(!JSON.stringify(current).includes(preference.record.id));
    await counts([]);
  }
  assert.equal(await readFile(projectPath, "utf8"), approved);
  const q = await setup("Q");
  const blind = await plan({ ...scope, ...q.target });
  assert.equal(blind.history.length, 0);
  assert.equal(blind.shots.length, 3);
  await counts(["A","B"]);
  await call("headless.brief.revise", { ...target, expectedDigest: draft.record.digest, brief: { ...brief, theme: "bold" } });
  const changed = await plan();
  assert.ok(changed.reconsider.length > 0);
  assert.ok(changed.reconsider.every((item: any) => item.reason === "brief-changed"));
  assert.equal(changed.explicitPreferences.length, 0);
  assert.equal(changed.shots.length, 3);
  await counts([]);
  await reset();
  const changedProject = JSON.parse(approved);
  changedProject.timeline.revision.sequence++;
  await writeFile(projectPath, JSON.stringify(changedProject));
  await assert.rejects(inspect(), /MEMORY_STALE/);
  const newRevision = await plan({ ...scope, expectedRevision: changedProject.timeline.revision });
  assert.equal(newRevision.reconsider.length, 5);
  assert.ok(newRevision.reconsider.every((item: any) => item.reason === "revision-changed"));
  await counts(["A","B"]);
  const empty = join(directory, "empty.sh");
  await writeFile(empty, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '{"observedRange":{"start":0,"end":2},"scenes":[],"subjects":[],"keyframes":[]}'\n`, { mode: 0o755 });
  await reset({ FRAMEKIT_VISUAL_ANALYZER: empty });
  for (let i = 0; i < 2; i++) {
    const noEvidence = await plan();
    assert.equal(noEvidence.shots.length, 0);
    assert.ok(noEvidence.evidence.every((item: any) => item.unavailable === "successful_empty" && item.reason !== "verified-reuse"));
  }
  await reset();
  assert.equal((await stat(dirname(indexPath))).mode & 0o077, 0);
  if (process.platform !== "win32") {
    const alias = join(directory, "alias.json");
    await rename(indexPath, alias);
    await symlink(alias, indexPath);
    await assert.rejects(plan(), /MEMORY_INVALID/);
  }
  await reset();
  await writeFile(join(dirname(indexPath),"history.json"), "{}");
  await assert.rejects(inspect(), /MEMORY_CORRUPT/);
  t.diagnostic("MCP requests " + requests);
});

test("storyboard maps every panel independently and leaves a missing final action blank", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-storyboard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const connect = (sharing: string) => connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
    ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: state, FRAMEKIT_VISUAL_REVIEW: sharing, FRAMEKIT_VISUAL_ANALYZER: "",
  });
  const { client } = await connect("agent");
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    if (response.isError) throw new Error(toolErrorText(response));
    return payload(response);
  };
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const source = join(directory, "actions.mp4");
  const cut = join(directory, "without-finish.mp4");
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=4",
    "-c:v", "libx264", "-g", "10", "-bf", "0", "-pix_fmt", "yuv420p", source]);
  await execFileAsync(ffmpeg, ["-v", "error", "-i", source, "-frames:v", "30", "-c", "copy", cut]);
  const timeline = emptyTimeline();
  const projectId = timeline.project.id;
  const created = await call("headless.project.create", { timeline });
  const full = await call("headless.media.register", { projectId, sourcePath: source, expectedRevision: created.timeline.revision });
  const trimmed = await call("headless.media.register", { projectId, sourcePath: cut, expectedRevision: full.project.timeline.revision });
  const target = { projectId, sequenceId: timeline.sequence.id, expectedRevision: trimmed.project.timeline.revision };
  const actions = ["prepare", "mix", "pour", "finish"];
  const coverage = (resource: any, count: number) => actions.slice(0, count).map((requirement, i) => ({
    requirement, sourceId: resource.id, sourceDigest: resource.sourceDigest, start: i, end: i + 1,
  }));
  const none = { kind: "no-preference" };
  const brief = { schemaVersion: 1, id: "recipe", version: 1, purpose: { kind: "specified", value: "instruction" },
    audience: none, speechPolicy: none, musicPolicy: none, captionPolicy: none, reviewPrompts: [], inferences: [],
    aspectRatio: "16:9", theme: "recipe", visualDirection: "clear", requiredContent: actions, excludedContent: [],
    direction: { schemaVersion: 1, intentId: "tutorial", scenes: actions.map(sceneId => ({
      sceneId, purpose: "Show " + sceneId, requires: [sceneId],
    })) }, durationSeconds: { min: 4, max: 4 }, sourceCoverage: coverage(full.resource, 4) };
  const draft = await call("headless.brief.create", { ...target, brief });
  await call("headless.brief.accept", { ...target, expectedDigest: draft.record.digest, confirmed: true });
  const name = "headless.brief.storyboard";
  const board = async (expectedDigest: string, overrides = {}, session = client) => {
    const response = await session.callTool({ name, arguments: { ...target, expectedDigest, ...overrides } });
    if (response.isError) throw new Error(toolErrorText(response));
    return { ...payload(response), images: (response.content as any[]).filter(item => item.type === "image") };
  };
  const complete = await board(draft.record.digest);
  assert.equal(complete.images.length, 4);
  assert.equal(complete.panels[3].requirement, "finish");
  assert.equal(complete.previewToken, undefined);
  assert.deepEqual(complete.binding.revision, target.expectedRevision);
  const shortened = { ...brief, sourceCoverage: coverage(trimmed.resource, 3) };
  const { record } = await call("headless.brief.revise", { ...target, brief: shortened, expectedDigest: draft.record.digest });
  await assert.rejects(board(draft.record.digest), /STALE_BRIEF/);
  await assert.rejects(board(record.digest, { expectedRevision: full.project.timeline.revision }), /STALE_CONTEXT/);
  const result = await board(record.digest);
  assert.equal(result.binding.briefDigest, record.digest);
  assert.equal(result.panels.length, 4);
  assert.equal(result.images.length, 3);
  assert.deepEqual(result.missingEvents, ["finish"]);
  const gap = result.panels[3];
  assert.equal(gap.status, "missing");
  assert.match(gap.suggestion, /film.*finish/i);
  assert.equal(gap.frame, undefined);
  assert.equal(gap.evidence, undefined);
  const digest = createHash("sha256").update(await readFile(cut)).digest("hex");
  for (const [index, panel] of result.panels.slice(0, 3).entries()) {
    assert.equal(panel.sceneId, actions[index]);
    assert.equal(panel.purpose, "Show " + actions[index]);
    assert.equal(panel.status, "uncertain");
    assert.equal(panel.evidence.sourceId, trimmed.resource.id);
    assert.equal(panel.evidence.sourceDigest.replace(/^sha256:/, ""), digest);
    assert.deepEqual([panel.evidence.start, panel.evidence.end], [index, index + 1]);
    const { start, end, timebase, imageIndex } = panel.frame;
    const scale = Number(timebase.value) / Number(timebase.timescale);
    assert.ok(start * scale >= index && end * scale <= index + 1);
    assert.equal(imageIndex, index);
    // Independent sequential decode by ordinal, without the discovery seek or filter chain.
    const ordinal = Math.round(start * scale * 10);
    const decoded = await execFileAsync(ffmpeg, ["-v", "error", "-i", cut, "-vf",
      "select=eq(n\\," + ordinal + "),scale=240:160:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p",
      "-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"], { encoding: "buffer" });
    assert.equal(result.images[imageIndex].data, decoded.stdout.toString("base64"));
  }
  const local = await connect("local-review");
  t.after(() => local.client.close());
  const page = await board(record.digest, { offset: 1, limit: 1 }, local.client);
  assert.equal(page.nextOffset, 2);
  assert.equal(page.images.length, 0);
  assert.equal(page.panels[0].frame.imageIndex, undefined);
  const file = join(state, "visual-reviews", page.panels[0].frame.localFile);
  assert.equal((await readFile(file)).toString("base64"), result.images[1].data);
  assert.equal((await stat(file)).mode & 0o077, 0);
  const ambiguous = await call("headless.brief.revise", { ...target, expectedDigest: record.digest,
    brief: { ...record.brief, sourceCoverage: [...shortened.sourceCoverage, shortened.sourceCoverage[0]] } });
  const uncertain = await board(ambiguous.record.digest, { limit: 1 });
  assert.equal(uncertain.images.length, 0);
  assert.equal(uncertain.panels[0].status, "uncertain");
  assert.match(uncertain.panels[0].suggestion, /range/i);
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline, trimmed.project.timeline);
  assert.equal(createHash("sha256").update(await readFile(cut)).digest("hex"), digest);
  await writeFile(cut, "changed");
  await assert.rejects(board(ambiguous.record.digest), /media|digest|source/i);
});

test("narration B-roll previews delayed action and preserves decoded dialogue through approval", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-broll-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const connect = (sharing: string) => connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
    ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: state, FRAMEKIT_VISUAL_REVIEW: sharing, FRAMEKIT_VISUAL_ANALYZER: "",
  });
  const { client } = await connect("agent");
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    if (response.isError) throw new Error(toolErrorText(response));
    return payload(response);
  };
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const speaker = join(directory, "speaker.mp4");
  const insert = join(directory, "grinder.mp4");
  // A timed tone stands in for dialogue. The red distractor precedes the blue action.
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=green:s=320x180:r=30:d=5",
    "-f", "lavfi", "-i", "sine=frequency=770:sample_rate=48000:duration=5",
    "-af", "volume='if(between(t,1,2),1,0.2)':eval=frame", "-c:v", "libx264", "-c:a", "aac", speaker]);
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=160x90:r=30:d=3",
    "-vf", "drawbox=color=blue:t=fill:enable='gte(t,2)'", "-c:v", "libx264", insert]);
  const timeline = emptyTimeline();
  const projectId = timeline.project.id;
  const sequenceId = timeline.sequence.id;
  const created = await call("headless.project.create", { timeline });
  const main = await call("headless.media.register", { projectId, sourcePath: speaker, expectedRevision: created.timeline.revision });
  const visual = await call("headless.media.register", { projectId, sourcePath: insert, expectedRevision: main.project.timeline.revision });
  const seconds = (n: number) => ({ value: String(n), timescale: "1" });
  const primary = await call("headless.edit.execute", { projectId, sequenceId, expectedRevision: visual.project.timeline.revision,
    operations: [{ type: "insert-occurrence", occurrence: { ...occurrence("speaker", main.resource.id), durationTime: seconds(4) } },
      { type: "insert-occurrence", occurrence: { ...occurrence("closing", main.resource.id), startTime: seconds(4), sourceStartTime: seconds(4) } }] });
  const saved = await call("headless.edit.approved-preview", { projectId, sequenceId, expectedRevision: primary.after.timeline.revision,
    operations: [], annotations: [{ sceneId: "closing", occurrenceId: "closing", protected: true, role: "face",
      origin: "explicit", rationale: "Keep speaker visible", evidence: [{ ref: "fixture", start: seconds(4), end: seconds(5) }] }] });
  const annotated = await call("headless.edit.approved-execute", { projectId, sequenceId, previewToken: saved.previewToken, approved: true });
  const target = { projectId, sequenceId, expectedRevision: annotated.after.timeline.revision };
  const none = { kind: "no-preference" };
  const brief = { schemaVersion: 1, id: "coffee", version: 1, purpose: { kind: "specified", value: "instruction" },
    audience: none, speechPolicy: none, musicPolicy: none, captionPolicy: none, reviewPrompts: [], inferences: [],
    aspectRatio: "16:9", theme: "recipe", visualDirection: "clear", requiredContent: ["cup", "grind"], excludedContent: [],
    durationSeconds: { min: 2, max: 2 }, sourceCoverage: ["cup", "grind"].map((requirement, i) => ({
      requirement, sourceId: visual.resource.id, sourceDigest: visual.resource.sourceDigest, start: i * 2, end: i * 2 + 1,
    })) };
  const { record } = await call("headless.brief.create", { ...target, brief });
  await call("headless.brief.accept", { ...target, expectedDigest: record.digest, confirmed: true });
  const narration = ["Adjust the grind", "Remember this setting", "Now pour", "Check the setting"].map((text, i) => ({
    text, occurrenceId: i === 3 ? "closing" : "speaker", requirement: i === 2 ? "pour" : "grind",
    startFrame: (i + 1) * 30, endFrame: (i + 2) * 30,
  }));
  const preview = (override = {}) => call("headless.brief.preview-b-roll", { ...target, expectedDigest: record.digest,
    narration, protectedIntervals: [{ startFrame: 60, endFrame: 90, reason: "protected text" }], ...override });
  const plan = await preview();
  assert.deepEqual(plan.binding.revision, target.expectedRevision);
  assert.deepEqual(plan.gaps.map((gap: any) => gap.reason), ["protected", "missing", "protected"]);
  assert.equal(plan.operations.length, 1);
  assert.deepEqual(plan.placements[0].speech, narration[0]);
  assert.deepEqual(plan.placements[0].evidence, brief.sourceCoverage[1]);
  assert.equal(plan.placements[0].overlayId, plan.operations[0].occurrence.id);
  assert.equal(plan.previewToken, undefined);
  await assert.rejects(preview({ expectedRevision: primary.after.timeline.revision }), /STALE_CONTEXT/);
  await assert.rejects(preview({ expectedDigest: "stale" }), /STALE_BRIEF/);
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline, annotated.after.timeline);
  const render = async (label: string, expectedRevision: unknown) => {
    const outputPath = join(directory, label + ".mp4");
    await call("headless.render", { projectId, sequenceId, expectedRevision, parameters: {
      outputPath, format: "mp4", width: 320, height: 180, frameRate: seconds(30) } });
    return outputPath;
  };
  const before = await render("before", target.expectedRevision);
  const reviewed = await call("headless.edit.approved-preview", { ...target, operations: plan.operations });
  const execute = { projectId, sequenceId, previewToken: reviewed.previewToken };
  await assert.rejects(call("headless.edit.approved-execute", { ...execute, approved: false }));
  const applied = await call("headless.edit.approved-execute", { ...execute, approved: true });
  const after = await render("after", applied.after.timeline.revision);
  const audio = async (path: string) => (await execFileAsync(ffmpeg, ["-v", "error", "-i", path, "-vn", "-ac", "1",
    "-ar", "48000", "-f", "s16le", "pipe:1"], { encoding: "buffer" })).stdout;
  const baseline = await audio(before);
  assert.ok(baseline.length >= 48000 * 5 * 2 && baseline.some(byte => byte !== 0));
  assert.deepEqual(await audio(after), baseline);
  for (const frame of [29, 30, 59, 60, 90, 120]) {
    const pixels = await readVideoFrame(after, frame / 30);
    const center = (90 * 320 + 160) * 3;
    const blue = pixels[center + 2]!;
    const green = pixels[center + 1]!;
    assert.ok(frame >= 30 && frame < 60 ? blue > 200 && green < 30 : green > 90 && blue < 30, "frame " + frame);
  }
  const undone = await call("headless.edit.undo", { projectId, sequenceId, expectedRevision: applied.after.timeline.revision, undoId: applied.undoId });
  assert.deepEqual(undone.project.timeline.sequence, annotated.after.timeline.sequence);
});

test("reference treatments render only approved project frames and audio for slow and fast references", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-reference-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const connect = (sharing: string) => connectProductionClient(dirname(fileURLToPath(import.meta.url)), {
    ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: state, FRAMEKIT_VISUAL_REVIEW: sharing, FRAMEKIT_VISUAL_ANALYZER: "",
  });
  const { client } = await connect("agent");
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    if (response.isError) throw new Error(toolErrorText(response));
    return payload(response);
  };
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const make = async (file: string, color: string, filter: string, frequency: number) => {
    const path = join(directory, file + ".mp4");
    await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=" + color + ":s=160x90:r=30:d=8",
      "-f", "lavfi", "-i", "sine=frequency=" + frequency + ":sample_rate=48000:duration=8",
      "-vf", filter, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path]);
    return { path, sha256: createHash("sha256").update(await readFile(path)).digest("hex"), authorized: true };
  };
  const source = await make("project", "red", "drawbox=color=blue:t=fill:enable='gte(t,4)'", 440);
  const ref = (seconds: number) => make("ref-" + seconds, "black",
    `drawbox=color=white:t=fill:enable='lt(mod(t,${seconds * 2}),${seconds})'`, 1760);
  const slow = await ref(2);
  const fast = await ref(0.5);
  for (const [index, reference] of [slow, slow, fast, fast].entries()) {
    const timeline = emptyTimeline();
    const projectId = timeline.project.id = "reference-" + index;
    const sequenceId = timeline.sequence.id;
    const created = await call("headless.project.create", { timeline });
    const { project, resource } = await call("headless.media.register", { projectId, sourcePath: source.path, expectedRevision: created.timeline.revision });
    const target = { projectId, sequenceId, expectedRevision: project.timeline.revision };
    const none = { kind: "no-preference" };
    const brief = { schemaVersion: 1, id: "coffee", version: 1, purpose: { kind: "specified", value: "instruction" },
      audience: none, speechPolicy: none, musicPolicy: none, captionPolicy: none, reviewPrompts: [], inferences: [],
      aspectRatio: "16:9", theme: "recipe", visualDirection: "clear", requiredContent: ["grind", "pour"], excludedContent: [],
      durationSeconds: { min: 1, max: 8 }, sourceCoverage: ["grind", "pour"].map((requirement, i) => ({
        requirement, sourceId: resource.id, sourceDigest: resource.sourceDigest, start: i * 4, end: i * 4 + 4,
      })) };
    const draft = await call("headless.brief.create", { ...target, brief: { ...brief, sourceCoverage: brief.sourceCoverage.slice(0, 1) } });
    const compare = (expectedDigest: string, overrides = {}) => call("headless.brief.compare-treatments", {
      ...target, reference, expectedDigest, ...overrides });
    await assert.rejects(compare(draft.record.digest), /TREATMENT_UNAVAILABLE/);
    const { record } = await call("headless.brief.revise", { ...target, expectedDigest: draft.record.digest, brief });
    await call("headless.brief.accept", { ...target, expectedDigest: record.digest, confirmed: true });
    if (!index) {
      await assert.rejects(compare(record.digest, { expectedRevision: created.timeline.revision }), /STALE_CONTEXT/);
      await assert.rejects(compare(draft.record.digest), /STALE_BRIEF/);
      await assert.rejects(compare(record.digest, { reference: source }), /REFERENCE_OVERLAP/);
      await assert.rejects(compare(record.digest, { reference: { ...reference, authorized: false } }));
      await assert.rejects(compare(record.digest, { reference: { ...reference, sha256: "0".repeat(64) } }), /MEDIA_CHANGED|digest/);
    }
    const result = await compare(record.digest);
    assert.deepEqual(result.binding.revision, target.expectedRevision);
    assert.equal(result.style.medianSeconds, index < 2 ? 2 : 0.5);
    assert.equal(result.previewToken, undefined);
    assert.equal(JSON.stringify(result).includes(reference.path), false);
    assert.deepEqual(result.candidates.map((c: any) => c.totalFrames), index < 2 ? [150, 90] : [38, 30]);
    assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline, project.timeline);
    const candidate = result.candidates[index % 2];
    assert.deepEqual(candidate.shots.map((s: any) => s.evidence), brief.sourceCoverage);
    assert.equal(candidate.edit.clips.length, 2);
    for (const [i, clip] of candidate.edit.clips.entries()) {
      assert.equal(clip.mediaId, resource.id);
      assert.equal(rationalSeconds(clip.sourceStartTime), i * 4);
      assert.ok(rationalSeconds(clip.durationTime) <= 4);
    }
    const args = { ...target, edit: candidate.edit };
    const reviewed = await call("headless.edit-json.preview", args);
    const applied = await call("headless.edit-json.execute", { ...args, approved: true, planDigest: reviewed.planDigest });
    const outputPath = join(directory, "result-" + index + ".mp4");
    const expectedRevision = applied.after.timeline.revision;
    await call("headless.render", { projectId, sequenceId, expectedRevision, parameters: { outputPath, format: "mp4",
      width: 160, height: 90, frameRate: { value: "30", timescale: "1" } } });
    const decode = async (...args: string[]) => (await execFileAsync(ffmpeg, ["-v", "error", "-i", outputPath, ...args, "pipe:1"],
      { encoding: "buffer", maxBuffer: 3_000_000 })).stdout;
    const rgb = await decode("-an", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo");
    assert.equal(rgb.length, candidate.totalFrames * 3);
    for (let i = 0; i < candidate.totalFrames; i++) {
      const red = i < candidate.shots[0].frames;
      assert.ok(rgb[i * 3 + (red ? 0 : 2)]! > 200 && rgb[i * 3 + (red ? 2 : 0)]! < 40, "frame " + i);
    }
    const pcm = await decode("-vn", "-ac", "1", "-ar", "48000", "-f", "f32le");
    const audio = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
    assert.ok(audio.length >= candidate.totalFrames * 1600 - 1024);
    for (let start = 0; start + 4800 <= audio.length; start += 4800) {
      const window = audio.subarray(start, start + 4800);
      assert.ok(toneAmplitude(window, 440) > 0.04);
      assert.ok(toneAmplitude(window, 1760) < 0.005);
    }
    const undone = await call("headless.edit.undo", { projectId, sequenceId, expectedRevision, undoId: applied.undoId });
    assert.deepEqual(undone.project.timeline.sequence, timeline.sequence);
  }
});

test("headless insertion binds registered media before approval, direct writes and replay", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-media-binding-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const service = new HeadlessProjectService({ directory: join(directory, "projects"), mediaProbe: new FfmpegMediaMetadataProbe(),
    renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier() });
  const { timeline } = await service.create(emptyTimeline());
  const projectId = timeline.project.id, sequenceId = timeline.sequence.id;
  const sourcePath = join(directory, "source.mp4");
  await generateSegmentedSource(sourcePath, [{ color: "red", duration: 2 }], 440);
  const registered = await service.registerMedia(projectId, sourcePath, timeline.revision);
  const expectedRevision = registered.project.timeline.revision;
  const target = { projectId, sequenceId, expectedRevision };
  const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId, projectName: "Fixture", timelineId: sequenceId, timelineName: "Master", clips: [] }));
  const server = createMcpServer(runtime, { headlessProjects: service });
  const client = new Client({ name: "media-binding", version: "1.0.0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => { await client.close(); await server.close(); });
  const call = (name: string, args: object) => client.callTool({ name, arguments: { ...target, ...args } });
  const { mediaId, ...unbound } = occurrence("clip", registered.resource.id);
  const insert = (fields: object) => ({ type: "insert-occurrence" as const, occurrence: { ...unbound, ...fields } });
  const legacy = await call("headless.edit.approved-preview", { operations: [insert({ resourceId: mediaId })] });
  assert.equal(legacy.isError, true, "resourceId alone must never issue a preview token");
  const tools = (await client.listTools()).tools;
  const schema = tools.find(tool => tool.name === "headless.edit.approved-preview")!.inputSchema as any;
  const branches = schema.properties.operations.items.oneOf;
  assert.deepEqual(branches.map((branch: any) => branch.properties.type.const).sort(), [...HEADLESS_TIMELINE_EDIT_TYPES].sort());
  const placement = branches.find((branch: any) => branch.properties.type.const === "insert-occurrence").properties.occurrence;
  assert.ok(placement.required.includes("mediaId"));
  assert.equal(placement.properties.mediaId.type, "string");
  assert.equal(placement.properties.resourceId, undefined);
  const example = schema.properties.operations.examples[0];
  assert.deepEqual(example[0].occurrence.startTime, { value: "0", timescale: "1" });
  assert.deepEqual(example[0].occurrence.sourceStartTime, { value: "1", timescale: "1" });
  assert.match(schema.properties.operations.description, /sourceStartTime.*defaults to zero/);
  example[0].occurrence.mediaId = mediaId;
  const preview = payload(await call("headless.edit.approved-preview", { operations: example }));
  assert.ok(preview.previewToken);
  const other = emptyTimeline();
  other.project.id = "another-project";
  const created = await service.create(other);
  const otherPath = join(directory, "other.mp4");
  await generateSegmentedSource(otherPath, [{ color: "green", duration: 2 }], 440);
  const foreign = await service.registerMedia(other.project.id, otherPath, created.timeline.revision);
  const marker = { type: "add-marker" as const, marker: { id: "tag", name: "Tag", startTime: unbound.startTime, durationTime: unbound.startTime } };
  const before = await readdir(directory, { recursive: true });
  for (const invalid of [{}, { resourceId: mediaId }, { mediaId: "" }, { mediaId: "  " }, { mediaId: "unknown" },
    { mediaId: foreign.resource.id }, { mediaId, resourceId: foreign.resource.id }]) {
    const operations = [marker, insert(invalid), { type: "remove-occurrence" as const, occurrenceId: "clip" }];
    for (const name of ["headless.edit.preview", "headless.edit.approved-preview", "headless.edit.execute"]) {
      const result = await call(name, { operations });
      assert.equal(result.isError, true);
      assert.match(toolErrorText(result), /operations.*1.*occurrence.*mediaId.*headless.media.register/);
      assert.doesNotMatch(toolErrorText(result), /previewToken/);
    }
    const command = { schemaVersion: 1 as const, expectedRevision, operations };
    await assert.rejects(service.previewApprovedEdit(projectId, command, sequenceId), /operations\[1\].occurrence.mediaId/);
    await assert.rejects(service.executeEdit(projectId, command, sequenceId), /operations\[1\].occurrence.mediaId/);
  }
  assert.deepEqual(await service.open(projectId), registered.project);
  assert.deepEqual(await readdir(directory, { recursive: true }), before);
  const execute = { projectId, sequenceId, approved: true, previewToken: preview.previewToken };
  const replay = (args: object) => client.callTool({ name: "headless.edit.approved-execute", arguments: { ...execute, ...args } });
  assert.equal((await replay({ operations: [insert({ resourceId: mediaId })] })).isError, true);
  const committed = payload(await replay({}));
  assert.equal((await replay({})).isError, true);
  const revision = committed.after.timeline.revision;
  assert.equal(revision.sequence, expectedRevision.sequence + 1);
  assert.equal(committed.after.timeline.sequence.occurrences[0].mediaId, mediaId);
  const render = payload(await call("headless.render", { expectedRevision: revision, parameters: {
    outputPath: join(directory, "video.mp4"), format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" },
  } }));
  assert.equal(render.status, "passed");
  const outputPath = join(directory, "timeline.fcpxml");
  const exported = payload(await call("headless.fcpxml.export", { expectedRevision: revision, outputPath, target: {
    provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: projectId, sequenceUid: sequenceId, materialization: "versioned",
  } }));
  assert.equal(exported.artifact.verified, true);
  const doc = await new FcpxmlDocumentAdapter(outputPath).readProject();
  assert.equal(doc.media.find(item => item.mediaId === doc.timeline.clips[0]?.mediaId)?.source, sourcePath);
});
