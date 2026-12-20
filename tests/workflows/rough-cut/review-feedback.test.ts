import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HeadlessRenderReview, planReviewFeedback, type ReviewFeedback } from "@framekit/headless-application";
import { timelineIrDigest, type TimelineIr } from "@framekit/runtime";

const time = (frames: number) => ({ value: String(frames), timescale: "30" });
const projectId = "review-fixture", sequenceId = "sequence";
const target = { projectId, sequenceId };
const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args], { maxBuffer: 12 * 1024 * 1024 });

// Same half-open frame ranges as #1072. The optional installed-package run uses its generated markers.
async function fixture(home: string, name: string, frames: number, words: number[][]) {
  const path = join(home, name + ".mp4");
  if (process.env.FRAMEKIT_TEST_PAIRED_FIXTURES) {
    await copyFile(join(process.env.FRAMEKIT_TEST_PAIRED_FIXTURES, name + ".mp4"), path);
  } else {
    const gate = words.map(([a, b]) => `gte(n,${a * 1600})*lt(n,${b * 1600})`).join("+");
    ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30", "-f", "lavfi", "-i",
      `aevalsrc='0.25*sin(2*PI*440*t)*(${gate})':s=48000`, "-t", String(frames / 30),
      "-c:v", "libx264", "-threads", "1", "-c:a", "aac", "-ac", "2", path]);
  }
  return path;
}

function verifyOutput(path: string, frames: number) {
  const count = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames",
    "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", path], { encoding: "utf8" });
  assert.equal(Number(count), frames);
  const audio = ffmpeg(["-i", path, "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
  const pcm = new Float32Array(audio.buffer, audio.byteOffset, audio.length / 4);
  const rms = (index: number) => {
    const samples = pcm.subarray(index * 1600 + 200, (index + 1) * 1600 - 200);
    assert.equal(samples.length, 1200);
    return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
  };
  assert.ok(rms(29) > 0.05 && rms(42) > 0.05);
  for (let frame = 30; frame < 42; frame++) assert.ok(rms(frame) < 0.005, `expected pause at frame ${frame}`);
  return rms;
}

test("review feedback revalidates artifacts through two approved rounds and restores the series after restart", async t => {
  const home = await mkdtemp(join(tmpdir(), "framekit-review-"));
  let client: Client;
  async function connect() {
    const entry = process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: entry ? [entry] : ["--import", "tsx", resolve("apps/mcp-server/src/main.ts")],
      env: { PATH: process.env.PATH ?? "", HOME: home, FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0",
        FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_TELEMETRY_MODE: "off",
        FRAMEKIT_FINAL_CUT_SOCKET: join(home, "missing.sock"), FRAMEKIT_STATE_DIR: join(home, "state") },
      stderr: "pipe",
    });
    client = new Client({ name: "review-feedback", version: "1" });
    await client.connect(transport);
    return client;
  }
  t.after(async () => { await client?.close(); await rm(home, { recursive: true, force: true }); });
  const tools = await (await connect()).listTools();
  assert.ok(tools.tools.some(tool => tool.name === "headless.feedback.preview"));
  async function call(name: string, args: Record<string, unknown>, error?: RegExp) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(Array.isArray(result.content));
    const text = String(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(error), text.slice(0, 400));
    if (error) assert.match(text, error);
    return JSON.parse(text);
  }
  const inspect = async () => (await call("headless.project.open", { projectId })).timeline;
  const execute = (previewToken: string, error?: RegExp) => call("headless.edit.approved-execute", { ...target, previewToken, approved: true }, error);
  const feedback = (intent: Record<string, unknown>, error?: RegExp) => call("headless.feedback.preview", intent, error);
  const source = await fixture(home, "excessive-silence", 120, [[5, 30], [90, 115]]);
  const onset = await fixture(home, "clipped-onset", 645, [[590, 609], [613, 638]]);
  const { timeline } = await call("headless.project.create", { timeline: {
    schemaVersion: 1, project: { id: projectId, name: "Review" },
    sequence: { id: sequenceId, name: "Main", durationTime: time(0), frameDuration: time(1), occurrences: [],
      storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
    resources: [], revision: { id: "initial", sequence: 0, timestamp: "2026-10-05T00:00:00.000Z" },
  } });
  const first = await call("headless.media.register", { projectId, sourcePath: source, expectedRevision: timeline.revision });
  const second = await call("headless.media.register", { projectId, sourcePath: onset, expectedRevision: first.project.timeline.revision });
  const clip = (id: string, mediaId: string, start: number, offset: number, frames: number) => ({
    type: "insert-occurrence", occurrence: { id, name: id, mediaId, role: "video", track: 0,
      startTime: time(start), sourceStartTime: time(offset), durationTime: time(frames) },
  });
  const setup = await call("headless.edit.approved-preview", { ...target, expectedRevision: second.project.timeline.revision, operations: [
    clip("pause", first.resource.id, 0, 0, 120), clip("before", second.resource.id, 120, 0, 610), clip("open", second.resource.id, 730, 616, 29),
  ] });
  const setupEdit = await execute(setup.previewToken);
  const original = setupEdit.after.timeline;
  const render = async (name: string) => {
    const outputPath = join(home, name + ".mp4");
    const expectedRevision = (await inspect()).revision;
    const result = await call("headless.render", { ...target, expectedRevision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } });
    assert.equal(result.status, "passed");
    const verified = await call("headless.render.reverify", { renderId: result.renderId });
    assert.equal(verified.status, "verified");
    return { ...target, expectedRevision, renderId: result.renderId, artifactDigest: verified.observation.fileDigest };
  };
  const initial = await render("original");
  const pause = { ...initial, decision: "adjust", reason: "The pause is still too long", occurrenceId: "pause",
    mediaId: first.resource.id, sourceDigest: first.resource.sourceDigest, startFrame: 30, endFrame: 90,
    change: { type: "shorten-pause", retainFrames: 12 } };
  for (const decision of ["keep", "reject", "adjust"]) {
    const response = await feedback({ ...pause, decision, change: undefined });
    assert.equal(response.status, decision === "adjust" ? "review-required" : "unchanged");
    assert.equal(response.previewToken, undefined);
  }
  await feedback({ ...pause, artifactDigest: "0".repeat(64) }, /FEEDBACK_STALE/);
  await feedback({ ...pause, sourceDigest: "0".repeat(64) }, /FEEDBACK_TARGET/);
  await feedback({ ...pause, occurrenceId: "before" }, /FEEDBACK_TARGET/);
  await feedback({ ...pause, endFrame: 121 }, /FEEDBACK_TARGET/);
  await feedback({ ...pause, priorFeedbackUndoId: setupEdit.undoId }, /UNDO_INVALID/);
  await feedback({ ...pause, reason: "  " }, /INPUT_INVALID/);
  await feedback({ ...pause, approved: true }, /INPUT_INVALID/);
  await feedback({ ...pause, decision: "keep" }, /FEEDBACK_CONFLICT/);
  const pending = await feedback(pause);
  await feedback({ ...pause, occurrenceId: "open", mediaId: second.resource.id, sourceDigest: second.resource.sourceDigest,
    startFrame: 730, endFrame: 733, change: { type: "restore-onset", frames: 4 } }, /FEEDBACK_CONFLICT/);
  const rejected = await feedback({ ...pause, decision: "reject", change: undefined });
  assert.equal(rejected.withdrawn, true);
  await execute(pending.previewToken, /PREVIEW_INVALID/);
  const invalidated = await feedback(pause);
  const file = join(home, "original.mp4");
  const bytes = await readFile(file);
  await writeFile(file, "changed");
  await execute(invalidated.previewToken, /FEEDBACK_STALE/);
  await writeFile(file, bytes);
  await execute(invalidated.previewToken, /PREVIEW_INVALID/);
  const competing = await Promise.all([1, 2].map(() => client.callTool({ name: "headless.feedback.preview", arguments: pause })));
  assert.equal(competing.filter(result => !result.isError).length, 1);
  assert.match(JSON.stringify(competing.find(result => result.isError)?.content), /FEEDBACK_DUPLICATE/);
  const accepted = competing.find(result => !result.isError)!;
  assert.ok(Array.isArray(accepted.content));
  const round1 = JSON.parse(accepted.content[0].text);
  assert.equal(round1.durationDeltaFrames, -48);
  assert.deepEqual(round1.downstream.map((item: any) => item.occurrenceId), ["before", "open"]);
  await feedback(pause, /FEEDBACK_DUPLICATE/);
  await feedback({ ...pause, change: { type: "shorten-pause", retainFrames: 10 } }, /FEEDBACK_CONFLICT/);
  await call("headless.edit.approved-execute", { ...target, previewToken: round1.previewToken, approved: false }, /INPUT_INVALID/);
  assert.deepEqual(await inspect(), original);
  const applied1 = await execute(round1.previewToken);
  await execute(round1.previewToken, /PREVIEW_INVALID/);
  await feedback(pause, /FEEDBACK_STALE/);
  const next = await render("pause");
  const firstRms = verifyOutput(join(home, "pause.mp4"), 711);
  assert.ok(firstRms(682) > 0.05);
  const restore = { ...next, decision: "adjust", reason: "The first word was clipped", occurrenceId: "open",
    mediaId: second.resource.id, sourceDigest: second.resource.sourceDigest, startFrame: 682, endFrame: 685,
    change: { type: "restore-onset", frames: 4 }, priorFeedbackUndoId: applied1.undoId };
  await feedback({ ...restore, priorFeedbackUndoId: "bad" }, /UNDO_INVALID/);
  await feedback({ ...restore, change: { type: "restore-onset", frames: 7 } }, /FEEDBACK_TARGET/);
  const round2 = await feedback(restore);
  assert.equal(round2.durationDeltaFrames, 4);
  assert.deepEqual(round2.diff.changedOccurrenceIds, ["open"]);
  assert.deepEqual(round2.before.occurrences.map((item: any) => item.id), ["open"]);
  assert.deepEqual(round2.after.occurrences.map((item: any) => item.id), ["open"]);
  assert.deepEqual(round2.downstream, []);
  const applied2 = await execute(round2.previewToken);
  const current = await render("restored-onset");
  const rms = verifyOutput(join(home, "restored-onset.mp4"), 715);
  assert.ok(rms(681) < 0.005 && rms(682) < 0.005);
  for (let index = 683; index < 708; index++) assert.ok(rms(index) > 0.05, "missing open marker frame " + index);
  assert.deepEqual(applied2.after.timeline.sequence.occurrences.slice(0, 3), applied1.after.timeline.sequence.occurrences.slice(0, 3));
  assert.ok(applied2.seriesUndoId && applied2.seriesUndoId !== applied2.undoId);
  await client!.close();
  await connect();
  await execute(round2.previewToken, /PREVIEW_INVALID/);
  await call("headless.edit.undo", { ...target, expectedRevision: current.expectedRevision, undoId: applied1.undoId }, /UNDO_STALE/);
  const restored = await call("headless.edit.undo", { ...target, expectedRevision: current.expectedRevision, undoId: applied2.seriesUndoId });
  assert.equal(restored.verification.verified, true);
  assert.equal(timelineIrDigest(await inspect()), timelineIrDigest(original));
  await call("headless.edit.undo", { ...target, expectedRevision: restored.project.timeline.revision, undoId: applied2.seriesUndoId }, /UNDO_STALE/);
  // A valid feedback handle cannot reach across an unrelated edit, even if the next render is current.
  const nextSeries = await execute((await feedback({ ...pause, ...await render("repeated-original") })).previewToken);
  const rename = await call("headless.edit.approved-preview", { ...target, expectedRevision: nextSeries.after.timeline.revision,
    operations: [{ type: "rename-occurrence", occurrenceId: "before", name: "Independent edit" }] });
  const renamed = await execute(rename.previewToken);
  const another = { ...restore, ...await render("renamed"), priorFeedbackUndoId: nextSeries.undoId };
  await feedback(another, /UNDO_STALE/);
  assert.deepEqual(await inspect(), renamed.after.timeline);
  const scoped = await execute((await feedback({ ...another, priorFeedbackUndoId: undefined })).previewToken);
  assert.equal(scoped.seriesUndoId, undefined);
  assert.equal(scoped.after.timeline.sequence.occurrences.find((item: any) => item.id === "before").name, "Independent edit");
  t.diagnostic("pause 60 -> 12 frames, restored onset 616 -> 612, all 25 target marker frames present, original timeline restored");
});

test("feedback requires explicit take, music and title targets and preserves unrelated content", () => {
  const sourceDigest = "3".repeat(64), mediaId = "source";
  const revision = { id: "r1", sequence: 1, timestamp: "2026-10-05T00:00:00.000Z" };
  const first = { id: "first", name: "take 1", mediaId, startTime: time(0), durationTime: time(60), track: 0, role: "video" as const };
  const second = { ...first, id: "second", name: "take 2", startTime: time(60), sourceStartTime: time(75) };
  const timeline: TimelineIr = {
    schemaVersion: 1, project: { id: projectId, name: "Feedback" }, revision,
    sequence: { id: sequenceId, name: "Takes", durationTime: time(120), frameDuration: time(1),
      occurrences: [first, second], storyElements: [], markers: [], captions: [], titles: [] },
    resources: [{ id: mediaId, name: "source", source: "clip.mp4", sourceKind: "local-file", mediaKind: "video", sourceDigest }],
  };
  const targetReview: ReviewFeedback = { ...target, expectedRevision: revision, renderId: "fixture", artifactDigest: "4".repeat(64),
    mediaId, sourceDigest, occurrenceId: first.id, startFrame: 0, endFrame: 60, decision: "adjust", reason: "Keep the second take" };
  const plan = (change: ReviewFeedback["change"], scope: Partial<ReviewFeedback> = {}) =>
    planReviewFeedback(timeline, { ...targetReview, ...scope, change }, "sha256:" + "2".repeat(64));
  const keep = { type: "keep-take" as const, retainedOccurrenceId: second.id };
  const original = structuredClone(timeline);
  assert.deepEqual(plan(keep), [
    { type: "remove-occurrence", occurrenceId: first.id },
    { type: "move-occurrence", occurrenceId: second.id, startTime: time(0) },
  ]);
  assert.deepEqual(timeline, original);
  assert.throws(() => plan({ ...keep, retainedOccurrenceId: first.id }), /FEEDBACK_TARGET/);
  assert.throws(() => plan(keep, { endFrame: 58 }), /FEEDBACK_TARGET/);
  assert.throws(() => plan({ type: "music-gain", gainDb: -20 }), /FEEDBACK_TARGET/);
  const music = { ...first, id: "bed", role: "music" as const, track: 1, attachedTo: first.id, gainDb: -8 };
  timeline.sequence.occurrences.push(music);
  const quieter = { type: "music-gain" as const, gainDb: -16 };
  assert.deepEqual(plan(quieter, { occurrenceId: music.id }), [{ type: "set-gain", occurrenceId: music.id, gainDb: -16 }]);
  assert.throws(() => plan({ ...quieter, gainDb: -4 }, { occurrenceId: music.id }), /FEEDBACK_TARGET/);
  assert.throws(() => plan(quieter, { occurrenceId: music.id, endFrame: 55 }), /FEEDBACK_TARGET/);
  assert.throws(() => plan(keep), /CUT_PREVIEW_UNAVAILABLE/);
  const title = { id: "cue", text: "Together", startTime: time(10), durationTime: time(12), lane: 2, style: { fontSize: 22 } };
  timeline.sequence.titles = [title, { ...title, id: "next", startTime: time(35) }];
  const longer = { type: "caption-duration" as const, titleId: "cue", durationFrames: 25 };
  const cue = { startFrame: 10, endFrame: 22 };
  assert.deepEqual(plan(longer, cue), [
    { type: "remove-title", titleId: "cue" },
    { type: "add-title", title: { ...title, durationTime: time(25) } },
  ]);
  assert.throws(() => plan({ ...longer, durationFrames: 26 }, cue), /overlaps/);
  assert.throws(() => plan({ ...longer, titleId: "next" }, cue), /FEEDBACK_TARGET/);
  assert.throws(() => plan(longer, { ...cue, endFrame: 21 }), /FEEDBACK_TARGET/);
  timeline.sequence.frameGridOrigin = { value: "1", timescale: "60" };
  assert.throws(() => plan(longer, cue), /frame-aligned/);
});

test("decoded review binds approvals, finds defects, rechecks and restores an explicitly approved correction", async t => {
  const home = await mkdtemp(join(tmpdir(), "render-review-"));
  const client = new Client({ name: "render-review", version: "1" });
  const entry = process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT;
  t.after(async () => { await client.close(); await rm(home, { recursive:true, force:true }); });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: entry ? [entry] : ["--import", "tsx", resolve("apps/mcp-server/src/main.ts")],
    env: { PATH: process.env.PATH ?? "", HOME:home, FRAMEKIT_STATE_DIR:join(home,"state"),
      FRAMEKIT_EDITOR:"final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS:"1", FRAMEKIT_AUTO_CONNECT:"0",
      FRAMEKIT_FINAL_CUT_NATIVE_WRITES:"0", FRAMEKIT_TELEMETRY_MODE:"off", FRAMEKIT_FINAL_CUT_SOCKET:join(home,"absent.sock") },
    stderr:"pipe" }));
  async function call(name: string, args: Record<string,unknown>, failure?: RegExp) {
    const result = await client.callTool({ name, arguments:args });
    assert.ok(Array.isArray(result.content));
    const body = String(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(failure), body.slice(0,500));
    if (failure) { assert.match(body,failure); return; }
    return JSON.parse(body);
  }
  // A mono decay can exceed the RMS threshold for one more frame than its stereo render.
  const source = join(home,"source.mp4");
  ffmpeg(["-f","lavfi","-i","testsrc2=s=320x180:r=30","-f","lavfi","-i",
    "aevalsrc='0.25*sin(2*PI*440*t)*(between(t,0.2,1)+between(t,3,3.7)+between(t,4.25,5.5))+0.0055*sin(2*PI*440*t)*between(t,1,1.0333)':s=48000",
    "-t","6","-c:v","libx264","-threads","1","-c:a","aac","-ac","1",source]);
  const {timeline} = await call("headless.project.create",{timeline:{schemaVersion:1,project:{id:projectId,name:"Analysis"},
    sequence:{id:sequenceId,name:"Primary",frameDuration:time(1),durationTime:time(0),occurrences:[],storyElements:[],markers:[],captions:[],titles:[],transitions:[]},
    resources:[],revision:{id:"initial",sequence:0,timestamp:"2026-11-11T00:00:00.000Z"}}});
  const {resource,project} = await call("headless.media.register",{projectId,sourcePath:source,expectedRevision:timeline.revision});
  const clip = (id:string,start:number,offset:number,frames:number) => ({type:"insert-occurrence",occurrence:{
    id,name:id,mediaId:resource.id,track:0,role:"video",startTime:time(start),sourceStartTime:time(offset),durationTime:time(frames)}});
  const request = {...target,expectedRevision:project.timeline.revision,operations:[
    clip("main",0,0,120),clip("edge",120,138,36),clip("repeat",156,138,36)]};
  const preview = await call("headless.edit.approved-preview",request);
  const execute = (previewToken:string) => call("headless.edit.approved-execute",{...target,previewToken,approved:true});
  const original = (await execute(preview.previewToken)).after.timeline;
  const inspect = async () => (await call("headless.project.open",{projectId})).timeline;
  const settings = {kind:"no-preference"};
  const brief = {schemaVersion:1,id:"product",version:1,purpose:settings,audience:settings,durationSeconds:{min:1,max:10},
    aspectRatio:"16:9",theme:"demonstration",visualDirection:"natural",requiredContent:["demo"],excludedContent:[],
    sourceCoverage:[{requirement:"demo",sourceId:resource.id,sourceDigest:resource.sourceDigest,start:4,end:4.5}],
    speechPolicy:{kind:"specified",value:"preserve"},musicPolicy:settings,captionPolicy:settings,inferences:[],reviewPrompts:[]};
  const analyze = async (name:string) => {
    const current = {...target,expectedRevision:(await inspect()).revision};
    await call("headless.brief.accept",{...current,expectedDigest:draft.record.digest,confirmed:true});
    const render = await call("headless.render",{...current,parameters:{outputPath:join(home,name+".mp4"),
      format:"mp4",width:320,height:180,frameRate:{value:"30",timescale:"1"}}});
    const args = {...current,renderId:render.renderId};
    return {args,report:await call("headless.render.analyze",args)};
  };
  const draft = await call("headless.brief.create",{...target,expectedRevision:original.revision,brief});
  const first = await analyze("before");
  assert.deepEqual(await inspect(),original);
  assert.equal(first.report.binding.briefDigest,draft.record.digest);
  assert.match(first.report.binding.planDigest,/^[a-f0-9]{64}$/);
  assert.equal(first.report.previewToken,undefined);
  const kinds = (report:any) => [...new Set(report.findings.map((f:any)=>f.kind))].sort();
  assert.deepEqual(kinds(first.report),["clipped-speech","duplicate-shot","excessive-pause","missing-action"],JSON.stringify(first.report));
  const pause = first.report.findings.find((f:any)=>f.kind==="excessive-pause");
  assert.equal(pause.occurrenceId,"main");
  assert.ok(Math.abs(pause.startFrame-30)<=1 && Math.abs(pause.endFrame-90)<=1);
  const fix = await call("headless.feedback.preview",pause.feedback);
  assert.ok(fix.durationDeltaFrames < 0);
  assert.deepEqual(await inspect(),original);
  const applied = await execute(fix.previewToken);
  await call("headless.render.analyze",first.args,/STALE/);
  const revised = await analyze("after");
  assert.deepEqual(kinds(revised.report),["clipped-speech","duplicate-shot","missing-action"]);
  assert.notEqual(first.report.binding.artifactDigest,revised.report.binding.artifactDigest);
  assert.ok(revised.report.mappings.every((row:any)=>row.worstFrameError<8));
  await writeFile(join(home,"after.mp4"),"changed");
  await call("headless.render.analyze",revised.args,/STALE|UNAVAILABLE/);
  await call("headless.edit.undo",{...target,expectedRevision:applied.after.timeline.revision,undoId:applied.undoId});
  const restored = await inspect();
  assert.deepEqual(restored.sequence,original.sequence);
  const cleanPreview = await call("headless.edit.approved-preview",{...target,expectedRevision:restored.revision,operations:[
    ...["repeat","edge","main"].map(occurrenceId=>({type:"remove-occurrence",occurrenceId})),clip("clean",0,90,90)]});
  await execute(cleanPreview.previewToken);
  const clean = await analyze("clean");
  assert.deepEqual(clean.report.findings,[]);
  assert.ok(clean.report.mappings[0].peakRms>0.01);
  assert.ok(!clean.report.unsupported.includes("output-audio"));
  assert.ok(clean.report.unsupported.includes("caption-timing"));
  await call("headless.render.analyze",{...clean.args,approved:true},/INPUT_INVALID/);

  // Quiet source followed by active sound is a level contrast, not missing audio.
  const contrastPreview = await call("headless.edit.approved-preview",{...target,expectedRevision:(await inspect()).revision,operations:[
    {type:"remove-occurrence",occurrenceId:"clean"},clip("quiet",0,39,42),clip("active",42,90,90),
  ]});
  await execute(contrastPreview.previewToken);
  const contrast = await analyze("contrast");
  const cues = contrast.report.findings.filter((finding:any)=>finding.kind==="shot-level-change");
  assert.equal(cues.length,1);
  assert.equal(cues[0].occurrenceId,"active");
  assert.equal(cues[0].startFrame,42);
  assert.equal(cues[0].endFrame,132);
  assert.match(cues[0].observation,/quiet.*dBFS/);
  assert.equal(cues[0].feedback,undefined);
  assert.ok(!kinds(contrast.report).includes("audio-dropout"));

  // Rough-cut renders a preview before the committed project store reorders JSON keys.
  const roughTarget = { projectId: "rough-review", sequenceId };
  const created = await call("headless.project.create",{ timeline: { ...timeline, project:{...timeline.project,id:roughTarget.projectId} } });
  const registered = await call("headless.media.register",{projectId:roughTarget.projectId,sourcePath:source,expectedRevision:created.timeline.revision});
  const rough = {...roughTarget, plan:{planner:{id:"framekit.rough-cut",version:1},revision:registered.project.timeline.revision,
    query:{query:"demo"},shots:[{order:1,sourceIdentity:{mediaId:registered.resource.id,source,sourceDigest:registered.resource.sourceDigest,
      mediaKind:"video",duration:6},range:{start:3,end:5},confidence:1,matchedProperties:["selected"],rationale:"selected"}],warnings:[]},
    render:{outputPath:join(home,"rough.mp4"),format:"mp4",width:320,height:180,frameRate:{value:"30",timescale:"1"}}};
  const {planDigest} = await call("headless.rough-cut.preview",rough);
  const committed = await call("headless.rough-cut.execute",{...rough,approved:true,planDigest});
  const current = {...roughTarget,expectedRevision:committed.after.timeline.revision};
  const roughBrief = await call("headless.brief.create",{...current,brief:{...brief,sourceCoverage:[],requiredContent:[]}});
  const accepted = await call("headless.brief.accept",{...current,expectedDigest:roughBrief.record.digest,confirmed:true});
  const measured = await call("headless.render.analyze",{...current,renderId:committed.render.renderId});
  assert.equal(measured.binding.planDigest,planDigest);
  assert.equal(measured.binding.timelineDigest,accepted.record.projectBinding.timelineDigest);
  assert.equal(measured.mappings[0].sourceStartFrame,90);
});

test("decoded review refuses nonzero resource clocks before reading output or source frames", async () => {
  const revision = { id: "r1", sequence: 1, timestamp: "2026-10-05T00:00:00.000Z" };
  const input = { ...target, expectedRevision: revision, renderId: "fixture" };
  const mediaId = "source";
  for (const origin of [30, -30, 0]) {
    const timeline: TimelineIr = {
      schemaVersion: 1, project: { id: projectId, name: "Review" }, revision,
      sequence: { id: sequenceId, name: "Primary", durationTime: time(30), frameDuration: time(1),
        occurrences: [{ id: "shot", name: "Shot", mediaId, track: 0, role: "video",
          startTime: time(0), durationTime: time(30), sourceStartTime: time(60) }],
        storyElements: [], markers: [], captions: [], titles: [] },
      resources: [{ id: mediaId, name: "Source", source: "clip.mp4", sourceKind: "local-file", mediaKind: "video",
        sourceDigest: "3".repeat(64), sourceRange: { start: time(origin), duration: time(150) } }],
    };
    const reads: number[] = [];
    const review = new HeadlessRenderReview(async (_path, _fps, first, count) => {
      reads.push(first);
      return { pixels: new Uint8Array(32 * 18 * 3 * count), version: "fixture" };
    });
    const binding = { timelineDigest: createHash("sha256").update(JSON.stringify(timeline)).digest("hex"), briefDigest: "accepted" };
    const record = { renderId: input.renderId, status: "passed", outcome: {
      plan: { timeline, parameters: { frameRate: { value: "30", timescale: "1" } } }, render: { output: { path: "out.mp4" } },
    } };
    review.recordApproval({ committed: true, after: { timeline } } as Parameters<typeof review.recordApproval>[0], "approved");
    review.recordRender(record as Parameters<typeof review.recordRender>[0]);
    const projects = { inspectRender: async () => record, open: async () => ({ timeline }) };
    const briefs = { inspectRender: async () => ({ binding }), inspect: async () => ({ record: {
      state: "accepted", digest: binding.briefDigest, brief: { speechPolicy: { kind: "no-preference" }, sourceCoverage: [] },
    } }) };
    const result = review.analyze(projects as unknown as Parameters<typeof review.analyze>[0],
      briefs as unknown as Parameters<typeof review.analyze>[1], input, new AbortController().signal);
    if (origin !== 0) {
      await assert.rejects(result, /RENDER_REVIEW_UNAVAILABLE: .*nonzero source origins/);
      assert.deepEqual(reads, []);
    } else {
      assert.equal((await result).mappings[0]!.sourceStartFrame, 60);
      assert.deepEqual(reads, [0, 45]); // output, then source including the half-second handle
    }
  }
});
