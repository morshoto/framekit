// node scripts/measure-frame-discovery.mjs <baseline framekit executable> <candidate framekit executable>
// Public technical replay. No editor, evaluator, private media or execution permissions.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [before, after] = process.argv.slice(2);
assert(before && after, "Pass installed baseline and candidate executables");
const ffmpeg = (args, input) => execFileSync("ffmpeg", ["-v", "error", ...args], { input });
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const actions = ["red", "green", "blue"];
const root = await mkdtemp(join(tmpdir(), "public-discovery-"));
try {
  for (const [fixture, seconds, order] of [["long", 120, actions], ["shuffled", 45, ["blue", "red", "green"]]]) {
    const source = join(root, fixture + ".mp4");
    // The left half flashes to create many candidates. The right half carries the action.
    ffmpeg(["-f", "lavfi", "-i", order.map((color, i) => `color=${color}:s=96x64:r=10:d=${seconds / 3}[${"abc"[i]}]`).join(";")
      + ";[a][b][c]concat=n=3:v=1:a=0,drawbox=w=48:h=64:color=white:t=fill:enable='mod(n,2)'",
      "-threads", "1", source]);
    const baseline = await replay(before, fixture, source, "pages");
    for (const mode of ["technical", "guided"]) {
      const result = await replay(mode === "technical" ? before : after, fixture, source, mode);
      assert.deepEqual(result, baseline);
    }
  }
  const sources = ["red", "green", "blue", "yellow", "purple"].map(color => {
    const path = join(root, color + ".mp4");
    ffmpeg(["-f", "lavfi", "-i", `color=${color}:s=96x64:r=10:d=4.8`,
      "-vf", "drawbox=w=48:h=64:color=white:t=fill:enable='mod(n,2)'", "-threads", "1", path]);
    return path;
  });
  const singles = await replay(before, "times", sources[0], "singles");
  assert.deepEqual(await replay(after, "times", sources[0], "positions"), singles);
  const separate = await replay(before, "five", sources, "separate");
  assert.deepEqual(await replay(after, "five", sources, "grouped"), separate);
} finally {
  await rm(root, { recursive: true, force: true });
}

async function replay(executable, fixture, source, mode) {
  const home = await mkdtemp(join(root, "client-"));
  const client = new Client({ name: "public-discovery", version: "1" });
  const trace = [];
  const requests = new Set();
  const start = performance.now();
  let firstImageMs, firstSourceImageMs, commit, reported = false;
  function report(evidence) {
    reported = true;
    const count = kind => trace.filter(row => row.kind === kind).length;
    const sum = key => trace.reduce((total, row) => total + (row[key] ?? 0), 0);
    const indexPages = count("page") + count("index");
    console.log(JSON.stringify({ fixture, mode, commit, complete: !!evidence, calls: trace.length, indexPages,
      elapsedMs: Math.round(performance.now() - start), firstImageMs, firstSourceImageMs,
      pages: count("page"), indexes: count("index"), seeks: count("seek"), submissions: count("submission"),
      previews: count("preview"), retries: sum("repeated"), cancellations: sum("cancelled"),
      unanswered: trace.filter(row => row.received === undefined).length,
      errors: sum("error"), sent: sum("sent"), received: sum("received"), images: sum("images"), evidence, trace }));
    if (evidence && (mode === "guided" || mode === "grouped" || mode === "positions")) assert(trace.length < 30 && indexPages <= 2 && firstSourceImageMs <= 30_000);
  }

  try {
    await client.connect(new StdioClientTransport({ command: resolve(executable), cwd: home,
      args: ["mcp", "--editor", "final-cut-live", "--headless"],
      env: { HOME: home, PATH: process.env.PATH, FRAMEKIT_STATE_DIR: join(home, "state"),
        FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
        FRAMEKIT_FINAL_CUT_SOCKET: join(home, "absent.sock"), FRAMEKIT_VISUAL_REVIEW: "agent" } }));
    const { tools } = await client.listTools();
    async function call(kind, name, args) {
      assert(tools.some(tool => tool.name === name));
      const request = { name, arguments: args };
      const key = JSON.stringify(request);
      const row = { kind, sent: bytes(request), repeated: requests.has(key) };
      requests.add(key);
      trace.push(row);
      const response = await client.callTool(request).catch(error => {
        row.cancelled = error.name === "AbortError";
        row.error = !row.cancelled;
        throw error;
      });
      const [text] = response.content;
      const images = response.content.filter(item => item.type === "image");
      Object.assign(row, { received: bytes(response), images: images.length, error: !!response.isError });
      if (images.length) firstImageMs ??= Math.round(performance.now() - start);
      if (images.length && ["page", "seek"].includes(kind)) firstSourceImageMs ??= Math.round(performance.now() - start);
      assert(!response.isError, text.text);
      return { ...JSON.parse(text.text), images };
    }
    const runtime = await call("status", "connection.status", { runtimeOnly: true });
    commit = runtime.server.commit;
    const preview = await call("preview", "headless.rough-cut.preview", { guided: {
      name: "Public", brief: actions.join(" "), actions, sources: Array.isArray(source) ? source : [source], fps: 10, width: 96, height: 64,
      videoPath: join(home, "out.mp4"), xmlPath: join(home, "out.fcpxml") } });
    if (fixture === "times") {
      const evidence = await exactTimes(preview.analysis[0].review, mode, call);
      report(evidence);
      return evidence;
    }
    if (fixture === "five") {
      const evidence = await allFrames(preview, mode, call, home);
      report(evidence);
      return evidence;
    }
    const { review, compactReview } = preview.analysis[0];
    const { projectId, frameReview } = review.arguments;
    const request = (kind, fields) => call(kind, review.tool, { projectId, frameReview: { ...frameReview, ...fields } });
    let page = mode === "guided" ? await call("index", compactReview.tool, compactReview.arguments)
      : mode === "pages" ? await call("page", review.tool, review.arguments) : await request("index", { indexOnly: true });
    const { sourceDigest, coverage, timebase, durationTicks, indexId } = page;
    const candidates = [];
    const cursors = new Set();
    for (;;) {
      assert.equal(page.offset, candidates.length);
      if (mode === "pages") {
        const { pageId, images } = page;
        candidates.push(...page.frames.map((frame, i) => ({ ...frame, pageId, image: images[i] })));
      } else candidates.push(...page.candidates);
      if (!page.nextCursor) break;
      assert(!cursors.has(page.nextCursor) && cursors.size < 40);
      cursors.add(page.nextCursor);
      page = await request(mode === "pages" ? "page" : "index",
        { cursor: page.nextCursor, ...(mode === "pages" ? {} : { indexOnly: true }) });
    }
    assert.equal(candidates.length, page.total);
    // Same three time strata on every route. Read the label from returned pixels only.
    let frames = actions.map((_, i) => {
      const distance = frame => Math.abs(frame.start - durationTicks * (i + 0.5) / actions.length);
      return candidates.reduce((a, b) => distance(a) <= distance(b) ? a : b);
    });
    if (mode !== "pages") {
      const batch = await request("seek", { positions: frames.map(frame => ({ indexId, candidateId: frame.id })) });
      frames = batch.results.map(frame => ({ ...frame, image: batch.images[frame.imageIndex] }));
    }
    const observations = frames.map(({ id, start, end, pageId, image }) => {
      const rgb = ffmpeg(["-i", "pipe:0", "-vf", "crop=iw/4:ih/2:iw*0.65:ih/4,scale=1:1",
        "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], Buffer.from(image.data, "base64"));
      const peak = Math.max(...rgb);
      assert(peak > 90 && rgb.filter(value => value > 50).length === 1);
      return { frameId: id, start, end, pageId, sourceDigest, kind: "interpretation",
        label: actions[rgb.indexOf(peak)], confidence: 1 };
    });
    let plan;
    if (mode === "pages") {
      for (const observation of observations) plan = await request("submission", { observation });
    } else plan = await request("submission", { observations });
    assert.deepEqual(plan.missingActions, []);
    const result = await call("preview", "headless.rough-cut.preview", { reviewProposal: plan.reviewProposal,
      render: { outputPath: join(home, "preview.mp4"), format: "mp4", width: 96, height: 64,
        frameRate: { value: "10", timescale: "1" } } });
    const ranges = result.plan.shots.map(shot => shot.range);
    assert.deepEqual(ranges, actions.map(action => {
      const frame = observations.find(item => item.label === action);
      const seconds = tick => tick * Number(timebase.value) / Number(timebase.timescale);
      const time = tick => ({ value: String(tick * Number(timebase.value)), timescale: String(timebase.timescale) });
      return { start: seconds(frame.start), end: seconds(frame.end),
        startTime: time(frame.start), durationTime: time(frame.end - frame.start) };
    }));
    const evidence = { sourceDigest, coverage, ranges, labels: observations.map(item => item.label) };
    report(evidence);

    // Run fault controls separately after freezing production counts. Never infer a server response on cancellation.
    const controls = [];
    async function probe(kind, fields, cancel = false) {
      const request = { name: review.tool, arguments: { projectId, frameReview: { ...frameReview, ...fields } } };
      const row = { kind, sent: bytes(request) };
      controls.push(row);
      const controller = new AbortController();
      const pending = client.callTool(request, undefined, { signal: controller.signal });
      if (cancel) {
        setTimeout(() => controller.abort(), 1);
        await assert.rejects(pending, /abort|cancel/i);
        row.cancelled = true;
        return;
      }
      const response = await pending;
      const body = JSON.parse(response.content[0].text);
      Object.assign(row, { received: bytes(response), error: !!response.isError,
        code: body.code ?? body.results?.[0].reason, reused: body.reused });
      return body;
    }
    const original = await probe("seek", { targetSeconds: 0.05 });
    const retry = await probe("retry", { targetSeconds: 0.05 });
    assert.equal(original.frames[0].id, retry.frames[0].id);
    if (mode === "guided") assert.equal(original.pageId, retry.pageId);
    assert.equal((await probe("expired", { cursor: crypto.randomUUID() })).code, "VISUAL_EXPIRED");
    assert.equal((await probe("invalid", { positions: [{ targetSeconds: 999 }] })).results[0].reason, "INVALID_TARGET");
    const duplicate = await probe("duplicate", { positions: [{ targetSeconds: 1 }, { targetSeconds: 1 }] });
    if (mode === "guided") assert.equal(duplicate.code, "INPUT_INVALID");
    await probe("seek", { targetSeconds: 2.05 }, true);
    console.log(JSON.stringify({ fixture, mode, controls }));
    return evidence;
  } finally {
    if (!reported && trace.length) report();
    await client.close();
  }
}

// Compare every indexed frame, including sources with no requested action.
async function allFrames(preview, mode, call, home) {
  const indexes = [];
  for (const request of mode === "grouped" ? [preview.compactReview] : preview.analysis.map(row => row.compactReview)) {
    assert(request, "Missing compact review request");
    const page = await call("index", request.tool, request.arguments);
    assert.equal(page.nextCursor, undefined);
    indexes.push(...(page.sources ?? [page]));
  }
  assert.equal(indexes.length, 5);
  const evidence = [];
  let plan;
  for (const [i, index] of indexes.entries()) {
    const { tool, arguments: args } = preview.analysis[i].review;
    assert.equal(index.mediaId, args.frameReview.mediaId);
    assert.equal(index.candidates.length, 48);
    const request = (kind, fields) => call(kind, tool, { ...args, frameReview: { ...args.frameReview, ...fields } });
    const pixels = createHash("sha256");
    let sample;
    for (let offset = 0; offset < index.total; offset += 12) {
      const positions = index.candidates.slice(offset, offset + 12).map(({ id }) => ({ indexId: index.indexId, candidateId: id }));
      const batch = await request("seek", { positions });
      assert.equal(batch.images.length, positions.length);
      assert.deepEqual(batch.results.map(row => row.id), positions.map(row => row.candidateId));
      for (const frame of batch.results) {
        const image = Buffer.from(batch.images[frame.imageIndex].data, "base64");
        pixels.update(image);
        sample ??= { frame, image };
      }
    }
    evidence.push({ digest: index.sourceDigest, coverage: index.coverage, timebase: index.timebase,
      intervals: index.candidates.map(({ start, end }) => [start, end]), pixels: pixels.digest("hex") });
    if (i < actions.length) {
      const rgb = ffmpeg(["-i", "pipe:0", "-vf", "crop=24:32:64:16,scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], sample.image);
      assert(Math.max(...rgb) > 90 && rgb.filter(value => value > 50).length === 1);
      assert.equal(rgb.indexOf(Math.max(...rgb)), i);
      const { id, start, end, pageId } = sample.frame;
      plan = await request("submission", { observation: { frameId: id, start, end, pageId,
        sourceDigest: index.sourceDigest, kind: "interpretation", label: actions[i], confidence: 1 } });
    }
  }
  assert.deepEqual(plan.missingActions, []);
  const result = await call("preview", "headless.rough-cut.preview", { reviewProposal: plan.reviewProposal,
    render: { outputPath: join(home, "preview.mp4"), format: "mp4", width: 96, height: 64,
      frameRate: { value: "10", timescale: "1" } } });
  assert.equal(result.plan.shots.length, actions.length);
  return { evidence, ranges: result.plan.shots.map(shot => shot.range) };
}

// Discovery only. Keep every requested timestamp, resolved interval and image.
async function exactTimes(review, mode, call) {
  const evidence = [];
  const size = mode === "singles" ? 1 : 12;
  const times = Array.from({ length: 36 }, (_, i) => ({ targetSeconds: (i + 0.5) / 10 }));
  for (let offset = 0; offset < times.length; offset += size) {
    const positions = times.slice(offset, offset + size);
    const page = await call("seek", review.tool, { ...review.arguments, frameReview: {
      ...review.arguments.frameReview, ...(size === 1 ? positions[0] : { positions }),
    } });
    assert.equal(page.images.length, positions.length);
    const frames = page.results ?? page.frames;
    assert.equal(frames.length, positions.length);
    for (const [i, frame] of frames.entries()) {
      const targetSeconds = frame.seek?.targetSeconds ?? page.targetSeconds;
      assert.equal(targetSeconds, positions[i].targetSeconds);
      evidence.push({ targetSeconds, sourceDigest: page.sourceDigest, start: frame.start, end: frame.end,
        timebase: frame.timebase ?? page.timebase, coverage: frame.coverage ?? page.coverage,
        pixels: createHash("sha256").update(page.images[frame.imageIndex ?? i].data, "base64").digest("hex") });
    }
  }
  return evidence;
}
