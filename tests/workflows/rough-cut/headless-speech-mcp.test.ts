import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type TimelineIr } from "@framekit/runtime";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, makeHeadlessSpeechAnalyzer, generateSegmentedSource } from "./headless-mcp-fixtures.js";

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
