import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile, realpath, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileAsync, emptyTimeline, payload, toolErrorText, connectProductionClient, makeHeadlessSpeechAnalyzer, generateSegmentedSource, readVideoFrame, readAudioWindow, countBrightPixels, assertAudioMix } from "./headless-mcp-fixtures.js";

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
