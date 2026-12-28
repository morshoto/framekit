import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { analyzeReferenceStyle, discoverSourceIntervals } from "../../../adapters/headless/typescript/src/index.js";

async function fixture(t: TestContext, input: string, ...filters: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "source-discovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "source.mp4");
  await promisify(execFile)(process.env.FFMPEG_BIN || "ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", input, ...filters, "-threads", "1", path,
  ]);
  return identity(path);
}

async function identity(source: string) {
  return { mediaId: "fixture", source, sourceDigest: createHash("sha256").update(await readFile(source)).digest("hex") };
}

const hold = "color=black:s=96x64:r=10:d=2";
test("silent holds, a hard cut and one-frame action retain reviewable evidence", async (t) => {
  const source = await fixture(t, hold, "-vf",
    "drawbox=color=white:t=fill:enable='gte(n,10)',drawbox=w=32:h=32:color=black:t=fill:enable='eq(n,17)'");
  const result = await discoverSourceIntervals(source, { visualCommand: "" });
  assert.equal(result.status, "complete");
  assert.equal(result.sourceDigest, source.sourceDigest);
  assert.equal(result.provider.backend, "ffmpeg");
  assert.equal(result.metadata.hasAudio, false);
  assert.equal(result.metadata.frameRate, "10/1");
  const ticks = result.metadata.durationTicks / 20;
  assert.deepEqual(result.coverage, { frames: 20, ranges: [{ start: 0, end: 20 * ticks }] });
  assert.deepEqual(result.intervals.filter(i => i.cut).map(i => i.start), [10 * ticks]);
  assert.ok(result.intervals[0]?.black && result.intervals[0].frozen);
  const action = result.intervals.find(i => i.start === 17 * ticks);
  assert.ok(action && action.motion > 0 && action.contrast > 0);
  for (const interval of result.intervals) {
    const frame = result.frames.find(f => f.id === interval.frameId);
    assert.ok(frame && frame.start >= interval.start && frame.end <= interval.end);
    assert.equal(Buffer.from(frame.data, "base64").subarray(1, 4).toString(), "PNG");
  }
  assert.ok(result.limitations.length);
  assert.ok(!("subjects" in result));
});

test("budgeted discovery measures late action without claiming gaps or cuts across seeks", async (t) => {
  const source = await fixture(t, "color=black:s=96x64:r=10:d=60", "-vf",
    "drawbox=color=white:t=fill:enable='gte(t,30)',drawbox=w=32:h=32:color=black:t=fill:enable='eq(n,598)'");
  const start = performance.now();
  const result = await discoverSourceIntervals(source, { maxFrames: 120 });
  assert.equal(result.status, "partial");
  assert.ok(result.coverage.frames <= 120 && result.coverage.ranges.length > 1);
  assert.equal(result.coverage.ranges[0]?.start, 0);
  assert.equal(result.coverage.ranges.at(-1)?.end, result.metadata.durationTicks);
  assert.ok(result.frames.some(f => f.start === result.metadata.durationTicks * 598 / 600));
  assert.ok(result.intervals.every(i => !i.cut));
  const first = await discoverSourceIntervals(source, { targetSeconds: 0 });
  assert.equal(first.provider.policy, "local-target-v1-0");
  assert.deepEqual(first.frames.map(frame => frame.start), [0]);
  const target = await discoverSourceIntervals(source, { targetSeconds: 30.05, maxFrames: 2 });
  assert.equal(target.status, "partial");
  assert.equal(target.frames.length, 1);
  assert.equal(target.frames[0]?.start, result.metadata.durationTicks / 2);
  assert.equal(target.frames[0]?.end, result.metadata.durationTicks * 301 / 600);
  assert.equal(target.coverage.frames, 1);
  assert.notEqual(target.provider.policy, result.provider.policy);
  for (const targetSeconds of [-1, NaN, 60]) {
    await assert.rejects(discoverSourceIntervals(source, { targetSeconds }), /INVALID_TARGET/);
  }
  t.diagnostic(JSON.stringify({ ms: performance.now() - start, ...result.coverage, durationTicks: result.metadata.durationTicks }));
});

test("variable-rate timestamps and display rotation survive probing", async (t) => {
  // Keep packet and display order aligned. Reordered H.264 packets can
  // carry a different duration from the displayed frame on FFmpeg 8.
  const source = await fixture(t, hold, "-bf", "0", "-vf", "select='lt(n,10)+not(mod(n,2))'", "-fps_mode", "vfr");
  const rotated = source.source + ".mov";
  await promisify(execFile)(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-display_rotation", "90", "-i", source.source,
    "-c", "copy", rotated]);
  const result = await discoverSourceIntervals(await identity(rotated));
  assert.equal(Math.abs(result.metadata.rotation), 90);
  assert.equal(result.coverage.frames, 15);
  const { timebase, durationTicks } = result.metadata;
  assert.equal(durationTicks * Number(timebase.value) * 10, 19 * Number(timebase.timescale));
  assert.equal(result.intervals.length, 1);
  assert.equal(result.intervals[0]?.end, result.metadata.durationTicks);
  assert.equal(result.status, "complete");
});

test("audio-only, damaged and changed inputs cannot invent visual evidence", async (t) => {
  const source = await fixture(t, "sine=d=1");
  const result = await discoverSourceIntervals(source);
  assert.equal(result.status, "unavailable");
  assert.equal(result.metadata.hasAudio, true);
  assert.equal(result.metadata.hasVideo, false);
  assert.deepEqual(result.frames, []);
  await writeFile(source.source, "damaged");
  await assert.rejects(discoverSourceIntervals(source), /MEDIA_CHANGED/);
  await assert.rejects(discoverSourceIntervals(await identity(source.source)), /MEDIA_PROBE_FAILED/);
});

test("external selection, missing dependencies and cancellation remain explicit", async (t) => {
  const source = await fixture(t, hold);
  const missing = source.source + ".missing";
  await assert.rejects(discoverSourceIntervals(source, { visualCommand: "private-command", ffprobePath: missing }), /EXTERNAL_PROVIDER_SELECTED/);
  await assert.rejects(discoverSourceIntervals(source, { ffprobePath: missing }), /DEPENDENCY_MISSING.*ffprobe/);
  await assert.rejects(discoverSourceIntervals(source, { ffmpegPath: missing }), /DEPENDENCY_MISSING.*ffmpeg/);
  await assert.rejects(discoverSourceIntervals(source, { signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(discoverSourceIntervals(source, { maxFrames: Infinity }), /INVALID_BUDGET/);
});

test("half-rate movement with silent audio is neither a freeze nor a cut", async (t) => {
  const source = await fixture(t, "testsrc2=s=160x120:r=5:d=2", "-f", "lavfi", "-i",
    "anullsrc=r=48000:cl=mono:d=2", "-vf", "fps=10");
  const result = await discoverSourceIntervals(source);
  assert.equal(result.metadata.hasAudio, true);
  assert.equal(result.status, "complete");
  assert.equal(result.coverage.frames, 20);
  assert.ok(result.intervals.some(i => i.motion > 0));
  assert.ok(result.intervals.every(i => !i.frozen && !i.cut));
  assert.notEqual(result.provider.version, "unknown");
  assert.deepEqual((await discoverSourceIntervals(source)).frames.map(f => f.id), result.frames.map(f => f.id));
});

test("a failed window retains other observations and reports incomplete coverage", async (t) => {
  const source = await fixture(t, hold);
  const ffmpegPath = source.source + ".sh";
  await writeFile(ffmpegPath, '#!/bin/sh\ncase " $* " in *" -ss 0 "*) exit 1;; esac\nexec "${FFMPEG_BIN:-ffmpeg}" "$@"\n', { mode: 0o700 });
  const result = await discoverSourceIntervals(source, { ffmpegPath, maxFrames: 10 });
  assert.equal(result.status, "partial");
  assert.equal(result.coverage.frames, 5);
  assert.ok(result.coverage.ranges[0]!.start > 0);
  assert.ok(result.limitations.some(s => s.includes("FFmpeg")));
});

test("source identity cannot be borrowed by a playlist referencing other local bytes", async (t) => {
  const source = await fixture(t, hold);
  const list = source.source + ".ffconcat";
  await writeFile(list, "ffconcat version 1.0\nfile source.mp4\nduration 2\n");
  await assert.rejects(discoverSourceIntervals(await identity(list)), /MEDIA_PROBE_FAILED/);
});

async function matroska(t: TestContext, ...args: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "visual-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "timing.mkv");
  await promisify(execFile)(process.env.FFMPEG_BIN || "ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", hold, ...args, "-c:v", "libx264", "-threads", "1", path,
  ]);
  return identity(path);
}

test("long audio cannot extend a two-second Matroska video", async (t) => {
  const source = await matroska(t, "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=60");
  const result = await discoverSourceIntervals(source, { maxFrames: 20 });
  assert.equal(result.metadata.durationTicks, 2000);
  assert.equal(result.status, "complete");
  assert.equal(result.coverage.frames, 20);
});

test("reordered VFR frames span to the next PTS and retain cuts", async (t) => {
  const source = await matroska(t, "-vf",
    "drawbox=color=white:t=fill:enable='gte(n,14)',select='lt(n,10)+not(mod(n,2))'", "-fps_mode", "vfr", "-bf", "2");
  const result = await discoverSourceIntervals(source);
  assert.deepEqual(result.coverage, { frames: 15, ranges: [{ start: 0, end: 1900 }] });
  assert.deepEqual(result.intervals.filter(i => i.cut).map(i => i.start), [1400]);
});

test("a small one-frame excursion gets its own image between quiet holds", async (t) => {
  const source = await fixture(t, "color=white:s=96x64:r=10:d=2", "-vf",
    "drawbox=w=8:h=8:color=black:t=fill:enable='eq(n,15)'");
  const result = await discoverSourceIntervals(source);
  const ticks = result.metadata.durationTicks / 20;
  const action = result.intervals.find(i => i.start === 15 * ticks);
  assert.ok(action && action.motion > 0.002 && action.motion < 0.015 && !action.cut);
  assert.ok(result.frames.some(f => f.id === action.frameId && f.start === 15 * ticks));
  assert.ok(result.intervals[0]?.frozen && result.intervals.at(-1)?.frozen);
});

test("a dense VFR tail retains the action six frames from EOF", async (t) => {
  const source = await fixture(t, "color=black:s=96x64:r=30:d=60", "-vf",
    "drawbox=color=white:t=fill:enable='eq(n,1794)',select='gte(t,55)+not(mod(n,30))'",
    "-fps_mode", "vfr", "-bf", "0");
  const result = await discoverSourceIntervals(source, { maxFrames: 120 });
  const { timebase, durationTicks } = result.metadata;
  assert.equal(result.status, "partial");
  assert.ok(result.coverage.frames <= 120);
  assert.equal(result.coverage.ranges.at(-1)?.end, durationTicks);
  assert.ok(result.frames.some(f => f.start * Number(timebase.value) * 10 === 598 * Number(timebase.timescale)));
});

test("duration-less showinfo retains exact-budget frames and one-frame windows", async (t) => {
  const source = await matroska(t);
  const ffmpegPath = source.source + ".sh";
  await writeFile(ffmpegPath, `#!/bin/sh
{ "${process.env.FFMPEG_BIN || "ffmpeg"}" "$@" 2>&1 1>&3 | sed -E 's/ duration: *[0-9]+ duration_time:[^ ]+//g' >&2; } 3>&1
`, { mode: 0o700 });
  const full = await discoverSourceIntervals(source, { ffmpegPath, maxFrames: 20 });
  assert.deepEqual(full.coverage, { frames: 20, ranges: [{ start: 0, end: 2000 }] });
  const sparse = await discoverSourceIntervals(source, { ffmpegPath, maxFrames: 2 });
  assert.deepEqual(sparse.coverage, { frames: 2, ranges: [{ start: 0, end: 100 }, { start: 1900, end: 2000 }] });
});

test("overlapping VFR bursts preserve a cut measured inside the earlier burst", async (t) => {
  const source = await fixture(t, "color=black:s=96x64:r=30:d=60", "-vf",
    "drawbox=color=white:t=fill:enable='gte(t,6)',select='gte(t,55)+not(mod(n,30))'",
    "-fps_mode", "vfr", "-bf", "0");
  const result = await discoverSourceIntervals(source, { maxFrames: 120 });
  const { timebase } = result.metadata;
  assert.deepEqual(result.intervals.filter(i => i.cut).map(i => i.start * Number(timebase.value) / Number(timebase.timescale)), [6]);
});

test("first video presentation sets the origin when stream timing includes audio lead-in", async (t) => {
  const source = await matroska(t, "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=3",
    "-vf", "setpts=PTS+1", "-c:a", "pcm_s16le");
  const ffprobePath = source.source + ".probe";
  await writeFile(ffprobePath, `#!/bin/sh
"${process.env.FFPROBE_BIN || "ffprobe"}" "$@" | sed -E 's/"start_pts": *[0-9]+/"start_pts": 0/g'
`, { mode: 0o700 });
  const result = await discoverSourceIntervals(source, { ffprobePath });
  assert.equal(result.metadata.startPts, 100);
  assert.equal(result.metadata.durationTicks, 2000);
  assert.deepEqual(result.coverage, { frames: 20, ranges: [{ start: 0, end: 2000 }] });
});

test("a nonzero container start preserves the first and last video samples", async (t) => {
  const source = await matroska(t, "-output_ts_offset", "1.9");
  const full = await discoverSourceIntervals(source);
  assert.equal(full.metadata.startPts, 1900);
  assert.equal(full.metadata.durationTicks, 2000);
  assert.deepEqual(full.coverage, { frames: 20, ranges: [{ start: 0, end: 2000 }] });
  const sparse = await discoverSourceIntervals(source, { maxFrames: 2 });
  assert.deepEqual(sparse.coverage, { frames: 2, ranges: [{ start: 0, end: 100 }, { start: 1900, end: 2000 }] });
});

test("registered local video supplies one observed frame and invalidates on replacement", async t => {
  const { createLocalVisualObservationService } = await import("../../../adapters/headless/typescript/src/index.js");
  const source = await fixture(t, hold);
  const resource = { id: source.mediaId, name: "hold", mediaKind: "video" as const, sourceKind: "local-file" as const,
    source: source.source, sourceDigest: source.sourceDigest,
    metadata: { durationTime: { value: "2", timescale: "1" }, streams: [{ kind: "video" as const }] } };
  const timeline = { project: { id: "example", name: "example" }, resources: [resource],
    revision: { id: "one", sequence: 1, timestamp: "2026-01-01T00:00:00Z" } };
  const service = createLocalVisualObservationService({
    directory: source.source + ".reviews", mediaId: source.mediaId, loadTimeline: async () => timeline,
    access: () => ({ kind: "agent", reviewerId: "test" }), discovery: { visualCommand: "" },
  });
  const page = await service.issuePage();
  assert.ok(!JSON.stringify(page).includes(source.source));
  const { id: frameId, start, end } = page.frames[0]!;
  const input = { pageId: page.pageId, sourceDigest: source.sourceDigest, frameId, start, end,
    kind: "interpretation", label: "hold", confidence: 0.8 };
  const observation = await service.submit(input);
  const plan = await service.plan(["hold"]);
  assert.deepEqual(plan.shots[0]?.observation, observation);
  const duration = plan.shots[0]!.range.durationTime!;
  assert.equal(BigInt(duration.value) * 10n, BigInt(duration.timescale));
  timeline.revision.sequence++;
  await assert.rejects(service.submit(input), /VISUAL_STALE/);
  timeline.resources.push(resource);
  await assert.rejects(service.issuePage(), /VISUAL_INVALID/);
  timeline.resources.pop();
  await writeFile(source.source, "replaced");
  await assert.rejects(service.plan(["hold"]), /MEDIA_CHANGED/);
});

test("planned source coordinates include video delay and cancel a common container origin", async t => {
  const { createLocalVisualObservationService } = await import("../../../adapters/headless/typescript/src/index.js");
  for (const delayed of [true, false]) {
    const file = delayed ? await matroska(t, "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=3",
      "-vf", "setpts=PTS+5", "-c:a", "pcm_s16le") : await matroska(t, "-output_ts_offset", "1.9");
    const service = createLocalVisualObservationService({
      directory: file.source + ".reviews", mediaId: file.mediaId, discovery: { visualCommand: "" },
      access: () => ({ kind: "agent", reviewerId: "reviewer" }),
      loadTimeline: async () => ({ project: { id: "p", name: "p" },
        revision: { id: "r", sequence: 1, timestamp: "2026-01-01T00:00:00Z" },
        resources: [{ ...file, id: file.mediaId, name: "hold", mediaKind: "video", sourceKind: "local-file",
          metadata: { durationTime: { value: "3", timescale: "1" }, streams: [{ kind: "video" }] } }] }),
    });
    const page = await service.issuePage();
    const { id: frameId, start, end } = page.frames[0]!;
    await service.submit({ pageId: page.pageId, sourceDigest: file.sourceDigest, frameId, start, end,
      kind: "interpretation", label: "hold", confidence: 1 });
    const { range, observation } = (await service.plan([])).shots[0]!;
    const delay = delayed ? 500 : 0;
    assert.equal(range.start, (start + delay) / 1000);
    assert.equal(range.end, (end + delay) / 1000);
    assert.equal(BigInt(range.startTime!.value) * 1000n, BigInt(start + delay) * BigInt(range.startTime!.timescale));
    assert.equal(observation.start, start);
    assert.equal(observation.containerStartMicros, delayed ? 0 : 1_900_000);
  }
});

test("BT.709 color metadata survives discovery and review page validation", async t => {
  const { VisualObservationService } = await import("@framekit/runtime");
  const file = await fixture(t, "testsrc2=size=320x180:duration=1:rate=24", "-c:v", "libx264",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709", "-an");
  const discovery = await discoverSourceIntervals(file, { visualCommand: "" });
  assert.equal(discovery.status, "complete");
  const service = new VisualObservationService({
    directory: file.source + ".reviews", discover: async () => discovery,
    load: async () => ({ projectId: "p", revision: { id: "r", sequence: 1, timestamp: "2026-01-01T00:00:00Z" },
      source: { ...file, mediaKind: "video", duration: 1 }, access: { kind: "agent", reviewerId: "test" } }),
  });
  const page = await service.issuePage();
  assert.equal(page.total, discovery.frames.length);
  assert.equal(page.frames[0]?.data, discovery.frames[0]?.data);
  assert.equal(page.frames[0]?.id, discovery.frames[0]?.id);
});

test("default sampling catches isolated actions and moderate cuts between bursts", async t => {
  // The two identical tiny actions and both boundaries lie outside the old bursts.
  const source = await fixture(t, "color=0x303030:s=192x108:r=10:d=120", "-vf", [
    "drawbox=color=0x909090:t=fill:enable='between(n,153,704)'",
    "drawbox=x=60:y=26:w=8:h=8:color=yellow:t=fill:enable='eq(n,93)+eq(n,1092)'",
  ].join(","));
  const ffmpegPath = source.source + ".counter";
  await writeFile(ffmpegPath, `#!/bin/sh
echo decode >> "$0.calls"
exec "${process.env.FFMPEG_BIN || "ffmpeg"}" "$@"
`, { mode: 0o700 });
  const result = await discoverSourceIntervals(source, { ffmpegPath });
  assert.equal(await readFile(ffmpegPath + ".calls", "utf8"), "decode\ndecode\n");
  assert.equal(result.provider.policy, "local-visual-v2");
  const step = result.metadata.durationTicks / 1200;
  assert.equal(result.status, "partial");
  assert.deepEqual(result.intervals.filter(i => i.cut).map(i => i.start / step), [153, 705]);
  for (const n of [93, 1092]) {
    const action = result.frames.find(f => f.start === n * step);
    assert.equal(action?.end, (n + 1) * step);
  }
  const { ranges, frames } = result.coverage;
  assert.ok(frames <= 480 && result.frames.length <= frames);
  assert.equal(ranges[0]?.start, 0);
  assert.equal(ranges.at(-1)?.end, result.metadata.durationTicks);
  assert.equal(ranges.reduce((total, r) => total + r.end - r.start, 0), frames * step);
  assert.ok(ranges.every((r, i) => !i || r.start - ranges[i - 1]!.end <= 10 * step));
  assert.deepEqual((await discoverSourceIntervals(source)).frames.map(f => f.id), result.frames.map(f => f.id));
});

test("rapid alternating movement and a single flash are not sustained scene changes", async t => {
  const source = await fixture(t, "color=0x303030:s=96x64:r=10:d=60", "-vf",
    "drawbox=color=white:t=fill:enable='between(n,100,299)*mod(n,2)+eq(n,457)'");
  const result = await discoverSourceIntervals(source);
  assert.equal(result.status, "partial");
  assert.ok(result.intervals.some(i => i.motion > 0.35));
  assert.deepEqual(result.intervals.filter(i => i.cut), []);
});

test("sparse portrait VFR images end at the next source PTS, never the next sample", async t => {
  const source = await fixture(t, "testsrc2=s=90x160:r=20:d=60", "-vf",
    "select='gte(t,30)+not(mod(n,3))'", "-fps_mode", "vfr", "-bf", "0", "-output_ts_offset", "1.9");
  const result = await discoverSourceIntervals(source);
  const step = result.metadata.durationTicks / 1200;
  assert.equal(result.provider.policy, "local-visual-v2");
  assert.equal(result.metadata.startPts, 38 * step);
  assert.equal(result.status, "partial");
  assert.equal(result.coverage.ranges.at(-1)?.end, 1200 * step);
  for (const f of result.frames) {
    assert.equal(f.end - f.start, f.start < 600 * step ? 3 * step : step);
    const png = Buffer.from(f.data, "base64");
    assert.ok(png.readUInt32BE(16) < png.readUInt32BE(20));
  }
});

test("a localized change survives grouping even below the global still threshold", async t => {
  const source = await fixture(t, "color=0x303030:s=192x108:r=10:d=120", "-vf",
    "drawbox=x=60:y=27:w=5:h=5:color=white:t=fill:enable='eq(n,1179)'");
  const result = await discoverSourceIntervals(source);
  const frame = result.intervals.find(i => i.start === result.metadata.durationTicks * 1179 / 1200);
  assert.ok(frame && !frame.frozen && !frame.cut);
  assert.ok(result.frames.some(f => f.id === frame.frameId && f.start === frame.start));
});

test("incomplete scouts fall back to real bursts and in-flight cancellation propagates", async t => {
  const source = await fixture(t, "color=white:s=96x64:r=10:d=60");
  const ffmpegPath = source.source + ".sh";
  await writeFile(ffmpegPath, `#!/bin/sh
case " $* " in *" rawvideo "*) printf short; exit 0;; esac
exec "${process.env.FFMPEG_BIN || "ffmpeg"}" "$@"
`, { mode: 0o700 });
  const result = await discoverSourceIntervals(source, { ffmpegPath });
  assert.equal(result.provider.policy, "local-visual-v1");
  assert.equal(result.status, "partial");
  assert.ok(result.limitations.some(s => s.includes("Adaptive sampling unavailable")));
  assert.equal(result.coverage.ranges.at(-1)?.end, result.metadata.durationTicks);
  await writeFile(ffmpegPath, '#!/bin/sh\necho started >> "$0.calls"\nexec sleep 20\n');
  const controller = new AbortController();
  const pending = discoverSourceIntervals(source, { ffmpegPath, signal: controller.signal });
  const outcome = pending.catch(error => error);
  try {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      if (await readFile(ffmpegPath + ".calls", "utf8").catch(() => "")) break;
      await delay(20);
    }
    assert.equal(await readFile(ffmpegPath + ".calls", "utf8"), "started\n");
  } finally {
    controller.abort();
    await outcome;
  }
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(await readFile(ffmpegPath + ".calls", "utf8"), "started\n");
});

test("motion windows span all eight nine-shot cuts without losing repeated frames", async t => {
  const { decodeMotion } = await import("../../../adapters/headless/typescript/src/index.js");
  const source = await fixture(t, "color=black:s=96x64:r=10:d=9", "-vf",
    "drawbox=color=white:t=fill:enable='mod(floor(n/10),2)'");
  for (let cut = 1; cut <= 8; cut++) {
    const result = await decodeMotion(source.source, { centerSeconds: cut, radiusSeconds: 0.2 }, new AbortController().signal);
    assert.deepEqual(result.samples.map(item => item.side), ["before", "before", "after", "after"]);
    assert.deepEqual(result.samples.map(item => item.seconds), [cut - 0.2, cut - 0.1, cut, cut + 0.1]);
    assert.equal(result.samples[0]!.data, result.samples[1]!.data);
    assert.notEqual(result.samples[1]!.data, result.samples[2]!.data);
    assert.deepEqual(result.gaps, []);
    assert.equal(result.playback?.subarray(4, 8).toString(), "ftyp");
    if (cut === 1) {
      const file = join(source.source, "..", "excerpt.mp4");
      await writeFile(file, result.playback!);
      const probe = await promisify(execFile)(process.env.FFPROBE_BIN || "ffprobe", [
        "-v", "error", "-count_frames", "-show_entries", "stream=codec_type,nb_read_frames", "-of", "json", file]);
      assert.deepEqual(JSON.parse(probe.stdout).streams, [{ codec_type: "video", nb_read_frames: "4" }]);
    }
  }
});

test("motion windows clamp endpoints, retain a flash without false sampling gaps", async t => {
  const { decodeMotion } = await import("../../../adapters/headless/typescript/src/index.js");
  const source = await fixture(t, hold, "-vf", "drawbox=color=white:t=fill:enable='eq(n,10)'");
  const read = (centerSeconds: number, radiusSeconds = 0.3) =>
    decodeMotion(source.source, { centerSeconds, radiusSeconds }, new AbortController().signal);
  const first = await read(0);
  assert.deepEqual(first.missingSides, ["before"]);
  assert.equal(first.requested.start, -0.3);
  assert.equal(first.decoded.start, 0);
  const last = await read(2);
  assert.deepEqual(last.missingSides, ["after"]);
  assert.equal(last.decoded.end, 2);
  const full = await read(1, 1);
  assert.equal(full.samples.length, 12);
  assert.deepEqual(full.gaps, []);
  assert.ok(full.playback);
  const flash = full.samples.find(item => item.seconds === 1)!;
  assert.notEqual(flash.data, full.samples[0]!.data);
  assert.equal(flash.side, "after");
  await assert.rejects(read(1, 5), /MOTION_INVALID/);
  await assert.rejects(decodeMotion(source.source, { centerSeconds: 1, radiusSeconds: 1 }, AbortSignal.abort()), { name: "AbortError" });
});

test("motion reports irregular presentation cadence and a nonzero origin", async t => {
  const { decodeMotion } = await import("../../../adapters/headless/typescript/src/index.js");
  const source = await matroska(t, "-vf", "select='lt(n,10)+not(mod(n,2))'", "-fps_mode", "vfr", "-output_ts_offset", "1.9");
  const result = await decodeMotion(source.source, { centerSeconds: 1, radiusSeconds: 0.4 }, new AbortController().signal);
  assert.equal(result.startPts, 1900);
  assert.deepEqual(result.samples.map(item => item.seconds), [0.6, 0.7, 0.8, 0.9, 1, 1.2]);
  assert.deepEqual(result.cadenceTicks, [100, 100, 100, 100, 200]);
});

test("motion keeps ordered moving samples when the local encoder is unavailable", async t => {
  const { decodeMotion } = await import("../../../adapters/headless/typescript/src/index.js");
  const source = await fixture(t, "testsrc2=s=96x64:r=10:d=2");
  const executable = join(source.source, "..", "decode-only");
  await writeFile(executable, `#!/bin/sh
case " $* " in *" libx264 "*) exit 1;; esac
exec "${process.env.FFMPEG_BIN || "ffmpeg"}" "$@"
`, { mode: 0o700 });
  const result = await decodeMotion(source.source, { centerSeconds: 1, radiusSeconds: 0.3 },
    new AbortController().signal, { ffmpegPath: executable });
  assert.equal(result.playback, undefined);
  assert.equal(result.samples.length, 6);
  assert.equal(new Set(result.samples.map(item => item.data)).size, 6);
});

test("motion identifies uncovered presentation time without extending a still", async t => {
  const { decodeMotion } = await import("../../../adapters/headless/typescript/src/index.js");
  const source = await matroska(t, "-vf", "select='lt(n,8)+gte(n,12)'", "-fps_mode", "vfr");
  const result = await decodeMotion(source.source, { centerSeconds: 1, radiusSeconds: 1 }, new AbortController().signal);
  assert.deepEqual(result.gaps, [{ start: 0.8, end: 1.2 }]);
  assert.equal(result.playback, undefined);
});

for (const [count, shift] of [[12000, 0], [12001, 0], [36000, 317]] as const) {
  test(`distributed discovery retains isolated evidence across ${count} frames`, async t => {
    const actions = [17 + shift, Math.floor(count / 2) + 71 + shift, count - 14 - shift];
    const cuts = [189 + shift, 232 + shift];
    const source = await fixture(t, "color=0x303030:s=96x64:r=24", "-frames:v", String(count),
      "-vf", [
        `drawbox=color=0x909090:t=fill:enable='between(n,${cuts[0]},${cuts[1]! - 1})'`,
        `drawbox=w=16:h=16:color=white:t=fill:enable='${actions.map(n => `eq(n,${n})`).join("+")}'`,
        ...(shift ? ["setpts=PTS+floor(N/7)"] : []),
      ].join(","), "-fps_mode", "passthrough", "-c:v", "libx264", "-bf", "3",
      "-output_ts_offset", "3.8", "-f", "matroska");
    const result = await discoverSourceIntervals(source, { visualCommand: "" });
    const pts = (n: number) => Math.round((n + (shift ? Math.floor(n / 7) : 0)) * 1000 / 24);
    assert.equal(result.provider.policy, "local-visual-v2", result.limitations.join(" "));
    assert.equal(result.metadata.startPts, 3800);
    assert.equal(result.status, "partial");
    const { frames, ranges } = result.coverage;
    assert.ok(frames <= 480);
    assert.equal(ranges[0]?.start, 0);
    assert.equal(ranges.at(-1)?.end, result.metadata.durationTicks);
    for (const n of actions) {
      assert.equal(result.frames.find(f => f.start === pts(n))?.end, pts(n + 1), `action at ${n}`);
    }
    assert.deepEqual(result.intervals.filter(i => i.cut).map(i => i.start), cuts.map(pts));
    assert.ok(ranges.every((r, i) => !i || r.start - ranges[i - 1]!.end < result.metadata.durationTicks / 200));
    const ends = new Map(Array.from({ length: count }, (_, n) => [pts(n), n === count - 1 ? result.metadata.durationTicks : pts(n + 1)]));
    for (const frame of result.frames) assert.equal(frame.end, ends.get(frame.start));
  });
}

test("streaming scout bounds dense changes and rejects incomplete or excess pixels", async () => {
  const { scoutBytes, selectRepresentatives } = await import("../../../adapters/headless/typescript/src/visual-sampling.js");
  const starts = Array.from({ length: 24_000 }, (_, i) => i);
  const dark = Buffer.alloc(scoutBytes, 16), light = Buffer.alloc(scoutBytes, 220);
  async function* splitFrames() {
    for (const i of starts) {
      const frame = i % 2 ? dark : light;
      yield frame.subarray(0, 17);
      yield frame.subarray(17);
    }
  }
  const selection = await selectRepresentatives(splitFrames(), starts, starts.length, 480);
  // Frame 150 is an anchor outside the first 50 equal-strength candidates in its bin.
  assert.ok(selection.indices.includes(150));
  assert.ok(selection.changes.has(150), "evicted anchor retains its localized change");
  assert.deepEqual([...selection.changes], selection.indices.slice(1));
  assert.equal(selection.cuts.size, 0);
  assert.ok(selection.indices.length <= 480);
  assert.equal(selection.indices[0], 0);
  assert.equal(selection.indices.at(-1), starts.length - 1);
  async function* bytes(size: number) { yield Buffer.alloc(size); }
  await assert.rejects(selectRepresentatives(bytes(2 * scoutBytes - 1), [0, 1], 2, 480), /incomplete scout/);
  await assert.rejects(selectRepresentatives(bytes(2 * scoutBytes + 1), [0, 1], 2, 480), /excess scout/);
});

test("storyboard sampling requires a complete presentation inside the half-open source range", async t => {
  const source = await fixture(t, "testsrc2=s=96x64:r=10:d=2", "-bf", "0", "-vf",
    "select='lt(n,10)+not(mod(n,2))',setpts=PTS+2/TB", "-fps_mode", "vfr");
  const sample = (start: number, end: number) => discoverSourceIntervals(source, { targetRange: { start, end }, visualCommand: "" });
  const result = await sample(1.01, 1.4);
  const { timebase, startPts } = result.metadata;
  assert.ok(startPts > 0);
  assert.deepEqual(result.frames.map(f => [f.start, f.end].map(tick => tick * Number(timebase.value) / Number(timebase.timescale))), [[1.2, 1.4]]);
  await assert.rejects(sample(1.01, 1.3999999999999997), /INVALID_TARGET/);
  await assert.rejects(sample(0.11, 0.19), /INVALID_TARGET/);
  await assert.rejects(sample(2, 3), /INVALID_TARGET/);
});

test("storyboard source ranges account for audio preceding video", async t => {
  const source = await fixture(t, hold, "-f", "lavfi", "-i", "anullsrc=d=3", "-vf", "setpts=PTS+1/TB", "-bf", "0", "-fps_mode", "vfr");
  const sample = (start: number, end: number) => discoverSourceIntervals(source, { targetRange: { start, end }, visualCommand: "" });
  await assert.rejects(sample(0, 1), /INVALID_TARGET/);
  const result = await sample(1, 1.1);
  assert.equal(result.frames[0]?.start, 0);
});

test("reference rhythm separates slow and fast cuts and reports uncertain framing", async t => {
  const reference = (period: number) => fixture(t, "color=black:s=96x64:r=20:d=4", "-vf",
    `drawbox=color=white:t=fill:enable='lt(mod(t,${period * 2}),${period})',drawbox=x=6:y=8:w=18:h=48:color=red:t=fill`);
  const slow = await analyzeReferenceStyle(await reference(2));
  const fast = await analyzeReferenceStyle(await reference(0.5));
  assert.deepEqual(slow.shotSeconds, [2, 2]);
  assert.deepEqual(fast.shotSeconds, Array(8).fill(0.5));
  assert.equal(slow.medianSeconds, 2);
  assert.equal(fast.medianSeconds, 0.5);
  assert.ok(fast.cutsPerMinute > slow.cutsPerMinute);
  assert.equal(slow.framing.left, 40);
  assert.match(slow.uncertainty.join(" "), /flash/i);
  assert.equal(JSON.stringify(fast).includes("source.mp4"), false);
});

test("reference rhythm reports an uninterrupted hold and rejects changed bytes", async t => {
  const source = await fixture(t, hold);
  const profile = await analyzeReferenceStyle(source);
  assert.equal(profile.framing.unknown, 20);
  assert.equal(profile.cutsPerMinute, 0);
  assert.match(profile.uncertainty.join(" "), /no cut/i);
  await writeFile(source.source, "changed");
  await assert.rejects(analyzeReferenceStyle(source), /CHANGED|MISMATCH/i);
});
