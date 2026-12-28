// node scripts/measure-frame-discovery.mjs <baseline framekit executable> <candidate framekit executable>
// Public technical replay. No editor, evaluator, private media or execution permissions.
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
} finally {
  await rm(root, { recursive: true, force: true });
}

async function replay(executable, fixture, source, mode) {
  const home = await mkdtemp(join(root, "client-"));
  const client = new Client({ name: "public-discovery", version: "1" });
  const trace = [];
  const start = performance.now();
  let firstImageMs, firstSourceImageMs;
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
      const row = { kind, sent: bytes(request) };
      trace.push(row);
      const response = await client.callTool(request);
      const [text] = response.content;
      const images = response.content.filter(item => item.type === "image");
      Object.assign(row, { received: bytes(response), images: images.length, error: !!response.isError });
      if (images.length) firstImageMs ??= Math.round(performance.now() - start);
      if (images.length && ["page", "seek"].includes(kind)) firstSourceImageMs ??= Math.round(performance.now() - start);
      assert(!response.isError, text.text);
      return { ...JSON.parse(text.text), images };
    }
    const runtime = await call("status", "connection.status", { runtimeOnly: true });
    const preview = await call("preview", "headless.rough-cut.preview", { guided: {
      name: "Public", brief: actions.join(" "), actions, sources: [source], fps: 10, width: 96, height: 64,
      videoPath: join(home, "out.mp4"), xmlPath: join(home, "out.fcpxml") } });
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
    const count = kind => trace.filter(row => row.kind === kind).length;
    const sum = key => trace.reduce((total, row) => total + row[key], 0);
    const evidence = { sourceDigest, coverage, ranges, labels: observations.map(item => item.label) };
    console.log(JSON.stringify({ fixture, mode, commit: runtime.server.commit, calls: trace.length, firstImageMs, firstSourceImageMs,
      pages: count("page"), indexes: count("index"), seeks: count("seek"), submissions: count("submission"),
      previews: count("preview"), retries: count("retry"), cancellations: trace.filter(row => !row.received).length,
      errors: sum("error"), sent: sum("sent"), received: sum("received"), images: sum("images"), evidence, trace }));
    if (mode === "guided") assert(trace.length < 30 && count("index") <= 2 && firstSourceImageMs <= 30_000);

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
    await client.close();
  }
}
