import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HeadlessRenderReview } from "@framekit/headless-application";
import { type TimelineIr } from "@framekit/runtime";

const time = (frames: number) => ({ value: String(frames), timescale: "30" });
const projectId = "review-fixture", sequenceId = "sequence";
const target = { projectId, sequenceId };
const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args], { maxBuffer: 12 * 1024 * 1024 });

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
