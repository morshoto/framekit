import { FfmpegMediaMetadataProbe } from "@framekit/headless-renderer";
import { Ajv2020 } from "ajv/dist/2020.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function fresh(t: TestContext, sharing = "agent", external = false, brief = "pour", count?: number | "vfr", multiple = false) {
  const { dir, source, call, client, restart } = await freshSession(t, sharing, external, count, multiple);
  const guided = { name: "Silent", brief, sources: [source], fps: 10, width: 96, height: 64,
    videoPath: join(dir, "cut.mp4"), xmlPath: join(dir, "cut.fcpxml") };
  const preview = await call("headless.rough-cut.preview", { guided });
  const { projectId, plan } = preview;
  const base = { expectedRevision: plan.revision, mediaId: plan.shots[0].sourceIdentity.mediaId, actions: ["pour", "serve"] };
  const review = (fields: Record<string, unknown> = {}) =>
    call("rough-cut.plan", { projectId, frameReview: { ...base, ...fields } });
  return { preview, review, source, dir, call, projectId, base, client, restart };
}

async function freshSession(t: TestContext, sharing = "agent", external = false, count?: number | "vfr", multiple = false) {
  const dir = await mkdtemp(join(tmpdir(), "guided-review-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const source = join(dir, count === "vfr" ? "unrelated.mkv" : "unrelated.mp4");
  const provider = join(dir, "provider");
  await writeFile(provider, `#!/bin/sh
cat >/dev/null
echo run >> "$HOME/calls"
echo '{"observedRange":{"start":0,"end":60},"scenes":[{"id":"late","start":58,"end":59,"label":"pour","confidence":0.8}${multiple ? ',{"id":"long","start":10,"end":15,"label":"pour","confidence":0.7},{"id":"bad","start":20,"end":21,"label":"reset","confidence":0.9}' : ''}],"subjects":[],"keyframes":[]}'
`, { mode: 0o755 });
  await promisify(execFile)(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    `color=black:s=96x64:r=10:d=${typeof count === "number" && count ? count / 10 : 60}`, "-vf", count === "vfr" ? "select='lt(n,10)+not(mod(n,2))'" : count ? "drawbox=color=white:t=fill:enable=mod(n\\,2)" : "drawbox=color=white:t=fill:enable='mod(n,2)*lt(n,40)+eq(n,598)'",
    ...(count === "vfr" ? ["-fps_mode", "vfr", "-output_ts_offset", "1.9"] : []),
    "-an", "-threads", "1", source]);
  const unavailable = join(dir, "unavailable");
  if (count === 0) await writeFile(unavailable, `#!/bin/sh
case " $* " in *" image2pipe "*|*" rawvideo "*) exit 1;; esac
exec "${process.env.FFMPEG_BIN || "ffmpeg"}" "$@"
`, { mode: 0o700 });
  const transportForReview = () => new StdioClientTransport({
    command: process.execPath, args: process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT
      ? [resolve(process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT)] : ["--import", "tsx", "apps/mcp-server/src/main.ts"],
    cwd: process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT ? dir : undefined,
    env: { PATH: process.env.PATH!, HOME: dir, FRAMEKIT_STATE_DIR: join(dir, "state"),
      FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_AUTO_CONNECT: "0",
      FRAMEKIT_FINAL_CUT_SOCKET: join(dir, "absent.sock"), FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
      FRAMEKIT_VISUAL_REVIEW: sharing, ...(count === 0 ? { FFMPEG_BIN: unavailable } : {}), ...(external ? { FRAMEKIT_VISUAL_ANALYZER: provider,
        FRAMEKIT_VISUAL_ANALYZER_VERSION: "1", FRAMEKIT_VISUAL_ANALYZER_MODEL_ID: "fixture" } : {}) },
    stderr: "pipe",
  });
  const connect = async () => {
    const client = new Client({ name: "guided-review", version: "1" });
    await client.connect(transportForReview());
    return client;
  };
  let client = await connect();
  const restart = async () => { await client.close(); client = await connect(); };
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [first, ...images] = result.content as Array<{ text?: string; type: string; data?: string }>;
    if (result.isError) throw new Error(first?.text);
    return { ...JSON.parse(first!.text!), images };
  };
  return { dir, source, call, client, restart };
}

test("installed discovery separates the running build, images, signals and semantic providers", async t => {
  const { client, call, dir } = await fresh(t, "local-review", true);
  const info = await call("connection.status", { runtimeOnly: true });
  assert.equal(info.server.version, client.getServerVersion()?.version);
  assert.match(info.server.commit, /^[a-f0-9]{40}$/);
  assert.equal(info.pluginVersion, "unknown");
  assert.equal(info.renderer.id, "ffmpeg-headless");
  assert.match(info.renderer.version, /^\d+\./);
  assert.equal(info.imageRetrieval, "unavailable");
  assert.equal(info.signalAnalysis, "unavailable");
  assert.equal(info.imageSharing, "local-review");
  assert.deepEqual(info.providers.visual, { status: "configured", version: "1" });
  assert.deepEqual(info.providers.speech, { status: "unconfigured", version: "unknown" });
  assert.ok(!JSON.stringify(info).includes(dir));
});

test("installed discovery validates exclusive preview, review and destination modes before dispatch", async t => {
  const { client, preview, projectId, base, dir, call } = await fresh(t);
  const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
  const validator = new AjvJsonSchemaValidator();
  const { tools } = await client.listTools();
  const schema = (name: string) => tools.find(tool => tool.name === name)!.inputSchema;
  const cut = "headless.rough-cut.preview";
  const guidance = tools.find(tool => tool.name === cut)!.description!;
  assert.match(guidance, /next.*rough-cut\.plan.*replay.*Otherwise.*top-level compactReview.*per-source/);
  assert.ok(guidance.indexOf("next") < guidance.indexOf("compactReview"), "prefer the scoped request before any index fallback");
  const plan = "rough-cut.plan";
  const status = "connection.status";
  const delivery = "connection.delivery";
  const valid = (name: string) => validator.getValidator(schema(name));
  assert.deepEqual((schema(cut).anyOf as { required: string[] }[]).map(mode => mode.required), [
    ["guided"], ["projectId", "sequenceId", "plan", "render"], ["render", "reviewProposal"],
    ["reviewProposal", "guidedPlanDigest"], ["storyboardCursor"],
  ]);
  const before = await call("headless.project.list", {});
  const guided = { name: "Edit", brief: "pour", sources: [join(dir, "unrelated.mp4")],
    videoPath: join(dir, "new.mp4"), xmlPath: join(dir, "new.fcpxml") };
  assert.ok(valid(cut)({ guided: { ...guided, destination: "mp4", xmlPath: undefined } }).valid);
  const invalid: [string, Record<string, unknown>, RegExp][] = [
    [cut, { guided: { ...guided, xmlPath: "relative.fcpxml" } }, /guided xmlPath/],
    [cut, { reviewProposal: crypto.randomUUID(), guidedPlanDigest: "invalid" }, /guidedPlanDigest/],
    [cut, { guided: { ...guided, videoPath: "relative.mp4" } }, /guided videoPath/],
    [cut, { guided, projectId }, /projectId/],
    [plan, { projectId, visualReview: { actions: ["pour"] } }, /mediaIds/],
    [plan, { projectId, frameReview: { ...base, targetSeconds: -1 } }, /targetSeconds/],
    [plan, { frameReview: base }, /projectId/],
    [plan, { projectId, frameReview: base, query: "pour" }, /query/],
    [plan, { projectId, frameReview: { ...base, cursor: crypto.randomUUID(), replan: true } }, /cursor/],
    [plan, { projectId, frameReview: { ...base, indexOnly: true, positions: [{ targetSeconds: 0 }] } }, /positions/],
    [plan, { projectId, frameReview: { ...base, indexOnly: true, targetSeconds: 0 } }, /indexOnly/],
    [plan, { projectId, frameReview: { ...base, positions: [{ targetSeconds: 0 }], cursor: crypto.randomUUID() } }, /positions/],
    [plan, { projectId, frameReview: { ...base, additionalMediaIds: ["other"] } }, /indexOnly/],
    [plan, { projectId, frameReview: { ...base, supportsImages: false } }, /supportsImages/],
    [delivery, { action: "reset", destination: "mp4" }, /destination/],
    [delivery, { action: "inspect", remember: true }, /remember/],
    [delivery, { action: "change", destination: "unknown", remember: true }, /destination/],
    [status, { resume: { jobId: "missing" }, workflow: {} }, /sourceTransactionId/],
    [status, { runtimeOnly: true, operation: "createFreshProject" }, /operation/],
  ];
  for (const [name, args, field] of invalid) {
    assert.equal(valid(name)(args).valid, false, String(field));
    await assert.rejects(call(name, args), field);
  }
  assert.deepEqual(await call("headless.project.list", {}), before);
  const choice = await call(delivery, { destination: "mp4" });
  assert.equal(choice.advisory, true);
  assert.equal(choice.destination, "mp4");
  assert.equal(choice.savedDestination, undefined);
  for (const name of [cut, plan, status, delivery]) {
    const examples = schema(name).examples as Record<string, unknown>[];
    assert.ok(examples?.length, name);
    for (const example of examples) assert.ok(valid(name)(example).valid, name);
  }
  const local = await call(status, { runtimeOnly: true });
  assert.equal(local.providers.visual.status, "unconfigured");
  assert.equal(local.imageRetrieval, "configured");
  assert.equal(local.signalAnalysis, "configured");
  assert.equal(local.imageSharing, "agent");
  const { render, fcpxml, sourceAudioPolicy } = preview.outputIntent;
  const full = { projectId, sequenceId: preview.sequenceId, plan: preview.plan, render, fcpxml, sourceAudioPolicy };
  const result = valid(cut)(full);
  assert.ok(result.valid, result.errorMessage);
  assert.deepEqual((await call(cut, full)).plan, preview.plan);
  const forged = { ...full, plan: { ...full.plan, approved: true } };
  assert.equal(valid(cut)(forged).valid, false);
  await assert.rejects(call(cut, forged), /plan contains unsupported fields: approved/);
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline.revision, base.expectedRevision);
  assert.ok(!(await readdir(dir)).includes("new.mp4"));
});

test("fresh guided analysis uses configured evidence before proposing a cut", async t => {
  const { preview, dir, call, projectId, base } = await fresh(t, "agent", true);
  assert.equal(preview.plan.shots[0].range.start, 58);
  assert.equal(preview.plan.shots[0].visualEvidence.id, "late");
  assert.equal(preview.analysis[0].provider, "configured");
  await call("media.understand", { projectId, mediaId: base.mediaId });
  assert.equal(await readFile(join(dir, "calls"), "utf8"), "run\n");
});

test("fresh silent footage exposes partial coverage and unverified suggestions", async t => {
  const { preview, dir, call, projectId } = await fresh(t);
  const empty = await call("rough-cut.plan", { projectId, query: "pour" });
  assert.equal(empty.next.tool, "rough-cut.plan");
  assert.ok((await call(empty.next.tool, empty.next.arguments)).frames.length);
  assert.equal(preview.analysis[0].status, "partial");
  assert.ok(preview.analysis[0].coverage.ranges.length > 1);
  assert.equal(preview.analysis[0].provider, "ffmpeg");
  assert.deepEqual(preview.missingActions, ["pour"]);
  assert.equal(preview.verifiedContent, false);
  assert.match(preview.next.instruction, /compactReview.*order.*pacing.*brief.*explicit edit approval/);
  assert.equal(preview.plan.shots[0].confidence, 0);
  assert.match(preview.plan.shots[0].rationale, /unverified/i);
  assert.equal(preview.analysis[0].review.tool, "rough-cut.plan");
  assert.ok(!(await readdir(dir)).includes("cut.mp4"));
});

test("long briefs yield replayable review arguments including late actions", async t => {
  const { preview, call } = await fresh(t, "agent", false, "grind ".repeat(40) + "pour");
  const { tool, arguments: args } = preview.analysis[0].review;
  const page = await call(tool, args);
  assert.deepEqual(args.frameReview.actions, ["grind", "pour"]);
  assert.ok(page.frames.length);
});

test("issued frames resume through late action, retarget, replan and require a new preview", async t => {
  const { review, call, projectId, base, source, dir } = await fresh(t);
  const first = await review();
  assert.equal(first.status, "partial");
  assert.ok(first.nextCursor && first.total > 12);
  const ids = new Set<string>();
  let page = first;
  let late;
  for (;;) {
    assert.deepEqual(page.coverage, first.coverage);
    assert.deepEqual(page.limitations, first.limitations);
    assert.equal(page.frames.length, page.images.length);
    assert.ok(page.frames.length <= 12 && page.frames.length > 0);
    for (const [index, frame] of page.frames.entries()) {
      assert.equal(frame.id, frame.measurement.frameId);
      assert.ok(frame.start >= frame.measurement.start && frame.end <= frame.measurement.end);
      assert.equal(frame.data, undefined);
      assert.equal(page.images[index].type, "image");
      assert.equal(Buffer.from(page.images[index].data, "base64").subarray(1, 4).toString(), "PNG");
      assert.ok(!ids.has(frame.id));
      ids.add(frame.id);
      if (Math.abs(frame.start * Number(page.timebase.value) / Number(page.timebase.timescale) - 59.8) < 0.001) {
        late = { pageId: page.pageId, sourceDigest: page.sourceDigest, frameId: frame.id, start: frame.start,
          end: frame.end, kind: "interpretation", label: "pour", confidence: 0.8 };
      }
    }
    if (!page.nextCursor) break;
    page = await review({ cursor: page.nextCursor });
  }
  assert.equal(ids.size, first.total);
  assert.ok(late);
  assert.equal((await review({ cursor: first.nextCursor })).frames[0].id, [...ids][12]);
  await assert.rejects(review({ cursor: first.nextCursor, targetSeconds: 30 }), /VISUAL_/);
  await assert.rejects(review({ expectedRevision: { ...base.expectedRevision, sequence: 100 } }), /VISUAL_STALE/);
  await assert.rejects(review({ observation: { ...late, end: late.end + 1 } }), /VISUAL_INVALID/);
  const planned = await review({ observation: late });
  assert.deepEqual(planned.missingActions, ["serve"]);
  assert.match(planned.nextAction, /contextReview.*missing/i);
  assert.equal(planned.shots[0].range.start, 59.8);
  assert.equal(planned.planDigest, undefined);
  assert.doesNotMatch(JSON.stringify(planned), /unrelated.mp4|guided-review-/);
  await assert.rejects(review({ observation: late }), /VISUAL_DUPLICATE/);
  const target = await review({ targetSeconds: 30.05 });
  assert.equal(target.targetSeconds, 30.05);
  assert.match(target.nextAction, /targetSeconds/);
  assert.equal(target.frames.length, 1);
  const frame = target.frames[0];
  assert.equal(frame.start * +target.timebase.value / +target.timebase.timescale, 30);
  const targetedObservation = {
    pageId: target.pageId, sourceDigest: target.sourceDigest, frameId: frame.id, start: frame.start, end: frame.end,
    kind: "interpretation", label: "serve", confidence: 0.6,
  };
  await assert.rejects(review({ observation: targetedObservation }), /VISUAL_STALE.*targetSeconds.*30.05/);
  const combined = await review({ targetSeconds: target.targetSeconds, observation: targetedObservation });
  assert.deepEqual(combined.shots.map((s: any) => s.observation.label), ["pour", "serve"]);
  assert.deepEqual(combined.missingActions, []);
  assert.ok(Math.abs(combined.reviewedDurationSeconds - 0.2) < 1e-9);
  assert.match(combined.warnings.join(" "), /duration/i);
  const replanned = await review({ replan: true });
  assert.deepEqual(replanned.shots, combined.shots);
  await assert.rejects(call("headless.rough-cut.execute", { approved: true, planDigest: combined.reviewProposal }));
  assert.equal(replanned.next.tool, "headless.rough-cut.preview");
  const carried = await call(replanned.next.tool, replanned.next.arguments);
  assert.equal(carried.delivery.destination, "mp4-fcpxml");
  assert.equal(carried.delivery.outputs.mp4.path, join(dir, "cut.mp4"));
  assert.equal(carried.delivery.outputs.fcpxml.path, join(dir, "cut.fcpxml"));
  assert.equal(carried.plan.shots.length, 2);
  const preview = await call("headless.rough-cut.preview", { reviewProposal: replanned.reviewProposal,
    render: { outputPath: join(dir, "review.mp4"), format: "mp4", width: 96, height: 64, frameRate: { value: "10", timescale: "1" } } });
  assert.equal(preview.storyboard.samples.length, 2);
  assert.equal(preview.plan.shots[0].range.start, 59.8);
  const replay = await call("headless.rough-cut.preview", { projectId, sequenceId: preview.sequenceId,
    plan: preview.plan, render: preview.outputIntent.render });
  assert.deepEqual(replay.plan, preview.plan);
  assert.equal((await call("headless.rough-cut.execute", { planDigest: preview.planDigest, approved: false })).status, "cancelled");
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline.revision, base.expectedRevision);
  assert.ok(!(await readdir(dir)).includes("review.mp4"));
  await writeFile(source, "replacement");
  await assert.rejects(review({ cursor: first.nextCursor }), /MEDIA_CHANGED|VISUAL_STALE/);
});

test("local review never sends images or authorizes a claimed agent origin", async t => {
  const { review, dir } = await fresh(t, "local");
  const page = await review();
  assert.deepEqual(page.images, []);
  assert.equal(page.origin.kind, "local-review");
  assert.ok((await readFile(join(dir, "state", "visual-reviews", page.frames[0].localFile))).length > 50);
  await assert.rejects(review({ sharing: "agent" }));
  const plan = await review({ replan: true });
  assert.deepEqual(plan.shots, []);
  assert.deepEqual(plan.missingActions, ["pour", "serve"]);
  assert.ok(plan.nextAction);
  assert.equal(plan.reviewProposal, undefined);
});

test("frame pages pin sampling and expire without gaps, repeated extraction or native calls", async t => {
  const { FrameReviews } = await import("../../../apps/mcp-server/src/frame-review.js");
  const { HeadlessProjectService } = await import("@framekit/headless-application");
  const { visualObservationFixture } = await import("@framekit/testkit");
  const { visualFrameId } = await import("@framekit/runtime");
  const { projectId, dir, base } = await fresh(t);
  const projects = new HeadlessProjectService({ mediaProbe: new FfmpegMediaMetadataProbe(), directory: join(dir, "state", "projects") });
  const full = new FrameReviews(projects, { directory: dir, sharing: "agent",
    async discover(source) { return { ...visualObservationFixture(source.sourceDigest), limitations: [] }; } });
  const key = JSON.stringify([projectId, base.expectedRevision]);
  full["reviewed"].set(key, Array.from({ length: 128 }, (_, targetSeconds) => ({
    projectId, expectedRevision: base.expectedRevision, mediaId: "other", targetSeconds,
  })));
  await assert.rejects(full.review(projectId, { ...base, replan: true }, new AbortController().signal), /VISUAL_LIMIT/);
  const prior = structuredClone(full["reviewed"].get(key));
  await assert.rejects(full.review(projectId, { ...base, mediaId: "missing", scopeMediaIds: ["missing"], replan: true },
    new AbortController().signal), /VISUAL_UNAVAILABLE/);
  assert.deepEqual(full["reviewed"].get(key), prior);
  const scoped = await full.review(projectId, { ...base, scopeMediaIds: [base.mediaId], replan: true }, new AbortController().signal);
  assert.ok("shots" in scoped.metadata);
  assert.deepEqual(scoped.metadata.shots, []);
  assert.equal(full["reviewed"].get(key)?.length, 128);
  assert.deepEqual(full["reviewed"].get(key), prior);
  let now = Date.now();
  let version = 1;
  for (const count of [0, 1, 12, 13, 41]) {
    let calls = 0;
    const frames = new FrameReviews(projects, {
      directory: join(dir, "fake"), sharing: "agent", now: () => now, identity: async () => String(version),
      async discover(source, { signal }) {
        signal.throwIfAborted();
        calls++;
        const evidence = visualObservationFixture(source.sourceDigest);
        const { data, mimeType } = evidence.frames[0]!;
        evidence.frames = Array.from({ length: count }, (_, start) => {
          const bounds = { start, end: start + 1 };
          return { ...bounds, data, mimeType, id: visualFrameId(evidence.sourceDigest, bounds, Buffer.from(data, "base64")) };
        });
        evidence.intervals = evidence.frames.map(({ id, start, end }) => ({ ...evidence.intervals[0]!, frameId: id, start, end }));
        evidence.provider.maxFrames = 48;
        evidence.provider.version = String(version);
        evidence.coverage = { frames: count, ranges: count ? [{ start: 0, end: count }] : [] };
        if (!count) evidence.status = "unavailable";
        return { ...evidence, limitations: ["Test coverage only"] };
      },
    });
    const read = async (cursor?: string, signal = new AbortController().signal) =>
      (await frames.review(projectId, { ...base, cursor }, signal)).metadata;
    const ids = new Set<string>();
    let next: string | undefined;
    let first: string | undefined;
    do {
      const page = await read(next);
      assert.ok("frames" in page && page.frames);
      assert.equal(page.total, count);
      assert.equal(page.frames.length, Math.min(12, count - ids.size));
      for (const frame of page.frames) {
        assert.ok(!ids.has(frame.id));
        ids.add(frame.id);
      }
      next = "nextCursor" in page ? page.nextCursor : undefined;
      first ??= next;
    } while (next);
    assert.equal(ids.size, count);
    assert.equal(calls, 1);
    await assert.rejects(read(undefined, AbortSignal.abort()), { name: "AbortError" });
    for (const request of [{ indexOnly: true as const }, { positions: [{ targetSeconds: 0 }] }]) {
      await assert.rejects(frames.review(projectId, { ...base, ...request }, AbortSignal.abort()), { name: "AbortError" });
    }
    if (first) {
      version++;
      await assert.rejects(read(first), /VISUAL_STALE/);
      assert.equal(calls, 2);
      now += 900_000;
      await assert.rejects(read(first), /VISUAL_EXPIRED/);
    }
  }
});

test("timeouts cannot issue fabricated evidence or become cached successful coverage", async t => {
  const { FrameReviews } = await import("../../../apps/mcp-server/src/frame-review.js");
  const { HeadlessProjectService } = await import("@framekit/headless-application");
  const { projectId, dir, base } = await fresh(t);
  const projects = new HeadlessProjectService({ mediaProbe: new FfmpegMediaMetadataProbe(), directory: join(dir, "state", "projects") });
  let calls = 0;
  const frames = new FrameReviews(projects, { directory: dir, sharing: "agent",
    async discover() { calls++; throw new DOMException("private-path", "TimeoutError"); } });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(frames.review(projectId, base, new AbortController().signal),
      error => error instanceof Error && /^VISUAL_TIMEOUT:/.test(error.message) && !/private/.test(error.message));
  }
  assert.equal(calls, 2);
  const stopped = (await frames.review(projectId, { ...base, positions: [{ targetSeconds: 1 }, { targetSeconds: 2 }] },
    new AbortController().signal)).metadata;
  assert.equal(calls, 3);
  assert.ok("results" in stopped);
  assert.deepEqual(stopped.results.map(row => "reason" in row && row.reason), ["VISUAL_TIMEOUT", "VISUAL_LIMIT"]);
  assert.match(stopped.nextAction, /stop/i);
  const deadline = new DOMException("private-path", "TimeoutError");
  const wrapped = Object.assign(new Error("private-path", { cause: deadline }), { name: "AbortError" });
  const controller = new AbortController();
  let cancel = false;
  const slow = new FrameReviews(projects, { directory: dir, sharing: "agent",
    async discover() {
      if (cancel) controller.abort(new Error("client cancelled"));
      throw wrapped;
    } });
  const target = { projectId, ...base };
  const unavailable = await slow.discovery(target, controller.signal);
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.code, "VISUAL_TIMEOUT");
  assert.doesNotMatch(JSON.stringify(unavailable), /private-path/);
  await assert.rejects(slow.review(projectId, base, controller.signal), /VISUAL_TIMEOUT/);
  cancel = true;
  await assert.rejects(slow.discovery(target, controller.signal), /client cancelled/);
});

test("guided action coverage requires distinct exact visual labels even when speech matches", async t => {
  const { prepareGuidedCut } = await import("../../../apps/mcp-server/src/guided-rough-cut.js");
  const { HeadlessProjectService } = await import("@framekit/headless-application");
  const { source, dir } = await fresh(t);
  const projects = new HeadlessProjectService({ mediaProbe: new FfmpegMediaMetadataProbe(), directory: join(dir, "projects") });
  const runtime = {
    understandMediaInProject: async () => ({ analysis: [] }),
    planRoughCutInProject: async () => ({ shots: [
      { range: { start: 1, end: 2 }, visualEvidence: { label: " Stir " }, evidence: { transcript: "downpour pour" } },
      { range: { start: 3, end: 4 }, visualEvidence: { label: "pouring" } },
    ] }),
  } as unknown as Parameters<typeof prepareGuidedCut>[2];
  const result = await prepareGuidedCut({ name: "Coverage", brief: "pour", actions: ["pour", "STIR", "stir"],
    sources: [source], fps: 10, width: 96, height: 64, videoPath: join(dir, "out.mp4"), xmlPath: join(dir, "out.fcpxml") },
    projects, runtime, new AbortController().signal);
  assert.ok("missingActions" in result);
  assert.deepEqual(result.missingActions, ["pour", "stir"]);
});

test("repeated actions require distinct issued frames in requested order", async t => {
  const { review } = await fresh(t);
  const actions = ["open", "close", "open"];
  const page = await review({ actions });
  const submit = (index: number, label: string) => {
    const { id: frameId, start, end } = page.frames[index];
    return review({ actions, observation: { pageId: page.pageId, sourceDigest: page.sourceDigest,
      frameId, start, end, kind: "interpretation", label, confidence: 0.8 } });
  };
  await submit(0, "Open");
  const partial = await submit(1, "close");
  const complete = await submit(2, "open");
  assert.deepEqual(partial.missingActions, ["open"]);
  assert.deepEqual(complete.missingActions, []);
  assert.deepEqual(complete.shots.map((shot: any) => shot.observation.label), ["Open", "close", "open"]);
  assert.equal(new Set(complete.shots.map((shot: any) => shot.observation.frameId)).size, 3);
});

test("review cache expiry, eviction and restart explain lost evidence without transferring labels", async t => {
  const { FrameReviews } = await import("../../../apps/mcp-server/src/frame-review.js");
  const { HeadlessProjectService } = await import("@framekit/headless-application");
  const { visualObservationFixture } = await import("@framekit/testkit");
  const { projectId, dir, base } = await fresh(t);
  const projects = new HeadlessProjectService({ mediaProbe: new FfmpegMediaMetadataProbe(), directory: join(dir, "state", "projects") });
  let now = Date.now();
  let policy = "local-visual-v2";
  let calls = 0;
  const open = (folder = "reviews") => new FrameReviews(projects, {
    directory: join(dir, folder), sharing: "agent", now: () => now,
    async discover(source) {
      calls++;
      const evidence = visualObservationFixture(source.sourceDigest);
      evidence.provider.policy = policy;
      return { ...evidence, limitations: [] };
    },
  });
  for (const scoped of [false, true]) {
    const server = open(scoped ? "scoped" : "shared");
    const signal = new AbortController().signal;
    const request = { ...base, targetSeconds: scoped ? 2 : 3, ...(scoped ? { scopeMediaIds: [base.mediaId] } : {}) };
    const issued = (await server.review(projectId, request, signal)).metadata;
    assert.ok("pageId" in issued);
    const { id: frameId, start, end } = issued.frames[0]!;
    const observation = { pageId: issued.pageId, sourceDigest: issued.sourceDigest, frameId, start, end,
      kind: "unknown" as const, confidence: null };
    const original = server["plan"];
    server["plan"] = async () => { throw new Error("transient planning failure"); };
    await assert.rejects(server.review(projectId, { ...request, observation }, signal), /transient planning failure/);
    server["plan"] = original;
    const retry = (await server.review(projectId, { ...request, targetSeconds: undefined, replan: true }, signal)).metadata;
    assert.ok("observations" in retry && retry.observations.some(item => item.frameId === frameId));
    if (scoped) assert.equal(server["reviewed"].size, 0);
  }
  calls = 0;
  const host = open();
  const signal = new AbortController().signal;
  const page = (await host.review(projectId, base, signal)).metadata;
  assert.ok("pageId" in page);
  const { id: frameId, start, end } = page.frames[0]!;
  const observation = { pageId: page.pageId, sourceDigest: page.sourceDigest, frameId, start, end,
    kind: "interpretation" as const, label: "pour", confidence: 0.8 };
  policy = "local-visual-v1";
  const pinned = (await host.review(projectId, { ...base, observation }, signal)).metadata;
  assert.ok("shots" in pinned && pinned.shots.length === 1);
  assert.equal(calls, 1);
  const replan = async (server: InstanceType<typeof FrameReviews>) => {
    const result = (await server.review(projectId, { ...base, replan: true }, signal)).metadata;
    assert.ok("shots" in result);
    return result;
  };
  const check = async (server: InstanceType<typeof FrameReviews>) => {
    const result = await replan(server);
    assert.equal(result.shots.length, 0);
    assert.equal(result.reviewProposal, undefined);
    assert.match(result.nextAction, /evidence changed.*fresh page/i);
    assert.doesNotMatch(JSON.stringify(result), /guided-review-|unrelated.mp4|base64/);
  };
  await check(open());
  for (let targetSeconds = 0; targetSeconds < 50; targetSeconds += 0.5) {
    await host.evidence({ projectId, ...base, targetSeconds }, signal);
  }
  await check(host);
  policy = "local-visual-v2";
  now += 900_000;
  assert.equal((await replan(host)).shots.length, 1);
  policy = "local-visual-v1";
  now += 900_000;
  await check(host);
});

test("FFmpeg scout failure and recovery retain mixed-case review history", async t => {
  const { discoverSourceIntervals } = await import("../../../adapters/headless/typescript/src/index.js");
  const { FrameReviews, registeredVideo } = await import("../../../apps/mcp-server/src/frame-review.js");
  const { HeadlessProjectService } = await import("@framekit/headless-application");
  const { projectId, dir, base } = await fresh(t);
  const projects = new HeadlessProjectService({ mediaProbe: new FfmpegMediaMetadataProbe(), directory: join(dir, "state", "projects") });
  const signal = new AbortController().signal;
  const source = await registeredVideo(projects, { projectId, ...base }, signal);
  const ffmpegPath = join(dir, "fail-scout");
  await writeFile(ffmpegPath, `#!/bin/sh
case " $* " in *" rawvideo "*) exit 1;; esac
exec "${process.env.FFMPEG_BIN || "ffmpeg"}" "$@"
`, { mode: 0o700 });
  const adaptive = await discoverSourceIntervals(source, { visualCommand: "" });
  const fallback = await discoverSourceIntervals(source, { visualCommand: "", ffmpegPath });
  assert.equal(adaptive.provider.policy, "local-visual-v2");
  assert.equal(fallback.provider.policy, "local-visual-v1");
  assert.notDeepEqual(adaptive.coverage, fallback.coverage);
  for (const [original, replacement] of [[adaptive, fallback], [fallback, adaptive]] as const) {
    const open = (evidence: typeof adaptive) => new FrameReviews(projects, {
      directory: join(dir, original.provider.policy), sharing: "agent", discover: async () => evidence,
    });
    const page = (await open(original).review(projectId, base, signal)).metadata;
    assert.ok("pageId" in page);
    const { id: frameId, start, end } = page.frames[0]!;
    const observation = { pageId: page.pageId, sourceDigest: page.sourceDigest, frameId, start, end,
      kind: "interpretation" as const, label: "Pour", confidence: 0.8 };
    await assert.rejects(open(replacement).review(projectId, { ...base, observation }, signal), /VISUAL_STALE/);
    const accepted = (await open(original).review(projectId, { ...base, observation }, signal)).metadata;
    assert.ok("shots" in accepted && accepted.shots[0]?.observation.label === "Pour");
    const changed = (await open(replacement).review(projectId, { ...base, replan: true }, signal)).metadata;
    assert.ok("shots" in changed && !changed.shots.length);
    assert.match(changed.nextAction, /evidence changed.*fresh page/i);
    const restored = (await open(original).review(projectId, { ...base, replan: true }, signal)).metadata;
    assert.ok("shots" in restored);
    assert.deepEqual(restored.shots, accepted.shots);
  }
});

test("guided delivery freezes preferences and separates MP4, manual and automatic approval", async t => {
  const { call, source, dir } = await fresh(t);
  const select = (destination: string) => call("connection.delivery", { action: "change", destination, remember: true });
  const start = (name: string, extra = {}) => call("headless.rough-cut.preview", { guided: {
    name, brief: "pour", sources: [source], fps: 10, width: 96, height: 64,
    videoPath: join(dir, name + ".mp4"), ...extra,
  } });
  const finish = (review: any, approved = true) => call(review.next.tool, { ...review.next.arguments, approved });
  await select("final-cut");
  const missing = await start("missing", { sources: [join(dir, "absent.mov")] });
  assert.equal(missing.delivery.destination, "final-cut");
  assert.equal(missing.next.action, "provide-destination");
  assert.equal(missing.projectId, undefined);
  const targetLibraryPath = join(dir, "Morning.fcpbundle");
  const target = { targetLibraryPath, eventName: "Morning Ritual", xmlPath: join(dir, "native.fcpxml") };
  const native = await start("First Light", target);
  assert.equal(native.delivery.origin, "saved");
  assert.equal(native.delivery.lastVerifiedStage, "preview");
  assert.equal(native.delivery.activate, true);
  assert.equal(native.delivery.verify, true);
  assert.equal(native.delivery.eventName, target.eventName);
  assert.equal(native.delivery.projectName, native.fcpxml.destination.projectName);
  assert.equal(native.outputIntent.delivery.targetLibraryPath, targetLibraryPath);
  await select("mp4");
  const cancelled = await finish(native, false);
  assert.equal(cancelled.delivery.destination, "final-cut");
  assert.equal(cancelled.delivery.lastVerifiedStage, "preview");
  assert.equal(cancelled.delivery.state, "cancelled");
  assert.equal(cancelled.delivery.nextAction, undefined);
  assert.equal(cancelled.delivery.nativeVerified, false);
  assert.equal(cancelled.next, null);
  assert.equal(cancelled.delivery.planDigest, native.planDigest);
  assert.equal(cancelled.delivery.targetLibraryPath, targetLibraryPath);
  await assert.rejects(finish(native), /GUIDED_REVIEW_UNAVAILABLE/);
  assert.ok(!(await readdir(dir)).some(file => ["First Light.mp4", "native.fcpxml", "Morning.fcpbundle"].includes(file)));
  assert.equal(cancelled.status, "cancelled");
  const video = await start("only");
  assert.equal(video.delivery.destination, "mp4");
  assert.equal(video.delivery.activate, false);
  await select("final-cut");
  const local = await finish(video);
  assert.equal(local.delivery.lastVerifiedStage, "mp4");
  assert.equal(local.delivery.destination, "mp4");
  assert.equal(local.fcpxmlArtifact.status, "not-requested");
  assert.equal(local.next, null);
  assert.match(local.delivery.outputs.mp4.digest, /^[a-f0-9]{64}$/);
  const manual = await start("assisted", { ...target, assistance: "manual" });
  assert.equal(manual.delivery.activate, false);
  const result = await finish(manual);
  assert.equal(result.delivery.lastVerifiedStage, "package-ready");
  assert.equal(result.delivery.destination, "final-cut");
  assert.equal(result.delivery.nativeVerified, false);
  assert.equal(result.delivery.mode, "manual");
  assert.equal(result.delivery.outputs.fcpxml.digest, result.fcpxmlArtifact.digest);
  assert.equal(result.next.action, "manual-handoff");
  assert.equal(result.next.tool, undefined);
  const declined = await start("declined", { ...target, xmlPath: join(dir, "declined.fcpxml"), assistance: "declined" });
  const blocked = await finish(declined);
  assert.equal(blocked.delivery.lastVerifiedStage, "mp4-fcpxml");
  assert.equal(blocked.delivery.nativeVerified, false);
  assert.equal(blocked.delivery.state, "blocked");
  assert.equal(blocked.delivery.mode, "automatic");
  assert.notEqual(blocked.next.action, "manual-handoff");
  assert.ok(blocked.next.instruction);
  assert.equal(blocked.delivery.readinessCheck.tool, "connection.status");
  assert.deepEqual(blocked.delivery.readinessCheck.arguments, { operation: "createFreshProject", targetLibraryPath });
  assert.match(blocked.delivery.readinessCheck.instruction, /approval/);
  assert.equal(blocked.delivery.readinessCheck.arguments.confirmLaunch, undefined);
});

test("opening timeout cannot establish import into a conflicting Save destination", async () => {
  const { publishProgress } = await import("../../../apps/mcp-server/src/guided-rough-cut.js");
  const status = (path: string) => publishProgress({
    jobId: "one", sourceTransactionId: "headless-rough-cut:one", state: "verification-pending",
    nextAction: "confirm-verification", targetLibraryPath: "/fresh.fcpbundle",
    handoff: { automaticOpening: true, newLibrary: { path } }, delivery: { status: "dispatched" },
    error: { code: "FINAL_CUT_PUBLISH_OPEN_TIMEOUT" }, sourcePath: "cut.fcpxml", artifactDigest: "a".repeat(64),
  } as any, "one") as any;
  const conflict = status("/other.fcpbundle");
  assert.equal(conflict.deliveryProgress.lastVerifiedStage, "mp4-fcpxml");
  assert.equal(conflict.nextAction, "inspect");
  assert.equal(conflict.nativeVerified, false);
  assert.equal(status("/fresh.fcpbundle").deliveryProgress.lastVerifiedStage, "import-observed");
});

test("delivery stages distinguish dispatch, observed import, opening and matching readback", async () => {
  const { publishProgress } = await import("../../../apps/mcp-server/src/guided-rough-cut.js");
  const job = { jobId: "one", sourceTransactionId: "headless-rough-cut:one", state: "verification-pending",
    nextAction: "confirm-verification", handoff: { automaticOpening: true }, targetLibraryPath: "fresh.fcpbundle",
    sourcePath: "cut.fcpxml", artifactDigest: "a".repeat(64) };
  const status = (extra: object) => publishProgress({ ...job, ...extra } as any, "one") as any;
  const dispatch = { delivery: { status: "dispatched" } };
  const observedTarget = { libraryPath: job.targetLibraryPath, libraryId: "l", eventId: "e", projectId: "p", sequenceId: "s" };
  for (const extra of [{}, dispatch, { dispatchError: { code: "unknown" } }]) {
    const result = status(extra);
    assert.equal(result.deliveryProgress.lastVerifiedStage, "mp4-fcpxml");
    assert.equal(result.deliveryProgress.nativeVerified, false);
    assert.notEqual(result.next?.tool, "artifact.publish.execute");
  }
  const imported = status({ ...dispatch, error: { code: "FINAL_CUT_PUBLISH_OPEN_TIMEOUT" } });
  assert.equal(imported.deliveryProgress.lastVerifiedStage, "import-observed");
  for (const extra of [{ observedTarget }, { ...dispatch, observedTarget, error: { code: "PUBLISH_OBSERVED_TARGET_CHANGED" } },
    { ...dispatch, handoff: { automaticOpening: true, newLibrary: { path: "/other.fcpbundle" } },
      observedTarget: { ...observedTarget, libraryPath: "/other.fcpbundle" } },
    { ...dispatch, handoff: { automaticOpening: true, newLibrary: { path: "/other.fcpbundle" } }, observedTarget },
    { ...dispatch, observedTarget: { ...observedTarget, projectId: " " } }]) {
    const unverified = status(extra);
    assert.equal(unverified.deliveryProgress.lastVerifiedStage, "mp4-fcpxml");
    assert.notEqual(unverified.handoffEvidence.open, "observed");
    assert.equal(unverified.deliveryProgress.state, "blocked");
    assert.equal(unverified.nextAction, "inspect");
    assert.notEqual(unverified.next.tool, "artifact.publish.execute");
  }
  const url = status({ ...dispatch, targetLibraryPath: "/fresh.fcpbundle",
    observedTarget: { ...observedTarget, libraryPath: "file:///fresh.fcpbundle" } });
  assert.equal(url.deliveryProgress.lastVerifiedStage, "project-opened");
  const opened = status({ ...dispatch, observedTarget });
  assert.equal(opened.deliveryProgress.lastVerifiedStage, "project-opened");
  assert.equal(opened.deliveryProgress.nativeVerified, false);
  assert.equal(opened.next.arguments.jobId, "one");
  assert.equal(opened.nextAction, "confirm-verification");
  assert.equal(opened.next.tool, "artifact.publish.execute");
  assert.throws(() => status({ ...dispatch, state: "verified", result: { verified: true } }), /PROOF_INVALID/);
});

for (const count of [1, 12, 13, 478, 480]) {
  test(`compact review returns ${count} unique candidates within two calls`, async t => {
    const { review } = await fresh(t, "agent", false, "pour", count);
    const started = performance.now();
    const ids = new Set<string>();
    let cursor, calls = 0, bytes = 0;
    do {
      const { images, ...page } = await review({ indexOnly: true, cursor });
      const size = Buffer.byteLength(JSON.stringify(page));
      bytes += size;
      assert.ok(size <= 131072);
      assert.deepEqual(images, []);
      if (count === 478 && calls === 0) {
        const result = await review({ positions: [{ indexId: page.indexId, candidateId: page.candidates[0].id }] });
        assert.equal(result.images.length, 1);
        t.diagnostic(`478 first image after ${performance.now() - started} ms`);
      }
      assert.equal(page.total, count);
      assert.equal(page.offset, ids.size);
      assert.equal(page.coverage.frames, count);
      for (const candidate of page.candidates) {
        assert.ok(!ids.has(candidate.id));
        assert.equal(candidate.data, undefined);
        assert.ok(candidate.start < candidate.end);
        ids.add(candidate.id);
      }
      assert.ok(++calls <= 2);
      cursor = page.nextCursor;
      if (cursor) {
        await assert.rejects(review({ cursor, indexOnly: true, actions: ["changed"] }), /VISUAL_STALE/);
        await assert.rejects(review({ cursor }), /VISUAL_STALE/);
      }
    } while (cursor);
    assert.equal(ids.size, count);
    t.diagnostic(JSON.stringify({ count, calls, bytes }));
  });
}

test("direct review preserves mixed seek order, original parameters and partial results", async t => {
  const { review, source } = await fresh(t);
  const start = performance.now();
  const index = await review({ indexOnly: true });
  const candidate = (i: number) => ({ candidateId: index.candidates.at(i).id, indexId: index.indexId });
  const positions = [candidate(-1), { targetSeconds: 1.25 }, { targetSeconds: 1000 }, candidate(0)];
  const result = await review({ positions });
  t.diagnostic(`first images after ${performance.now() - start} ms`);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.results.map((item: any) => item.seek), positions);
  assert.deepEqual(result.results.map((item: any) => item.imageIndex), [0, 1, undefined, 2]);
  assert.equal(result.results[0].id, candidate(-1).candidateId);
  assert.equal(result.results[3].id, candidate(0).candidateId);
  assert.equal(result.results[1].resolvedSeconds, 1.2);
  assert.equal(result.results[2].reason, "INVALID_TARGET");
  assert.equal(result.sourceDigest, index.sourceDigest);
  assert.equal(result.images.length, 3);
  assert.ok(result.images.every((image: any) => image.type === "image" && image.data.startsWith("iVBOR")));
  await assert.rejects(review({ positions: [{ ...candidate(0), indexId: "0".repeat(64) }] }), /VISUAL_STALE/);
  await assert.rejects(review({ positions: Array(13).fill(candidate(0)) }), /INPUT_INVALID.*positions/);
  const replay = await review({ positions: [result.results[1].seek] });
  assert.equal(replay.results[0].id, result.results[1].id);
  const { id: frameId, pageId, start: firstTick, end } = result.results[0];
  const plan = await review({ observation: { kind: "unknown", confidence: null, frameId, pageId,
    start: firstTick, end, sourceDigest: result.sourceDigest } });
  assert.equal(plan.observations[0].frameId, frameId);
  const unsupported = await review({ positions: [candidate(0)], supportsImages: false });
  assert.equal(unsupported.delivery, "vision-unsupported");
  assert.deepEqual(unsupported.images, []);
  assert.ok(unsupported.results[0].localFile);
  await writeFile(source, "replaced");
  await assert.rejects(review({ positions }), /changed|STALE|mismatch/i);
});

test("direct local review withholds MCP images and returns readable files", async t => {
  const { review, dir } = await fresh(t, "local-review");
  const result = await review({ positions: [{ targetSeconds: 0 }] });
  assert.deepEqual(result.images, []);
  assert.equal(result.sharing, "local-review");
  assert.equal(result.delivery, "policy-denied");
  assert.equal(result.results[0].imageIndex, undefined);
  assert.ok((await readFile(join(dir, "state", "visual-reviews", result.results[0].localFile))).length);
});

test("compact review reports zero usable frames without inventing coverage", async t => {
  const { review } = await fresh(t, "agent", false, "pour", 0);
  const index = await review({ indexOnly: true });
  assert.equal(index.status, "unavailable");
  assert.equal(index.total, 0);
  assert.deepEqual(index.candidates, []);
  assert.equal(index.nextCursor, undefined);
  assert.deepEqual(index.coverage, { frames: 0, ranges: [] });
  const result = await review({ positions: [{ targetSeconds: 0 }] });
  assert.equal(result.status, "unavailable");
  assert.equal(result.results[0].reason, "VISUAL_UNAVAILABLE");
  assert.deepEqual(result.images, []);
});

test("direct VFR review uses first-video ticks at nonzero origin", async t => {
  const { review } = await fresh(t, "agent", false, "pour", "vfr");
  const positions = [{ targetSeconds: 1.35 }, { targetSeconds: 0.05 }];
  const result = await review({ positions });
  assert.equal(result.images.length, 2);
  assert.deepEqual(result.results.map((item: any) => item.resolvedSeconds), [1.2, 0]);
  assert.equal(result.results[0].containerStartMicros, 1900000);
  assert.ok(result.results[0].startPts > 0);
  assert.deepEqual(result.results.map((item: any) => item.seek), positions);
});

test("oversized footage paginates all sampled candidates and retains coverage gaps", async t => {
  const { review } = await fresh(t, "agent", false, "pour", 700);
  const first = await review({ indexOnly: true });
  assert.equal(first.status, "partial");
  assert.ok(first.coverage.frames <= 480 && first.nextCursor);
  const second = await review({ indexOnly: true, cursor: first.nextCursor });
  assert.equal(second.nextCursor, undefined);
  assert.deepEqual(second.coverage, first.coverage);
  assert.equal(second.indexId, first.indexId);
  const ids = [...first.candidates, ...second.candidates].map(item => item.id);
  assert.equal(ids.length, first.total);
  assert.equal(new Set(ids).size, first.total);
});

test("batch discovery separates submission, replay and image retrieval", async t => {
  const { client, review, base, projectId } = await fresh(t);
  const schema = (await client.listTools()).tools.find(tool => tool.name === "rough-cut.plan")!.inputSchema;
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
  const valid = (fields: Record<string, unknown>) => validate({ projectId, frameReview: { ...base, ...fields } });
  const digest = "a".repeat(64);
  const batchId = "sha256:" + digest;
  const observations = [{ pageId: batchId, frameId: batchId, sourceDigest: digest,
    start: 0, end: 1, kind: "unknown", confidence: null }];
  assert.ok(valid({ observations, maxShots: 1 }));
  assert.ok(valid({ batchId, replan: true, maxShots: 1 }));
  assert.ok(valid({ replan: true }));
  for (const fields of [{ positions: [{ targetSeconds: 0 }, { targetSeconds: 0 }] }, { batchId }, { maxShots: 1 }, { observations, replan: true },
    { observations, batchId }, { observations, indexOnly: true }, { observations, targetSeconds: 0 },
    { observations, positions: [{ targetSeconds: 0 }] }, { batchId, replan: true, targetSeconds: 0 },
    { observations, observation: observations[0] }, { observations, cursor: crypto.randomUUID() }]) {
    assert.equal(valid(fields), false, Object.keys(fields).join(", "));
    await assert.rejects(review(fields), /INPUT_INVALID/);
  }
});

test("batch seek correction keeps validation attempts separate from bound selections", async t => {
  const { review, client, projectId, base } = await fresh(t);
  const actions = ["start", "grind", "pour", "serve", "finish"];
  const positions = actions.map((_, index) => ({ targetSeconds: index * 10 + 0.05 }));
  const { results, nextAction } = await review({ positions, actions });
  const observations = actions.map((label, index) => ({
    ...results[index].observationFields, kind: "interpretation", label, confidence: 0.9,
  }));
  const submit = async (extra: object) => {
    const args = { projectId, frameReview: { ...base, actions, observations, ...extra } };
    const name = "rough-cut.plan";
    const r = await client.callTool({ name, arguments: args });
    return { name, args, r, data: JSON.parse((r.content as { text: string }[])[0]!.text) };
  };
  const failed = await submit({ targetSeconds: positions[0]!.targetSeconds });
  assert.equal(failed.r.isError, true);
  assert.equal(failed.data.code, "INPUT_INVALID");
  assert.equal(failed.data.batchId, undefined);
  assert.equal(failed.data.observationTrace.length, 5);
  const ids = new Set<string>();
  for (const row of failed.data.observationTrace) {
    assert.match(row.id, /^sha256:[a-f0-9]{64}$/);
    ids.add(row.id);
    assert.deepEqual(row, { id: row.id, origin: "validation", disposition: "unresolved",
      reason: "INPUT_INVALID", source: { status: "missing" } });
  }
  assert.equal(ids.size, 5);
  const corrected = await submit({});
  assert.ok(!corrected.r.isError);
  assert.equal(corrected.data.observationTrace.length, 5);
  for (const [index, row] of corrected.data.observationTrace.entries()) {
    ids.add(row.id);
    assert.equal(row.origin, "planner");
    assert.equal(row.disposition, "selected");
    assert.equal(row.source.frameId, observations[index].frameId);
    assert.equal(corrected.data.decisions[index].targetSeconds, positions[index]!.targetSeconds);
  }
  assert.equal(ids.size, 10);
  const { auditObservationTrace } = await import(resolve("scripts/benchmarks/ai-editing/observation-trace.mjs"));
  assert.deepEqual(auditObservationTrace([failed, corrected]), { explained: 5, submitted: 10, pass: false });
  const guidance = /observations\[\]\.targetSeconds.*omit frameReview\.targetSeconds/i;
  assert.match(failed.data.message, guidance);
  assert.match(nextAction, guidance);
  const tool = (await client.listTools()).tools.find(item => item.name === "rough-cut.plan")!;
  assert.match(tool.description!, guidance);
});

test("batch observations from index and exact seeks explain every decision without editing", async t => {
  const { review, call, base, projectId, source, dir, restart } = await fresh(t);
  const index = await review({ indexOnly: true });
  const positions = [{ candidateId: index.candidates[0].id, indexId: index.indexId },
    { targetSeconds: 30.05 }, { targetSeconds: 40.05 }];
  const { results, sourceDigest } = await review({ positions });
  const item = (i: number) => {
    const { pageId, id: frameId, start, end, seek } = results[i];
    return { pageId, frameId, start, end, sourceDigest, targetSeconds: seek.targetSeconds };
  };
  const pour = { ...item(0), kind: "interpretation", label: "pour", confidence: 0.75 };
  const serve = { ...item(1), kind: "interpretation", label: "serve", confidence: 0.9 };
  const unknown = { ...item(2), kind: "unknown", confidence: null };
  const observations = [pour, pour, { ...pour, label: "grind" }, { ...pour, mediaId: "other" },
    { ...serve, targetSeconds: 30 }, unknown, { ...serve, end: serve.end + 1 }, serve];
  const result = await review({ observations });
  assert.deepEqual(result.decisions.map((item: any) => item.decision), [
    "selected", "redundant", "contradiction", "wrong_media", "seek_mismatch", "insufficient_context", "invalid", "selected",
  ]);
  const trace = result.observationTrace;
  assert.deepEqual(trace.map((row: any) => row.id), result.decisions.map((row: any) => row.id));
  assert.deepEqual(trace.map((row: any) => row.reason), result.decisions.map((row: any) => row.decision));
  assert.deepEqual(trace.map((row: any) => row.disposition), [
    "selected", "rejected", "rejected", "rejected", "rejected", "unresolved", "rejected", "selected",
  ]);
  assert.deepEqual(trace.map((row: any) => row.source.status),
    ["bound", "bound", "missing", "missing", "missing", "bound", "missing", "bound"]);
  assert.deepEqual(trace.map((row: any) => row.shotOrder), [1, undefined, undefined, undefined, undefined, undefined, undefined, 2]);
  assert.deepEqual(result.decisions[7].relatedCandidateIds, [serve.frameId]);
  assert.equal(result.decisions[7].targetSeconds, 30.05);
  assert.equal(result.mediaId, base.mediaId);
  assert.equal(result.sourceDigest, sourceDigest);
  assert.equal(result.surroundingReview.find((row: any) => row.id === result.decisions[5].id).arguments.sourceMotion.centerSeconds, 40.05);
  assert.equal(result.surroundingReview.find((row: any) => row.id === result.decisions[7].id).arguments.sourceMotion.centerSeconds, 30.05);
  assert.equal(result.surroundingReview.length, 3);
  for (const followUp of result.surroundingReview) {
    const motion = await call(followUp.tool, followUp.arguments);
    assert.equal(motion.mediaId, base.mediaId);
    assert.deepEqual(motion.revision, base.expectedRevision);
    assert.ok(motion.samples.length > 0);
  }
  await assert.rejects(review({ observations: [{ ...pour, frameId: "not-an-issued-id" }] }), /INPUT_INVALID/);
  assert.equal(result.shots.length, 2);
  assert.ok(Math.abs(result.reviewedDurationSeconds - 0.2) < 1e-8);
  assert.deepEqual((await review({ observations })).decisions, result.decisions);
  await review({ targetSeconds: 12 });
  const resume = { replan: true, batchId: result.batchId };
  await restart();
  const resumed = await review(resume);
  assert.deepEqual(resumed.decisions, result.decisions);
  assert.equal((await review({ ...resume, maxShots: 1 })).decisions[7].decision, "budget");
  const none = await review({ ...resume, actions: ["grind"] });
  assert.equal(none.reviewProposal, undefined);
  assert.equal(none.decisions.length, 8);
  assert.equal(none.decisions[0].decision, "excluded");
  assert.equal(result.planDigest, undefined);
  assert.deepEqual(result.revision, base.expectedRevision);
  assert.doesNotMatch(JSON.stringify(result), /unrelated.mp4|guided-review-/);
  await assert.rejects(review({ observations, indexOnly: true }), /VISUAL_INVALID|INPUT_INVALID/);
  await assert.rejects(review({ observations, targetSeconds: 30.05 }), /VISUAL_INVALID|INPUT_INVALID/);
  await assert.rejects(review({ observations, cursor: index.nextCursor ?? "1c67b677-4658-4832-bf04-9d83871819fe" }), /INVALID/);
  await assert.rejects(review({ observations: Array(13).fill(pour) }), /INPUT_INVALID/);
  await assert.rejects(review({ observations: [{ ...pour, approved: true }] }), /INPUT_INVALID/);
  const render = { outputPath: join(dir, "batch.mp4"), format: "mp4", width: 96, height: 64,
    frameRate: { value: "10", timescale: "1" } };
  const preview = await call("headless.rough-cut.preview", { reviewProposal: resumed.reviewProposal, render });
  assert.deepEqual(preview.plan.observationDiagnostics.decisions, result.decisions);
  const replay = await call("headless.rough-cut.preview", { projectId, sequenceId: preview.sequenceId, plan: preview.plan, render });
  assert.deepEqual(replay.plan, preview.plan);
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline.revision, base.expectedRevision);
  assert.ok(!(await readdir(dir)).includes("batch.mp4"));
  await writeFile(source, "replacement");
  await assert.rejects(review(resume), /MEDIA_CHANGED|VISUAL_STALE/);
});

test("source motion follows moving footage without edits or automatic sharing", async t => {
  const { dir, projectId, base, call } = await fresh(t, "local-review");
  const open = () => call("headless.project.open", { projectId });
  const before = await open();
  const { mediaId, expectedRevision } = base;
  const sourceMotion = { mediaId, expectedRevision, centerSeconds: 59.8, radiusSeconds: 0.3 };
  const result = await call("rough-cut.plan", { projectId, sourceMotion });
  assert.equal(result.mediaId, mediaId);
  assert.deepEqual(result.revision, expectedRevision);
  assert.ok(result.sourceDigest);
  assert.equal(result.sequence, "sampled-stills");
  assert.match(result.nextAction, /frameReview.*positions.*12.*sourceMotion.*entire.*playback/);
  assert.equal(result.playback.status, "local");
  assert.deepEqual(result.images, []);
  assert.ok(result.samples.some((item: any) => item.side === "after"));
  for (const item of [...result.samples, result.playback]) {
    assert.ok((await readFile(join(dir, "state", "visual-reviews", item.localFile))).length);
  }
  assert.equal(result.planDigest, undefined);
  assert.deepEqual(await open(), before);
  await assert.rejects(call("rough-cut.plan", { projectId, sourceMotion: { ...sourceMotion,
    expectedRevision: { ...expectedRevision, sequence: expectedRevision.sequence + 1 } } }), /VISUAL_STALE/);
});

test("authorized motion follow-up returns PNGs in PTS order and rejects replaced media", async t => {
  const { projectId, base, call, source } = await fresh(t);
  const { mediaId, expectedRevision } = base;
  const read = (centerSeconds: number) => call("rough-cut.plan", { projectId,
    sourceMotion: { mediaId, expectedRevision, centerSeconds, radiusSeconds: 0.2 } });
  const first = await read(1);
  assert.equal(first.images.length, first.samples.length);
  assert.equal(first.images.length, 4);
  for (const [index, sample] of first.samples.entries()) {
    assert.equal(sample.imageIndex, index);
    assert.equal(first.images[index].type, "image");
    assert.equal(first.images[index].mimeType, "image/png");
    assert.equal(sample.localFile, undefined);
  }
  const followUp = await read(first.samples[1].seconds);
  assert.equal(followUp.samples[2].pts, first.samples[1].pts);
  assert.equal(followUp.images[2].data, first.images[1].data);
  await writeFile(source, "changed");
  await assert.rejects(read(1), /MEDIA_CHANGED/);
});

test("guided diagnostics survive full preview and revised cuts need fresh approval", async t => {
  const { preview, call, dir, source, client } = await fresh(t);
  const { projectId, sequenceId, plan } = preview;
  assert.ok(plan.diagnostics && plan.candidateDiagnostics);
  const request = { projectId, sequenceId, plan,
    render: { outputPath: join(dir, "review.mp4"), format: "mp4", width: 96, height: 64, frameRate: { value: "10", timescale: "1" } } };
  const replay = (fields: Record<string, unknown>) =>
    call("headless.rough-cut.preview", { ...request, plan: { ...plan, ...fields } });
  const tools = (await client.listTools()).tools;
  const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
  const sdk = new AjvJsonSchemaValidator();
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  for (const name of ["headless.rough-cut.preview", "headless.rough-cut.execute"]) {
    const schema = tools.find(tool => tool.name === name)!.inputSchema;
    const validate = validator.compile(schema);
    const input = name.endsWith("execute") ? { ...request, approved: false, planDigest: preview.planDigest } : request;
    assert.ok(validate(input), JSON.stringify(validate.errors));
    const validateSdk = sdk.getValidator(schema);
    const result = validateSdk(input);
    assert.ok(result.valid, result.errorMessage);
    for (const silentVisual of [[], ["forged"], ["visual", "visual"]]) {
      const invalid = { ...input, plan: { ...plan, diagnostics: { ...plan.diagnostics,
        requirements: { ...plan.diagnostics.requirements, silentVisual } } } };
      assert.equal(validateSdk(invalid).valid, false);
      assert.equal(validate(invalid), false);
      await assert.rejects(replay(invalid.plan), /INPUT_INVALID/);
    }
    assert.equal(validate({ ...input, plan: { ...plan, diagnostics: { ...plan.diagnostics, approved: true } } }), false);
  }
  const unchanged = await replay({});
  assert.deepEqual(unchanged.plan, plan);
  const shots = [{ ...plan.shots[0], range: { start: 3, end: 4 } }];
  const revised = await replay({ shots });
  assert.notEqual(revised.planDigest, unchanged.planDigest);
  await assert.rejects(call("headless.rough-cut.execute", { ...request, plan: revised.plan,
    approved: true, planDigest: unchanged.planDigest }), /MISMATCH/);
  await assert.rejects(replay({ approved: true }), /INPUT_INVALID/);
  await assert.rejects(replay({ diagnostics: { ...plan.diagnostics, approved: true } }), /INPUT_INVALID/);
  await assert.rejects(replay({ diagnostics: { ...plan.diagnostics, counts: { ...plan.diagnostics.counts, input: -1 } } }), /INPUT_INVALID/);
  await assert.rejects(replay({ revision: { ...plan.revision, id: "stale" } }), /REVISION|STALE/);
  await writeFile(source, "replaced");
  await assert.rejects(replay({}), /SOURCE|MEDIA/);
  assert.ok(!(await readdir(dir)).includes("review.mp4"));
});

test("guided status binds verified readback to the approved library and media", async () => {
  const { publishProgress } = await import("../../../apps/mcp-server/src/guided-rough-cut.js");
  const { FINAL_CUT_PUBLISH_READBACK_CHECKS } = await import("@framekit/final-cut");
  const digest = "a".repeat(64);
  const media = [{ source: "/clip.mov", sha256: digest }];
  const source = { sourceTransactionId: "headless-rough-cut:one", sourcePath: "/cut.fcpxml",
    sourceTarget: { kind: "artifact", artifactPath: "/cut.fcpxml" }, targetLibraryPath: "/fresh.fcpbundle" };
  const status = (libraryPath: string | undefined, digests = media, reviewedPath?: string) => {
    const createdTarget = { kind: "editor.project", libraryId: "l", eventId: "e", projectId: "p", sequenceId: "s", libraryPath };
    return publishProgress({ ...source, jobId: "one", state: "verified", createdTarget, nextAction: "none",
      ...(reviewedPath && { handoff: { automaticOpening: true, newLibrary: { path: reviewedPath } } }),
      result: { ...source, verified: true, createdTarget, sourceMediaIntegrity: { unchanged: true, digests },
        semanticReadback: { verified: true, expectedDigest: digest, observedDigest: digest, checked: FINAL_CUT_PUBLISH_READBACK_CHECKS } },
    } as any, "one", { sourceMediaDigests: media, delivery: { mode: "automatic", targetLibraryPath: source.targetLibraryPath } } as any);
  };
  assert.equal((status(source.targetLibraryPath) as any).nativeVerified, true);
  assert.throws(() => status("/other.fcpbundle", media, "/other.fcpbundle"), /PROOF_INVALID/);
  assert.throws(() => status(source.targetLibraryPath, media, "/other.fcpbundle"), /PROOF_INVALID/);
  assert.equal((status("file:///fresh.fcpbundle", media, source.targetLibraryPath) as any).nativeVerified, true);
  for (const path of [undefined, "", " ", "/other.fcpbundle"]) {
    assert.throws(() => status(path), /PROOF_INVALID/);
  }
  assert.throws(() => status(source.targetLibraryPath, []), /SOURCE_MEDIA_CHANGED/);
});

test("five-second policy selects supported takes and replays the complete plan", async t => {
  const { call, dir, source, projectId, preview, base } = await fresh(t, "agent", true, "pour", undefined, true);
  const policy = { targetSeconds: 5, maxShots: 1, excludedLabels: ["reset"], optionalActions: ["serve"] };
  const actions = ["serve", "pour", "reset"];
  const result = await call("rough-cut.plan", { projectId, visualReview: { mediaIds: [base.mediaId], actions, ...policy } });
  assert.deepEqual(result.policy, policy);
  assert.equal(result.durationMet, true);
  assert.deepEqual(result.excludedActions, ["reset"]);
  assert.deepEqual(result.missingActions, ["serve", "reset"]);
  assert.equal(result.plan.shots[0].range.start, 10);
  assert.equal(result.alternatives.length, 1);
  const render = { outputPath: join(dir, "again.mp4"), format: "mp4", width: 96, height: 64, frameRate: { value: "10", timescale: "1" } };
  const replay = await call("headless.rough-cut.preview", { projectId, sequenceId: preview.sequenceId, plan: result.plan, render });
  assert.deepEqual(replay.plan, result.plan);
  const guided = await call("headless.rough-cut.preview", { guided: { name: "Policy", brief: "pour", sources: [source],
    fps: 10, width: 96, height: 64, actions, ...policy, videoPath: join(dir, "other.mp4"), xmlPath: join(dir, "other.fcpxml") } });
  assert.deepEqual(guided.policy, policy);
  assert.equal(guided.plan.shots.length, 1);
  assert.equal(guided.plan.shots[0].range.start, 10);
  assert.equal(guided.durationMet, true);
});

test("sparse observations require independent playback confirmation for timing", async t => {
  const { call, review, base, projectId, dir, source } = await fresh(t);
  const policy = { targetSeconds: 5, maxShots: 1, optionalActions: ["serve"], excludedLabels: ["reset"] };
  const actions = ["serve", "pour", "reset"];
  const guided = await call("headless.rough-cut.preview", { guided: { name: "Sparse", brief: "pour", sources: [source],
    fps: 10, width: 96, height: 64, actions, ...policy, videoPath: join(dir, "other.mp4"), xmlPath: join(dir, "other.fcpxml") } });
  assert.equal(guided.durationMet, false);
  assert.equal(guided.plan.shots.length, 0);
  assert.deepEqual(guided.analysis[0].review.arguments.frameReview.policy, policy);
  const { results, sourceDigest } = await review({ positions: [1, 3, 5, 7].map(targetSeconds => ({ targetSeconds })) });
  const observations = results.map(({ pageId, id, start, end, seek }: any, index: number) => ({
    pageId, frameId: id, start, end, targetSeconds: seek.targetSeconds, sourceDigest,
    kind: "interpretation", label: ["serve", "pour", "reset", "pour"][index], confidence: 0.9,
  }));
  const sparse = await review({ observations, actions, policy });
  assert.deepEqual(sparse.decisions.map((row: any) => row.decision), ["budget", "selected", "excluded", "redundant"]);
  assert.ok(Math.abs(sparse.reviewedDurationSeconds - 0.1) < 1e-8);
  assert.equal(sparse.durationMet, false);
  assert.match(sparse.nextAction, /sourceMotion.*batchId.*timing/);
  assert.match(sparse.warnings.join(" "), /requested 5s/);
  assert.equal(sparse.surroundingReview[0].arguments.sourceMotion.radiusSeconds, 1);
  const motion = await call("rough-cut.plan", { projectId, sourceMotion: { mediaId: base.mediaId,
    expectedRevision: base.expectedRevision, centerSeconds: 7, radiusSeconds: 1 } });
  const resume = { actions, policy, batchId: sparse.batchId, replan: true };
  const timing = { playbackId: motion.playback.id, frameId: observations[3].frameId, confirmed: true };
  await assert.rejects(review({ ...resume, timing: [{ ...timing, frameId: observations[1].frameId }] }), /VISUAL_INVALID/);
  const timed = await review({ ...resume, timing: [timing] });
  assert.equal(timed.reviewedDurationSeconds, 2);
  assert.match(timed.nextAction, /duration.*alternatives/i);
  assert.equal(timed.durationMet, false);
  assert.equal(timed.decisions[3].decision, "selected");
  assert.equal(timed.shots[0].range.start, 6);
  assert.equal(timed.shots[0].range.end, 8);
  const render = { outputPath: join(dir, "timed.mp4"), format: "mp4", width: 96, height: 64, frameRate: { value: "10", timescale: "1" } };
  const preview = await call("headless.rough-cut.preview", { reviewProposal: timed.reviewProposal, render });
  const replay = await call("headless.rough-cut.preview", { projectId, sequenceId: preview.sequenceId, plan: preview.plan, render });
  assert.deepEqual(replay.plan, preview.plan);
});

test("motion requests budget remaining duration after confirmed playback", async t => {
  const { review, call, dir } = await fresh(t);
  const actions = ["pour", "serve"];
  const policy = { targetSeconds: 3 };
  const { results, sourceDigest } = await review({ positions: [{ targetSeconds: 3 }, { targetSeconds: 7.05 }] });
  const observations = results.map(({ pageId, id, start, end, seek }: any, index: number) => ({
    pageId, frameId: id, start, end, targetSeconds: seek.targetSeconds, sourceDigest,
    kind: "interpretation", label: actions[index], confidence: 0.9,
  }));
  const sparse = await review({ observations, actions, policy });
  assert.equal(sparse.durationMet, false);
  assert.deepEqual(sparse.surroundingReview.map((request: any) => request.arguments.sourceMotion.radiusSeconds), [0.75, 0.75]);
  const confirm = async (request: any, frameId: string, expectedFrames: number) => {
    const motion = await call(request.tool, request.arguments);
    const { stdout } = await promisify(execFile)("ffmpeg", ["-v", "error", "-i",
      join(dir, "state", "visual-reviews", motion.playback.localFile), "-vf", "scale=1:1",
      "-pix_fmt", "gray", "-f", "rawvideo", "-"], { encoding: "buffer" });
    assert.equal(stdout.length, expectedFrames);
    return { playbackId: motion.playback.id, frameId, confirmed: true };
  };
  assert.deepEqual(sparse.timingReview.requests.map((r: any) => r.frameId), observations.map((row: any) => row.frameId));
  assert.deepEqual(sparse.timingReview.requests.map((r: any) => r.arguments), sparse.surroundingReview.map((r: any) => r.arguments));
  assert.equal(sparse.timingReview.arguments.frameReview.batchId, sparse.batchId);
  assert.deepEqual(sparse.timingReview.arguments.frameReview.policy, policy);
  assert.equal(sparse.timingReview.arguments.frameReview.timing, undefined);
  assert.doesNotMatch(sparse.nextAction, /Preview reviewProposal/);
  // Simulate a reviewer narrowing the first interval to one second.
  const first = sparse.surroundingReview[0];
  first.arguments.sourceMotion.radiusSeconds = 0.5;
  const pour = await confirm(first, observations[0].frameId, 10);
  const partial = await call(sparse.timingReview.tool, { ...sparse.timingReview.arguments, frameReview: { ...sparse.timingReview.arguments.frameReview, timing: [pour] } });
  assert.equal(partial.durationMet, false);
  assert.equal(partial.surroundingReview.length, 1);
  assert.ok(Math.abs(partial.reviewedDurationSeconds - 1.1) < 1e-8);
  const next = partial.surroundingReview.find((row: any) => row.id === partial.decisions[1].id);
  assert.equal(next.arguments.sourceMotion.radiusSeconds, 1);
  assert.equal(next.arguments.sourceMotion.centerSeconds, 7);
  const serve = await confirm(next, observations[1].frameId, 20);
  const replay = partial.timingReview.arguments;
  assert.deepEqual(replay.frameReview.timing, [pour]);
  const timed = await call(partial.timingReview.tool, { ...replay, frameReview: {
    ...replay.frameReview, timing: [...replay.frameReview.timing, serve],
  } });
  assert.equal(timed.timingReview, undefined);
  assert.equal(timed.durationMet, true);
  assert.equal(timed.reviewedDurationSeconds, 3);
  assert.deepEqual(timed.surroundingReview, []);
  assert.deepEqual(timed.shots.map(({ range }: any) => [range.start, range.end]), [[2.5, 3.5], [6, 8]]);
});

for (const [rate, targetSeconds, expectedFrames, seek] of [
  ["30000/1001", 3, 58, 7.05], ["240", 3, 240, 7.05], ["10", 1.98, 20, 7.05],
  // Exactly two seconds in source ticks, despite rounding of the individual endpoints.
  ["10", 2, 20, 3.401], ["24", 2, 48, 73 / 24 + 0.001], ["30", 2, 60, 94 / 30 + 0.001],
] as const) {
  test(`motion budget fits decoded playback limits at ${rate} fps from ${seek}s`, async t => {
    const { call, dir } = await freshSession(t);
    const file = join(dir, "cadence.mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      `color=red:s=96x64:r=${rate}:d=9`, "-an", "-threads", "1", file]);
    const { projectId, analysis } = await call("headless.rough-cut.preview", { guided: {
      name: "Cadence", brief: "Hold red", actions: ["red"], sources: [file], fps: 10, width: 96, height: 64,
      targetSeconds, videoPath: join(dir, "cut.mp4"), xmlPath: join(dir, "cut.fcpxml"),
    } });
    const review = (fields: object) => call("rough-cut.plan", { projectId,
      frameReview: { ...analysis[0].review.arguments.frameReview, ...fields } });
    const { results: [frame], sourceDigest } = await review({ positions: [{ targetSeconds: seek }] });
    const sparse = await review({ observations: [{ sourceDigest, frameId: frame.id, pageId: frame.pageId,
      targetSeconds: frame.seek.targetSeconds, start: frame.start, end: frame.end,
      kind: "interpretation", label: "red", confidence: 0.9 }] });
    const [request] = sparse.surroundingReview;
    const motion = await call(request.tool, request.arguments);
    const { start, end } = motion.decoded;
    assert.ok(motion.playback.id, JSON.stringify({ rate, start, end, playback: motion.playback }));
    const [fps, denominator = 1] = rate.split("/").map(Number);
    const expectedSeconds = expectedFrames * denominator / fps!;
    const { stdout } = await promisify(execFile)("ffmpeg", ["-v", "error", "-i",
      join(dir, "state", "visual-reviews", motion.playback.localFile), "-vf", "scale=1:1",
      "-pix_fmt", "rgb24", "-fps_mode", "passthrough", "-f", "rawvideo", "-"], { encoding: "buffer" });
    assert.equal(stdout.length, expectedFrames * 3);
    for (let i = 0; i < stdout.length; i += 3) assert.ok(stdout[i]! > 200);
    const timed = await review({ batchId: sparse.batchId, replan: true,
      timing: [{ frameId: frame.id, playbackId: motion.playback.id, confirmed: true }] });
    const { durationTime } = timed.shots[0].range;
    assert.equal(BigInt(durationTime.value) * BigInt(fps!), BigInt(expectedFrames * denominator) * BigInt(durationTime.timescale));
    assert.ok(BigInt(durationTime.value) <= 2n * BigInt(durationTime.timescale));
    assert.ok(Math.abs(timed.reviewedDurationSeconds - expectedSeconds) < 1e-8);
    assert.equal(timed.durationMet, targetSeconds === expectedSeconds);
    if (rate === "10" && targetSeconds === 2) {
      const wider = await call(request.tool, { ...request.arguments,
        sourceMotion: { ...request.arguments.sourceMotion, centerSeconds: seek } });
      assert.deepEqual(wider.decoded, { start: 2.4, end: 4.5 });
      assert.equal(wider.playback.status, "unavailable");
      assert.equal(wider.playback.id, undefined);
    }
  });
}

test("timing discovery requires batch replay and one shot limit", async t => {
  const { client, review, base, projectId } = await fresh(t);
  const schema = (await client.listTools()).tools.find(tool => tool.name === "rough-cut.plan")!.inputSchema;
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
  const valid = (fields: Record<string, unknown>) => validate({ projectId, frameReview: { ...base, ...fields } });
  const batchId = "sha256:" + "a".repeat(64);
  const timing = [{ frameId: batchId, playbackId: crypto.randomUUID(), confirmed: true }];
  const policy = { targetSeconds: 5, maxShots: 2 };
  assert.ok(valid({ batchId, replan: true, timing, policy }));
  assert.ok(valid({ targetSeconds: 1, policy }));
  assert.ok(valid({ batchId, replan: true, maxShots: 2, policy: { targetSeconds: 5 } }));
  for (const fields of [{ timing }, { timing, replan: true }, { batchId, replan: true, maxShots: 1, policy }]) {
    assert.equal(valid(fields), false, Object.keys(fields).join(", "));
    await assert.rejects(review(fields), /INPUT_INVALID/);
  }
});

test("one compact index covers five registered sources with independent position bindings", async t => {
  const { source, dir, call, client } = await fresh(t, "agent", false, "pour", 50);
  const sources = [source];
  for (let i = 1; i < 5; i++) {
    const file = join(dir, i + ".mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-i", source, "-c", "copy", "-metadata", "title=" + i, file]);
    sources.push(file);
  }
  const { projectId, analysis, plan, compactReview } = await call("headless.rough-cut.preview", { guided: {
    name: "Five", brief: "pour", sources, fps: 10, width: 96, height: 64,
    videoPath: join(dir, "five.mp4"), xmlPath: join(dir, "five.fcpxml"),
  } });
  const ids = analysis.map((row: { review: { arguments: { frameReview: { mediaId: string } } } }) => row.review.arguments.frameReview.mediaId);
  assert.equal(new Set(ids).size, 5);
  const review = (input: Record<string, unknown>) => call("rough-cut.plan", { projectId,
    frameReview: { expectedRevision: plan.revision, actions: ["pour"], mediaId: ids[0], ...input } });
  const additionalMediaIds = ids.slice(1);
  const tool = (await client.listTools()).tools.find(item => item.name === "rough-cut.plan")!;
  const examples = tool.inputSchema.examples as { frameReview?: Record<string, unknown> }[];
  const grouped = examples.find(row => row.frameReview?.additionalMediaIds)?.frameReview;
  assert.ok(grouped?.indexOnly);
  assert.deepEqual([grouped.mediaId, grouped.additionalMediaIds], ["video-1", ["video-2"]]);
  await assert.rejects(call(tool.name, { projectId, frameReview: {
    expectedRevision: plan.revision, actions: ["pour"], mediaIds: ids,
  } }), /INPUT_INVALID.*mediaId.*additionalMediaIds.*indexOnly=true.*positions/);
  assert.deepEqual(compactReview.arguments, { projectId, frameReview: {
    expectedRevision: plan.revision, actions: ["pour"], mediaId: ids[0], additionalMediaIds, indexOnly: true,
  } });
  const registered = await call("rough-cut.plan", { projectId, visualReview: { mediaIds: ids, actions: ["pour"], maxShots: 2 } });
  assert.deepEqual(registered.compactReview.arguments.frameReview, {
    ...compactReview.arguments.frameReview, scopeMediaIds: ids, policy: { maxShots: 2 },
  });
  assert.deepEqual({ ...grouped, expectedRevision: plan.revision, actions: ["pour"], mediaId: ids[0], additionalMediaIds },
    compactReview.arguments.frameReview);
  const result = await call(compactReview.tool, compactReview.arguments);
  assert.deepEqual(result.images, []);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 128 * 1024);
  assert.deepEqual(result.sources.map((row: { mediaId: string }) => row.mediaId), ids);
  assert.deepEqual(result.sources.map((row: { candidates: unknown[] }) => row.candidates.length), [50, 50, 50, 50, 40]);
  assert.match(result.nextAction, /12 positions across sources.*scopeMediaIds/);
  const mixed = result.sources.map((row: any) => ({
    mediaId: row.mediaId, indexId: row.indexId, candidateId: row.candidates[0].id,
  })).reverse();
  const request = { scopeMediaIds: ids, positions: mixed };
  const frames = await review(request);
  assert.equal(frames.images.length, 5);
  assert.deepEqual(frames.results.map((row: any) => row.mediaId), [...ids].reverse());
  assert.deepEqual(frames.results.map((row: any) => row.imageIndex), [0, 1, 2, 3, 4]);
  assert.deepEqual(frames.results.map((row: any) => row.observationFields.sourceDigest),
    result.sources.map((row: any) => row.sourceDigest).reverse());
  assert.equal(frames.sourceDigest, undefined);
  const { mediaId: primary, ...implicit } = mixed.at(-1)!;
  assert.equal(primary, ids[0]);
  await assert.rejects(review({ ...request, positions: [implicit, mixed.at(-1)] }), /duplicate position/);
  await assert.rejects(review({ positions: mixed }), /scopeMediaIds/);
  await assert.rejects(review({ ...request, scopeMediaIds: ids.slice(0, 4) }), /scopeMediaIds/);
  await assert.rejects(review({ ...request, positions: [{ ...mixed[0], mediaId: ids[0] }] }), /VISUAL_STALE/);
  const cursor = result.nextCursor;
  await assert.rejects(review({ indexOnly: true, additionalMediaIds: [...additionalMediaIds].reverse(), cursor }), /VISUAL_STALE/);
  const tail = await review({ indexOnly: true, additionalMediaIds, cursor });
  assert.equal(tail.nextCursor, undefined);
  assert.equal(tail.sources.length, 1);
  const last = tail.sources[0];
  assert.equal(last.offset, 40);
  assert.equal(last.indexId, result.sources.at(-1).indexId);
  assert.equal(last.candidates.length, 10);
  const positions = [{ indexId: last.indexId, candidateId: last.candidates[0].id }];
  assert.equal((await review({ mediaId: last.mediaId, positions })).images.length, 1);
  await assert.rejects(review({ positions }), /VISUAL_STALE/);
  await assert.rejects(review({ additionalMediaIds }), /indexOnly/);
  await assert.rejects(review({ indexOnly: true, additionalMediaIds: ids }), /distinct/);
});

test("guided clients can follow the compact route without losing review context", async t => {
  const { client, preview, call } = await fresh(t);
  const plan = (await client.listTools()).tools.find(tool => tool.name === "rough-cut.plan")!;
  assert.match(plan.description!, /indexOnly.*positions.*observations/);
  assert.match(plan.description!, /single observation.*multiple sources/i);
  const { compactReview, review, nextAction } = preview.analysis[0];
  assert.match(nextAction, /indexOnly.*positions.*observations/);
  assert.deepEqual(compactReview.arguments, { ...review.arguments,
    frameReview: { ...review.arguments.frameReview, indexOnly: true } });
  const index = await call(compactReview.tool, compactReview.arguments);
  assert.match(index.nextAction, /12.*positions.*observations/);
  const images = await call(review.tool, { ...review.arguments, frameReview: { ...review.arguments.frameReview,
    positions: [{ indexId: index.indexId, candidateId: index.candidates[0].id }] } });
  assert.match(images.nextAction, /observations.*seek.targetSeconds/);
});

test("matching review retries reuse pages and continuations without merging distinct seeks", async t => {
  const { review } = await fresh(t, "agent", false, "pour", 480);
  const first = await review();
  const retry = await review();
  assert.equal(retry.pageId, first.pageId);
  assert.equal(retry.nextCursor, first.nextCursor);
  assert.match(retry.nextAction, /already.*nextCursor/i);
  const index = await review({ indexOnly: true });
  assert.equal((await review({ indexOnly: true })).nextCursor, index.nextCursor);
  const positions = [{ targetSeconds: 1.21 }, { targetSeconds: 1.25 }];
  const { results } = await review({ positions });
  assert.notEqual(results[0].pageId, results[1].pageId);
  assert.equal((await review({ positions })).results[1].pageId, results[1].pageId);
  assert.equal((await review({ targetSeconds: 1.25 })).pageId, results[1].pageId);
});

test("non-progress in a batch stops before repeated seeks", async t => {
  const { review } = await fresh(t);
  await assert.rejects(review({ positions: [{ targetSeconds: 1 }, { targetSeconds: 1 }] }), /duplicate.*remove/i);
  const result = await review({ positions: [{ targetSeconds: 1000 }] });
  assert.match(result.results[0].nextAction, /duration/);
  assert.match(result.nextAction, /stop/i);
});

test("recovery guidance distinguishes expired cursors and unsupported input", async t => {
  const { review } = await fresh(t, "agent", false, "pour", 0);
  await assert.rejects(review({ indexOnly: true, cursor: crypto.randomUUID() }), /VISUAL_EXPIRED.*omit cursor/);
  const unavailable = await review({ positions: [{ targetSeconds: 0 }] });
  assert.match(unavailable.results[0].nextAction, /FFmpeg.*video/);
});

test("single submission receipts survive scoped and targeted replanning", async t => {
  const { review, base, client, projectId } = await fresh(t);
  const scopeMediaIds = [base.mediaId];
  const ids = new Set<string>();
  for (const [i, decision] of ["selected", "excluded", "insufficient_context"].entries()) {
    const route = i === 0 ? {} : { scopeMediaIds, ...(i === 2 ? { targetSeconds: 30.05 } : {}) };
    const { pageId, sourceDigest, frames } = await review(route);
    const { id: frameId, start, end } = frames[i === 1 ? 1 : 0];
    const observation = { pageId, sourceDigest, frameId, start, end, ...(i === 2
      ? { kind: "unknown", confidence: null }
      : { kind: "interpretation", label: i ? "other" : "pour", confidence: 0.8 }) };
    if (!i) {
      const signal = AbortSignal.abort();
      await assert.rejects(client.callTool({ name: "rough-cut.plan", arguments: {
        projectId, frameReview: { ...base, observation },
      } }, undefined, { signal }), /abort/i);
      await assert.rejects(review({ observation, expectedRevision: { ...base.expectedRevision, sequence: 999 } }), /VISUAL_STALE/);
      await assert.rejects(review({ observation: { ...observation, sourceDigest: "0".repeat(64) } }), /VISUAL_STALE/);
    }
    const result = await review({ ...route, observation });
    assert.deepEqual(result.revision, base.expectedRevision);
    assert.equal(result.mediaId, base.mediaId);
    assert.equal(result.sourceDigest, sourceDigest);
    assert.equal(result.decisions.length, 1);
    const [row] = result.decisions;
    assert.match(row.id, /^sha256:[a-f0-9]{64}$/);
    ids.add(row.id);
    const [receipt] = result.observationTrace;
    assert.equal(receipt.id, row.id);
    assert.equal(receipt.origin, "planner");
    assert.equal(receipt.reason, decision);
    assert.deepEqual(receipt.source, { status: "bound", mediaId: base.mediaId, sourceDigest, frameId,
      start, end, timebase: result.observations.find((item: any) => item.frameId === frameId).timebase });
    assert.equal(row.frameId, frameId);
    assert.equal(row.validation, "accepted");
    assert.equal(row.decision, decision);
    assert.ok(row.nextAction.trim());
    assert.deepEqual(row.relatedCandidateIds, [frameId]);
    if (i === 2) {
      assert.equal(row.targetSeconds, 30.05);
      assert.equal(result.surroundingReview[0].id, row.id);
    }
    const replay = await review({ ...route, replan: true });
    assert.deepEqual(replay.decisions.find((item: any) => item.id === row.id), row);
    await assert.rejects(review({ ...route, observation }), /VISUAL_DUPLICATE/);
  }
  assert.equal(ids.size, 3);
});

test("108 batch submissions retain distinct ordered receipts across retries", async t => {
  const { review, base } = await fresh(t, "agent", false, "pour", 120);
  const ids = new Set<string>();
  let page = await review();
  assert.equal(page.decisions, undefined);
  for (let i = 0; i < 9; i++) {
    const { pageId, sourceDigest, frames } = page;
    const observations = frames.map(({ id: frameId, start, end }: any) => ({
      pageId, sourceDigest, frameId, start, end, kind: "unknown", confidence: null,
    }));
    assert.equal(observations.length, 12);
    const result = await review({ observations });
    assert.deepEqual(result.revision, base.expectedRevision);
    assert.equal(result.mediaId, base.mediaId);
    assert.equal(result.sourceDigest, sourceDigest);
    assert.equal(result.decisions.length, 12);
    for (const [index, row] of result.decisions.entries()) {
      assert.equal(row.frameId, observations[index].frameId);
      assert.equal(row.decision, "insufficient_context");
      assert.ok(row.nextAction.trim());
      ids.add(row.id);
    }
    if (!i) assert.deepEqual((await review({ observations })).decisions, result.decisions);
    if (i < 8) {
      assert.ok(page.nextCursor);
      page = await review({ cursor: page.nextCursor });
    }
  }
  assert.equal(ids.size, 108);
});

test("single receipts distinguish repeated action limits from spare takes", async t => {
  const { review } = await fresh(t);
  const { pageId, sourceDigest, frames } = await review();
  for (const { id: frameId, start, end } of frames.slice(0, 2)) {
    await review({ observation: { pageId, sourceDigest, frameId, start, end, kind: "interpretation",
      label: "pour", confidence: 0.8 } });
  }
  const outcomes = async (actions: string[]) => {
    const result = await review({ replan: true, actions, policy: { maxShots: 1 } });
    return result.decisions.map((row: any) => row.decision).sort();
  };
  assert.deepEqual(await outcomes(["pour"]), ["redundant", "selected"]);
  assert.deepEqual(await outcomes(["pour", "pour"]), ["budget", "selected"]);
});

for (const drift of [false, true]) test(drift ? "saved submission reports stale after evidence drift"
  : "same frame accepted from distinct samplings is redundant", async t => {
  const { FrameReviews } = await import("../../../apps/mcp-server/src/frame-review.js");
  const { HeadlessProjectService } = await import("@framekit/headless-application");
  const { visualObservationFixture } = await import("@framekit/testkit");
  const { projectId, dir, base } = await fresh(t);
  const projects = new HeadlessProjectService({ mediaProbe: new FfmpegMediaMetadataProbe(), directory: join(dir, "state", "projects") });
  let version = 1;
  const server = new FrameReviews(projects, {
    directory: join(dir, "reviews"), sharing: "agent", identity: async () => String(version),
    async discover(source, { targetSeconds }) {
      const evidence = visualObservationFixture(source.sourceDigest);
      evidence.provider.version = String(version) + "." + targetSeconds;
      return { ...evidence, limitations: [] };
    },
  });
  const signal = new AbortController().signal;
  const submit = async (targetSeconds: number) => {
    const request = { ...base, targetSeconds };
    const page = (await server.review(projectId, request, signal)).metadata;
    assert.ok("pageId" in page);
    const { id: frameId, start, end } = page.frames[0]!;
    if (drift) {
      const plan = server["plan"].bind(server);
      server["plan"] = (...args) => { version++; return plan(...args); };
    }
    const result = (await server.review(projectId, { ...request, observation: {
      pageId: page.pageId, sourceDigest: page.sourceDigest, frameId, start, end,
      kind: "interpretation", label: "pour", confidence: 0.8,
    } }, signal)).metadata;
    assert.ok("decisions" in result);
    assert.equal(result.decisions[0]!.validation, "accepted");
    if (drift) {
      assert.equal(result.shots.length, 0);
      assert.equal(result.observationTrace[0]!.source.status, "missing");
      assert.equal(result.observationTrace[0]!.disposition, "unresolved");
    }
    return result.decisions[0]!.decision;
  };
  if (drift) assert.equal(await submit(1), "stale");
  else {
    assert.equal(await submit(1), "selected");
    assert.equal(await submit(2), "redundant");
  }
});

for (const shuffled of [false, true]) test(`grounded first proposal on ${shuffled ? "shuffled" : "continuous"} footage`, async t => {
  const { call, dir } = await freshSession(t);
  // Public color events: two red pulses, a green hold and a forbidden blue tail.
  const sources: string[] = [];
  for (const colors of shuffled ? [["red", "blue"], ["red", "lime", "lime"]] : [["red", "lime", "lime", "red", "blue"]]) {
    const path = join(dir, `clip-${sources.length}.mp4`);
    await promisify(execFile)("ffmpeg", ["-v", "error", ...colors.flatMap(color =>
      ["-f", "lavfi", "-i", `color=${color}:s=96x64:r=10:d=1`]),
      "-filter_complex", `concat=n=${colors.length}:v=1:a=0`, "-threads", "1", path]);
    sources.push(path);
  }
  const actions = ["pulse", "hold", "pulse"];
  const first = await call("headless.rough-cut.preview", { guided: { name: "Signals", sources, actions,
    brief: "Pulse twice around a green hold", targetSeconds: 4, excludedLabels: ["blue"], fps: 10, width: 96, height: 64,
    videoPath: join(dir, "first.mp4"), xmlPath: join(dir, "first.fcpxml") } });
  assert.equal(first.verifiedContent, false);
  assert.deepEqual(first.plan.shots, []);
  const { projectId, analysis } = first;
  const { tool, arguments: discovery, instruction } = first.next;
  assert.equal(tool, "rough-cut.plan");
  assert.match(instruction, /positions.*scopeMediaIds/);
  const { scopeMediaIds, policy, actions: requested } = discovery.frameReview;
  assert.deepEqual(scopeMediaIds, analysis.map((item: any) => item.mediaId));
  assert.deepEqual(requested, actions);
  assert.equal(policy.targetSeconds, 4);
  const index = await call(tool, discovery);
  assert.deepEqual(shuffled ? index.sources.map((row: any) => row.mediaId) : [index.mediaId], scopeMediaIds);
  const review = (index: number, fields: object) => call("rough-cut.plan", { projectId,
    frameReview: { ...analysis[index].review.arguments.frameReview, scopeMediaIds, ...fields } });
  const timing: { frameId: string; playbackId: string; confirmed: true }[] = [];
  const stages = [first.plan.shots.length];
  for (const [source, center, label, channel] of [
    [shuffled ? 1 : 0, 0.5, "pulse", 0], [shuffled ? 1 : 0, 2, "hold", 1],
    [0, shuffled ? 0.5 : 3.5, "pulse", 0], [0, shuffled ? 1.5 : 4.5, "blue", 2],
  ] as const) {
    const page = await review(source, { targetSeconds: center });
    const { id: frameId, start, end } = page.frames[0];
    const result = await review(source, { targetSeconds: center, observation: { frameId, start, end,
      sourceDigest: page.sourceDigest, pageId: page.pageId, kind: "interpretation", label, confidence: 0.9 } });
    stages.push(result.shots.length);
    assert.equal(result.decisions[0].frameId, frameId);
    if (label === "blue") {
      assert.equal(result.decisions[0].decision, "excluded");
      continue;
    }
    const request = result.surroundingReview[0].arguments;
    const motion = await call("rough-cut.plan", { ...request, sourceMotion: {
      ...request.sourceMotion, radiusSeconds: label === "hold" ? 1 : 0.5,
    } });
    // The mock reviewer decodes every playback presentation before confirming.
    const { stdout } = await promisify(execFile)("ffmpeg", ["-v", "error", "-i", join(dir, "state", "visual-reviews", motion.playback.localFile),
      "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { encoding: "buffer" });
    assert.ok(stdout.length >= 3);
    for (let i = 0; i < stdout.length; i += 3) assert.ok(stdout[i + channel]! > 200);
    timing.push({ frameId, playbackId: motion.playback.id, confirmed: true });
  }
  const sparse = await review(0, { replan: true });
  t.diagnostic(JSON.stringify({ stages, stillSeconds: sparse.reviewedDurationSeconds, missing: sparse.missingActions }));
  assert.ok(sparse.reviewedDurationSeconds < 0.31);
  assert.match(sparse.nextAction, /sourceMotion.*scopeMediaIds.*timing/);
  assert.doesNotMatch(sparse.nextAction, /batchId/);
  const timed = await review(0, { replan: true, timing });
  assert.equal(timed.durationMet, true);
  assert.match(timed.nextAction, /order.*pacing.*brief.*reviewProposal.*approval/i);
  assert.doesNotMatch(timed.nextAction, /sourceMotion|contextReview/);
  const spans: { mediaId: string; start: number; end: number }[] = timed.shots.map((shot: any) => ({ mediaId: shot.observation.mediaId,
    start: shot.range.start, end: shot.range.end }));
  const contiguous: typeof spans = [];
  for (const span of spans) {
    const previous = contiguous.at(-1);
    if (previous && previous.mediaId === span.mediaId && previous.end === span.start) previous.end = span.end;
    else contiguous.push({ ...span });
  }
  t.diagnostic(JSON.stringify({ raw: spans.length, contiguous: contiguous.length, seconds: timed.reviewedDurationSeconds }));
  assert.deepEqual(contiguous, shuffled
    ? [{ mediaId: scopeMediaIds[1], start: 0, end: 3 }, { mediaId: scopeMediaIds[0], start: 0, end: 1 }]
    : [{ mediaId: scopeMediaIds[0], start: 0, end: 4 }]);
  assert.deepEqual(timed.shots.map((shot: any) => shot.observation.label), ["pulse", "hold", "pulse"]);
  assert.deepEqual(timed.shots.map((shot: any) => shot.range.end - shot.range.start), [1, 2, 1]);
  assert.deepEqual(timed.actionCoverage.map((row: any) => row.status), ["supported", "supported", "supported"]);
  const render = { outputPath: join(dir, "grounded.mp4"), format: "mp4", width: 96, height: 64, frameRate: { value: "10", timescale: "1" } };
  const preview = await call("headless.rough-cut.preview", { reviewProposal: timed.reviewProposal, render });
  assert.deepEqual(preview.plan.shots.map((shot: any) => shot.range), timed.shots.map((shot: any) => shot.range));
  for (const [index, shot] of preview.plan.shots.entries()) {
    const anchor = timed.shots[index].observation;
    assert.equal(shot.sourceIdentity.mediaId, anchor.mediaId);
    const unit = +anchor.timebase.value / +anchor.timebase.timescale;
    assert.ok(shot.range.start <= anchor.start * unit && shot.range.end >= anchor.end * unit);
  }
  assert.deepEqual(first.actionCoverage.map((row: any) => row.status), ["missing", "missing", "missing"]);
  assert.deepEqual(sparse.actionCoverage.map((row: any) => row.status), ["ambiguous", "ambiguous", "ambiguous"]);
  await assert.rejects(review(0, { replan: true, timing: [{ ...timing[0], playbackId: timing[1]!.playbackId }] }), /VISUAL_INVALID/);
});

test("missing actions request bounded review without recognizing excluded content", async t => {
  const { review, call } = await fresh(t);
  const page = await review();
  const { id: frameId, start, end } = page.frames[0];
  const result = await review({ actions: ["pour", "reset", "finish"], policy: { excludedLabels: ["reset"], targetSeconds: 3 },
    observations: [{ pageId: page.pageId, sourceDigest: page.sourceDigest, frameId, start, end,
      kind: "interpretation", label: "pour", confidence: 0.9 }] });
  assert.deepEqual(result.actionCoverage.map((row: any) => row.status), ["ambiguous", "excluded", "missing"]);
  assert.equal(result.durationMet, false);
  assert.deepEqual(result.contextReview.actions, ["finish"]);
  assert.deepEqual(result.contextReview.arguments.frameReview.actions, ["pour", "reset", "finish"]);
  const index = await call(result.contextReview.tool, result.contextReview.arguments);
  assert.ok(index.candidates.length > 0 && index.candidates.length <= 240);
  assert.equal(result.surroundingReview[0].arguments.sourceMotion.radiusSeconds, 0.5);
});

test("default frame planning keeps the entire brief when seeking missing context", async t => {
  const { preview, review } = await fresh(t);
  assert.equal(preview.verifiedContent, false);
  assert.deepEqual(preview.actionCoverage, [{ action: "pour", status: "missing" }]);
  const page = await review();
  const { id: frameId, start, end } = page.frames[0];
  const result = await review({ observation: { pageId: page.pageId, sourceDigest: page.sourceDigest,
    frameId, start, end, kind: "interpretation", label: "pour", confidence: 0.8 } });
  assert.deepEqual(result.actionCoverage.map((row: any) => row.status), ["ambiguous", "missing"]);
  assert.deepEqual(result.contextReview.actions, ["serve"]);
  assert.deepEqual(result.contextReview.arguments.frameReview.actions, ["pour", "serve"]);
  assert.equal(result.contextReview.arguments.frameReview.indexOnly, true);
});

test("explicit guided actions use one ordered take each without a duration policy", async t => {
  const { call, source, dir } = await fresh(t, "agent", true, "pour", undefined, true);
  const result = await call("headless.rough-cut.preview", { guided: { name: "Ordered", brief: "Pour then reset",
    sources: [source], actions: ["pour", "reset"], fps: 10, width: 96, height: 64,
    videoPath: join(dir, "ordered.mp4"), xmlPath: join(dir, "ordered.fcpxml") } });
  assert.deepEqual(result.plan.shots.map((shot: any) => shot.range.start), [58, 20]);
  assert.deepEqual(result.actionCoverage.map((row: any) => row.shotOrder), [1, 2]);
});

test("bounded context handoff carries the batch shot limit alongside the requested duration", async t => {
  const { review, call } = await fresh(t);
  const { pageId, sourceDigest, frames } = await review();
  const { id: frameId, start, end } = frames[0];
  const result = await review({ maxShots: 1, policy: { targetSeconds: 2 }, observations: [
    { pageId, sourceDigest, frameId, start, end, kind: "unknown", confidence: null },
  ] });
  const { tool, arguments: args } = result.contextReview;
  assert.deepEqual(args.frameReview.policy, { targetSeconds: 2, maxShots: 1 });
  assert.ok((await call(tool, args)).candidates.length);
});

test("fallback cannot confirm two actions from overlapping source time", async t => {
  const { prepareGuidedCut } = await import("../../../apps/mcp-server/src/guided-rough-cut.js");
  const { HeadlessProjectService } = await import("@framekit/headless-application");
  const { source, dir } = await freshSession(t);
  const projects = new HeadlessProjectService({ mediaProbe: new FfmpegMediaMetadataProbe(), directory: join(dir, "projects") });
  const runtime = {
    understandMediaInProject: async () => ({ analysis: [] }),
    planRoughCutInProject: async (_request: unknown, snapshot: any) => ({ shots: [0, 1].map(start => ({
      sourceIdentity: snapshot.media[0], range: { start, end: start + 2 }, visualEvidence: { label: "mark", confidence: 0.9 },
    })) }),
  } as unknown as Parameters<typeof prepareGuidedCut>[2];
  const result = await prepareGuidedCut({ name: "Fallback", brief: "mark twice", actions: ["mark", "mark"],
    sources: [source], fps: 10, width: 96, height: 64, videoPath: join(dir, "out.mp4"), xmlPath: join(dir, "out.fcpxml") },
    projects, runtime, new AbortController().signal);
  assert.ok("selection" in result);
  assert.deepEqual(result.selection.actionCoverage.map(row => row.status), ["supported", "ambiguous"]);
});

test("installed frame review replays discovery examples and rejects invalid evidence before planning", async t => {
  const { client, call, projectId, base, preview, dir } = await fresh(t, "local-review", false, "signal", 40);
  const tool = (await client.listTools()).tools.find(item => item.name === "rough-cut.plan")!;
  const schema = tool.inputSchema;
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
  const frame = schema.properties!.frameReview as { required: string[]; properties: Record<string, { description: string }> };
  assert.deepEqual(frame.required, ["expectedRevision", "mediaId", "actions"]);
  assert.match(frame.properties.expectedRevision!.description, /headless\.project\.inspect/);
  assert.match(frame.properties.mediaId!.description, /resource\.id/);
  assert.match(frame.properties.actions!.description, /missingActions/);
  assert.match(tool.description!, /expectedRevision.*mediaId.*actions/);
  const examples = (schema.examples as { frameReview?: Record<string, unknown> }[]).filter(row => row.frameReview);
  assert.ok(examples.some(row => Object.keys(row.frameReview!).length === 3));
  const review = (fields: Record<string, unknown>) => call(tool.name, { projectId, frameReview: fields });
  for (const row of examples) {
    assert.equal(validate(row), true);
    if (row.frameReview?.additionalMediaIds) continue; // Replayed with five registered sources above.
    const response = await review({ ...row.frameReview, mediaId: base.mediaId, expectedRevision: base.expectedRevision });
    assert.equal(response.mediaId, base.mediaId);
    assert.deepEqual(response.images, []);
  }
  const invalid = [
    [{ actions: base.actions }, /expectedRevision.*headless\.project\.inspect.*mediaId.*resource\.id/],
    [{ ...base, actions: undefined }, /actions.*array.*missingActions/],
    [{ ...base, actions: "signal" }, /actions.*array.*missingActions/],
    [{ ...base, targetSeconds: "0" }, /targetSeconds.*number.*seconds/],
    [{ ...base, targetSeconds: [0, 1] }, /targetSeconds.*number.*seconds/],
    [{ ...base, observation: { kind: "unknown" } }, /pageId.*sourceDigest.*frameId.*ticks.*confidence.*null/],
  ] as const;
  for (const [fields, message] of invalid) {
    assert.equal(validate(JSON.parse(JSON.stringify({ projectId, frameReview: fields }))), false);
    const result = await client.callTool({ name: tool.name, arguments: { projectId, frameReview: fields } });
    assert.equal(result.isError, true);
    const data = JSON.parse((result.content as { text: string }[])[0]!.text);
    assert.equal(data.code, "INPUT_INVALID");
    assert.match(data.message, message);
    assert.equal((result._meta?.["framekit/recovery"] as { retry: string }).retry, "after-correction");
  }
  await assert.rejects(review({ ...base, mediaId: "unregistered" }), /VISUAL_UNAVAILABLE.*mediaId.*resource\.id/);
  await assert.rejects(review({ ...base, expectedRevision: { ...base.expectedRevision, sequence: 0 } }),
    /VISUAL_STALE.*headless\.project\.inspect/);
  const page = await review(base);
  assert.deepEqual(page.images, []);
  const { id: frameId, start, end } = page.frames[0];
  const unknown = { kind: "unknown", confidence: null, pageId: page.pageId, sourceDigest: page.sourceDigest, frameId, start, end };
  await assert.rejects(review({ ...base, observation: { ...unknown, frameId: "sha256:" + "0".repeat(64) } }), /VISUAL_STALE/);
  const result = await review({ ...base, observation: unknown });
  assert.deepEqual(result.missingActions, base.actions);
  assert.deepEqual(result.shots, []);
  assert.equal(result.reviewProposal, undefined);
  assert.deepEqual(result.observations.map((row: { kind: string }) => row.kind), ["unknown"]);
  assert.equal(preview.verifiedContent, false);
  assert.deepEqual((await call("headless.project.inspect", { projectId })).timeline.revision, base.expectedRevision);
  assert.equal((await readdir(dir)).some(file => ["cut.mp4", "cut.fcpxml"].includes(file)), false);
});

test("observation trace accounts for failed attempts without echoing untrusted evidence", async t => {
  const { client, projectId, base, review } = await fresh(t);
  const { pageId, sourceDigest, frames } = await review({});
  const { id: frameId, start, end } = frames[0];
  const observation = { pageId, sourceDigest, frameId, start, end, kind: "unknown", confidence: null };
  async function attempt(fields: object) {
    const response = await client.callTool({ name: "rough-cut.plan", arguments: {
      projectId, frameReview: { ...base, ...fields },
    } });
    assert.equal(response.isError, true);
    const data = JSON.parse((response.content as { text: string }[])[0]!.text);
    const [row] = data.observationTrace;
    assert.match(row.id, /^sha256:[a-f0-9]{64}$/);
    assert.equal(row.reason, data.code);
    assert.equal(row.origin, "validation");
    assert.equal(row.disposition, "unresolved");
    assert.deepEqual(row.source, { status: "missing" });
    assert.ok(!JSON.stringify(row).includes("private"));
    return row.id;
  }
  const malformed = { observation: { label: "private" }, actions: [] };
  assert.equal(await attempt(malformed), await attempt(malformed));
  await attempt({ observation, expectedRevision: { ...base.expectedRevision, sequence: 999 } });
  const result = await review({ observation });
  assert.deepEqual(result.missingActions, base.actions);
  assert.equal(result.observationTrace[0].disposition, "unresolved");
  assert.equal(result.shots.length, 0);
  await attempt({ observation });
});

test("observation trace separates explicit editor choices from recommendations", async t => {
  const { review, base } = await fresh(t);
  const page = await review({});
  const frame = page.frames[0];
  assert.deepEqual(frame.observationFields, { frameId: frame.id, pageId: page.pageId,
    sourceDigest: page.sourceDigest, start: frame.start, end: frame.end });
  const result = await review({ observation: { ...frame.observationFields,
    kind: "interpretation", label: "pour", confidence: 0.7 } });
  const [recommendation] = result.observationTrace;
  assert.equal(recommendation.disposition, "selected");
  assert.equal(result.agentDecisions, undefined);
  const choice = { id: recommendation.id, disposition: "rejected", reason: "Prefer the wider take" };
  const replan = (agentDecisions: object[]) => review({ replan: true, scopeMediaIds: [base.mediaId], agentDecisions });
  const replay = await replan([choice]);
  assert.deepEqual(replay.observationTrace, result.observationTrace);
  assert.deepEqual(replay.agentDecisions, [{ ...choice, origin: "agent" }]);
  assert.deepEqual(replay.missingActions, ["serve"]);
  await assert.rejects(replan([choice, choice]), /INVALID/);
  await assert.rejects(replan([{ ...choice, id: "sha256:" + "0".repeat(64) }]), /INVALID/);
  await assert.rejects(replan([{ ...choice, reason: " " }]), /INVALID/);
  const { results } = await review({ positions: [{ targetSeconds: 30.05 }], supportsImages: false });
  assert.equal(results[0].observationFields.frameId, results[0].id);
  assert.equal(results[0].observationFields.targetSeconds, 30.05);
  const unknown = await review({ observations: [{ ...results[0].observationFields, kind: "unknown", confidence: null }] });
  assert.equal(unknown.shots.length, 0);
  assert.deepEqual(unknown.missingActions, base.actions);
  await assert.rejects(review({ batchId: unknown.batchId, replan: true,
    agentDecisions: [{ ...choice, id: unknown.decisions[0].id, disposition: "selected" }] }), /INVALID/);
  const repeated = { ...results[0].observationFields, kind: "unknown", confidence: null };
  const duplicates = await review({ observations: [repeated, repeated] });
  await assert.rejects(review({ batchId: duplicates.batchId, replan: true,
    agentDecisions: [{ ...choice, id: duplicates.decisions[1].id, disposition: "selected" }] }), /INVALID/);
  const pending = { id: unknown.decisions[0].id, disposition: "unresolved", reason: "No images available" };
  const report = await review({ batchId: unknown.batchId, replan: true, agentDecisions: [pending] });
  assert.deepEqual(report.agentDecisions, [{ ...pending, origin: "agent" }]);
  assert.equal(report.shots.length, 0);
});

test("installed discovery shows how to batch exact seeks from the first image", async t => {
  const { client, review } = await fresh(t);
  const tool = (await client.listTools()).tools.find(item => item.name === "rough-cut.plan")!;
  const examples = tool.inputSchema.examples as { frameReview?: { positions?: { targetSeconds: number }[] } }[];
  const positions = examples.find(item => item.frameReview?.positions)?.frameReview?.positions;
  assert.ok(positions && positions.length > 1);
  const single = await review(positions[0]);
  assert.match(single.nextAction, /positions.*targetSeconds.*12/);
  const batch = await review({ positions });
  assert.deepEqual(batch.results.map((row: any) => row.seek), positions);
  assert.equal(batch.images.length, positions.length);
  for (const [i, position] of positions.entries()) {
    const expected = i === 0 ? single : await review(position);
    assert.equal(batch.results[i].id, expected.frames[0].id);
    assert.equal(batch.results[i].imageIndex, i);
    assert.deepEqual(batch.images[i], expected.images[0]);
  }
});

test("an empty guided cut preserves delivery through frame review without granting approval", async t => {
  const { call, source, dir, restart } = await freshSession(t);
  const videoPath = join(dir, "review.mp4");
  const xmlPath = join(dir, "review.fcpxml");
  const targetLibraryPath = join(dir, "Morning.fcpbundle");
  const start = () => call("headless.rough-cut.preview", { guided: {
    name: "Morning", brief: "pour", actions: ["pour"], maxShots: 1, sources: [source],
    fps: 10, width: 96, height: 64, destination: "final-cut", assistance: "manual",
    videoPath, xmlPath, targetLibraryPath, eventName: "Coffee",
  } });
  const empty = await start();
  assert.equal(empty.plan.shots.length, 0);
  assert.equal(empty.planDigest, undefined);
  assert.equal(empty.pendingRequest, undefined);
  assert.equal(empty.next.tool, "rough-cut.plan");
  assert.equal(empty.next.arguments.projectId, empty.projectId);
  const { tool, arguments: args } = empty.analysis[0].review;
  const review = (fields: object) => call(tool, { ...args, frameReview: { ...args.frameReview, ...fields } });
  const { results: [frame], sourceDigest } = await review({ positions: [{ targetSeconds: 1 }] });
  const proposal = await review({ observations: [{ pageId: frame.pageId, frameId: frame.id, start: frame.start,
    end: frame.end, targetSeconds: frame.seek.targetSeconds, sourceDigest, kind: "interpretation", label: "pour", confidence: 0.9 }] });
  assert.ok(proposal.reviewProposal);
  assert.equal(proposal.next?.tool, "headless.rough-cut.preview");
  const { guidedPlanDigest } = proposal.next.arguments;
  assert.match(guidedPlanDigest, /^[a-f0-9]{64}$/);
  await assert.rejects(call("headless.rough-cut.execute", { planDigest: guidedPlanDigest, approved: true }), /GUIDED_REVIEW_UNAVAILABLE/);
  await call("connection.delivery", { action: "change", destination: "mp4", remember: true });
  const preview = await call(proposal.next.tool, proposal.next.arguments);
  assert.notEqual(preview.planDigest, guidedPlanDigest);
  assert.equal(preview.projectId, empty.projectId);
  assert.deepEqual(preview.plan.revision, empty.plan.revision);
  assert.deepEqual(preview.delivery.outputs, { mp4: { path: videoPath }, fcpxml: { path: xmlPath } });
  assert.equal(preview.delivery.targetLibraryPath, targetLibraryPath);
  assert.equal(preview.delivery.eventName, "Coffee");
  assert.equal(preview.delivery.mode, "manual");
  assert.equal(preview.delivery.activate, false);
  assert.equal(preview.delivery.nativeVerified, false);
  assert.deepEqual(preview.next.arguments, { planDigest: preview.planDigest });
  const cancelled = await call(preview.next.tool, { ...preview.next.arguments, approved: false });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.delivery.state, "cancelled");
  assert.equal(cancelled.delivery.nextAction, undefined);
  assert.ok(!(await readdir(dir)).some(file => file.startsWith("review.")));
  await restart();
  await assert.rejects(call(proposal.next.tool, proposal.next.arguments), /VISUAL_EXPIRED/);
});
