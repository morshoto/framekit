import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { chmod, link, mkdir, open, readFile, readdir, realpath, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { compileTimelineIrToFcpxml } from "../../../adapters/final-cut/typescript/src/timeline-ir-fcpxml.js";
import { HeadlessProjectService } from "@framekit/headless-application";
import { FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegTimelineRenderer, FfmpegStoryboardRenderer } from "../../../adapters/headless/typescript/src/index.js";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, makeHeadlessSpeechAnalyzer, makeFixedAnalyzer, generateSegmentedSource, generateVideoAtFrameRate, readVideoFrame, countBrightPixels, rationalSeconds } from "./headless-mcp-fixtures.js";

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
    await assert.rejects(renderer.render(oversized, { width: 320, height: 180 }), /HEADLESS_STORYBOARD_LIMIT/);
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

    // 24 fps and 24000/1001 fps share a frame only every 41.7 seconds.
    // A short valid range must not be rounded to that common interval.
    const fractionalTimeline = emptyTimeline();
    fractionalTimeline.sequence.frameDuration = { value: "1001", timescale: "24000" };
    const fractionalService = new HeadlessProjectService({ directory: join(directory, "fractional-projects"), mediaProbe: new FfmpegMediaMetadataProbe() });
    const fractionalCreated = await fractionalService.create(fractionalTimeline);
    const fractionalRegistered = await fractionalService.registerMedia(fractionalCreated.timeline.project.id, sourcePath, fractionalCreated.timeline.revision);
    const fractionalRequest = makeRequest({ start: 0, end: 0.75 });
    fractionalRequest.projectId = fractionalCreated.timeline.project.id;
    fractionalRequest.sequenceId = fractionalCreated.timeline.sequence.id;
    fractionalRequest.plan.revision = fractionalRegistered.project.timeline.revision;
    fractionalRequest.plan.shots[0]!.sourceIdentity.mediaId = fractionalRegistered.resource.id;
    const fractionalPreview = await fractionalService.previewRoughCut(fractionalRequest);
    assert.deepEqual(fractionalPreview.after.timeline.sequence.occurrences[0]?.durationTime, { value: "3003", timescale: "4000" });
    const nearEnd = await fractionalService.previewRoughCut({ ...fractionalRequest, plan: { ...fractionalRequest.plan, shots: [{ ...fractionalRequest.plan.shots[0]!, range: { start: 1.5, end: sourceDuration } }] } });
    assert.ok(rationalSeconds(nearEnd.provenance[0]!.sourceRange.startTime!) + rationalSeconds(nearEnd.provenance[0]!.sourceRange.durationTime!) <= sourceDuration);

    // The FCPXML compiler also rounds source starts to the sequence grid.
    // A long range ending at the media boundary must remain within the source
    // after that second rounding step, not just in the canonical timeline.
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
