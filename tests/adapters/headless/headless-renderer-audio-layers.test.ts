import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createMediaFixturePool } from "../../support/headless/media-fixtures.js";
import {
  createFramekitRenderPlan,
  createFramekitRenderRequest,
  type FramekitRenderParameters,
  type TimelineIr,
} from "@framekit/runtime";
import { FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegStoryboardRenderer, FfmpegTimelineRenderer, FfmpegRenderFrameExtractor } from "../../../adapters/headless/typescript/src/index.js";
import { resolveFontFile } from "../../../adapters/headless/typescript/src/ffmpeg-renderer.js";
import { compileTimelineIrToFcpxml, FcpxmlDocumentAdapter } from "@framekit/final-cut/fcpxml";

import { execFileAsync, mediaFixtures, repositoryRoot, timeline, timelineWithoutMedia, resource, audioResource, frequencyAmplitude, parameters, digest, frameAt, ppmPixel, frameDigest, countBrightPixels, meanVolume } from "./headless-renderer-fixtures.js";

test("FFmpeg renders a title during a cross-dissolve", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-ffmpeg-transition-title-"));
  try {
    await mediaFixtures.copyTo(directory);
    const source = await timeline(join(directory, "fixture-red-440hz.mp4"), join(directory, "fixture-blue-880hz.mp4"));
    source.sequence.titles = [{
      id: "transition-title",
      text: "FADE",
      startTime: { value: "3", timescale: "4" },
      durationTime: { value: "1", timescale: "2" },
      lane: 1,
      style: { fontSize: 32, color: "white", alignment: "center" },
    }];
    const wrapperPath = join(directory, "capture-ffmpeg.mjs");
    const filterArgsPath = join(directory, "filter-args.json");
    await writeFile(wrapperPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from \"node:fs\";",
      "import { spawnSync } from \"node:child_process\";",
      "writeFileSync(process.env.FRAMEKIT_TEST_FILTER_ARGS, JSON.stringify(process.argv.slice(2)));",
      "const result = spawnSync(process.env.FFMPEG_REAL_BIN, process.argv.slice(2), { stdio: \"inherit\" });",
      "process.exit(result.status ?? 1);",
    ].join("\n"));
    await chmod(wrapperPath, 0o755);
    const renderer = new FfmpegTimelineRenderer({
      ffmpegPath: wrapperPath,
      env: { FRAMEKIT_TEST_FILTER_ARGS: filterArgsPath, FFMPEG_REAL_BIN: process.env.FFMPEG_BIN || "ffmpeg" },
    });
    const outputPath = join(directory, "transition-title.mp4");
    const request = createFramekitRenderRequest({
      timeline: source,
      target: { projectId: source.project.id, sequenceId: source.sequence.id },
      parameters: parameters(outputPath),
    });
    const plan = createFramekitRenderPlan(request, renderer.capabilities(request));
    await renderer.render(plan);
    const ffmpegArgs = JSON.parse(await readFile(filterArgsPath, "utf8")) as string[];
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf("-b:a") + 1], "192k");
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf("-ar") + 1], "48000");
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf("-ac") + 1], "1");
    const filterGraph = ffmpegArgs[ffmpegArgs.indexOf("-filter_complex") + 1];
    assert.match(filterGraph!, /\[video-xfade-padded\]format=yuv420p\[video-titles-base\];\[video-titles-base\]drawtext=/);

    const withoutTitle = structuredClone(source);
    withoutTitle.sequence.titles = [];
    const plainPath = join(directory, "transition-plain.mp4");
    const plainRequest = createFramekitRenderRequest({
      timeline: withoutTitle,
      target: { projectId: withoutTitle.project.id, sequenceId: withoutTitle.sequence.id },
      parameters: parameters(plainPath),
    });
    await renderer.render(createFramekitRenderPlan(plainRequest, renderer.capabilities(plainRequest)));
    const titleFrame = await frameAt(outputPath, 0.9, directory, "transition-title-frame");
    const plainFrame = await frameAt(plainPath, 0.9, directory, "transition-plain-frame");
    assert.ok(
      countBrightPixels(titleFrame, 80, 240, 40, 140) > countBrightPixels(plainFrame, 80, 240, 40, 140) + 5,
      "title should be visible over the cross-dissolve",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FFmpeg mixes independent music with source audio at the requested gain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-ffmpeg-music-mix-"));
  try {
    await mediaFixtures.copyTo(directory);
    const musicPath = join(directory, "music-1760hz.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi",
      "-i", "sine=frequency=1760:sample_rate=48000:duration=2",
      "-c:a", "pcm_s16le", "-y", musicPath,
    ], { cwd: repositoryRoot, env: process.env });

    const source = await timeline(join(directory, "fixture-red-440hz.mp4"), join(directory, "fixture-blue-880hz.mp4"));
    source.resources.push(audioResource("music", musicPath, await digest(musicPath)));
    source.sequence.titles = [{ id: "transition-title", text: "FADE", startTime: { value: "3", timescale: "4" }, durationTime: { value: "1", timescale: "2" }, lane: 1 }];
    source.sequence.occurrences.push({
      id: "music-bed",
      name: "Music bed",
      startTime: { value: "0", timescale: "1" },
      durationTime: { value: "2", timescale: "1" },
      sourceStartTime: { value: "0", timescale: "1" },
      track: 1,
      role: "music",
      mediaId: "music",
      gainDb: -6,
    });
    const outputPath = join(directory, "music-mix.mp4");
    const renderer = new FfmpegTimelineRenderer({ ffmpegPath: process.env.FFMPEG_BIN || "ffmpeg" });
    const request = createFramekitRenderRequest({
      timeline: source,
      target: { projectId: source.project.id, sequenceId: source.sequence.id },
      parameters: parameters(outputPath),
    });
    const capabilities = renderer.capabilities(request);
    assert.ok(request.requiredFeatures.includes("audio-mixing"));
    assert.equal(capabilities.features["audio-mixing"], "supported");
    const plan = createFramekitRenderPlan(request, capabilities);

    await renderer.render(plan);
    const pcm = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-v", "error", "-i", outputPath, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
    ], { cwd: repositoryRoot, env: process.env, encoding: "buffer", maxBuffer: 2 * 1024 * 1024 });
    const samples = pcm.stdout as unknown as Buffer;
    const sourceMusicPcm = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-v", "error", "-i", musicPath, "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
    ], { cwd: repositoryRoot, env: process.env, encoding: "buffer", maxBuffer: 2 * 1024 * 1024 });

    assert.ok(frequencyAmplitude(samples, 440, 48_000) > 0.002, "source audio should remain audible in the mix");
    const observedMusicAmplitude = frequencyAmplitude(samples, 1_760, 48_000);
    const expectedMusicAmplitude = frequencyAmplitude(sourceMusicPcm.stdout as unknown as Buffer, 1_760, 48_000) * 10 ** (-6 / 20);
    assert.ok(observedMusicAmplitude > 0.002, "independent music should remain audible in the mix");
    const nativeDownmixExpected = expectedMusicAmplitude * Math.SQRT1_2;
    assert.ok(Math.abs(20 * Math.log10(observedMusicAmplitude / nativeDownmixExpected)) <= 1,
      `mono music must match the Final Cut stereo downmix within 1 dB: ${observedMusicAmplitude} vs ${nativeDownmixExpected}`);
    const window = (from: number, to: number) => samples.subarray(Math.round(from * 48_000) * 4, Math.round(to * 48_000) * 4);
    for (const [label, audio, expectedTone] of [["early", window(0.1, 0.5), 440], ["tail", window(1.5, 1.9), 880]] as const) {
      assert.ok(frequencyAmplitude(audio, expectedTone, 48_000) > 0.002, `${label} source audio must remain audible`);
      assert.ok(frequencyAmplitude(audio, 1_760, 48_000) > 0.002, `${label} music must remain audible`);
    }
    const blendAudio = window(0.82, 0.94);
    assert.ok(frequencyAmplitude(blendAudio, 440, 48_000) > 0.002, "outgoing audio must be present during the dissolve");
    assert.ok(frequencyAmplitude(blendAudio, 880, 48_000) > 0.002, "incoming audio must be present during the dissolve");
    assert.ok(frequencyAmplitude(blendAudio, 1_760, 48_000) > 0.002, "music must remain present during the dissolve");
    // Independent Final Cut export measurements follow a half-sine envelope.
    // Sample each quiet edge against its own unblended source level so that
    // overall gain and channel-layout differences do not mask the curve.
    const incomingBase = frequencyAmplitude(window(1.5, 1.9), 880, 48_000);
    const outgoingBase = frequencyAmplitude(window(0.1, 0.5), 440, 48_000);
    // 25 ms contains a whole number of cycles for all three fixture tones.
    for (const start of [0.775, 0.8, 0.8625, 0.925, 0.95]) {
      const measured = window(start, start + 0.025);
      const progress = (start + 0.0125 - 0.75) / 0.25;
      const incomingExpected = (1 - Math.cos(Math.PI * progress)) / 2;
      const incoming = frequencyAmplitude(measured, 880, 48_000) / incomingBase;
      const outgoing = frequencyAmplitude(measured, 440, 48_000) / outgoingBase;
      assert.ok(Math.abs(incoming - incomingExpected) < 0.035, `incoming at ${start}: ${incoming} vs ${incomingExpected}`);
      assert.ok(Math.abs(outgoing - (1 - incomingExpected)) < 0.035, `outgoing at ${start}: ${outgoing} vs ${1 - incomingExpected}`);
    }
    const noTitle = structuredClone(source);
    noTitle.sequence.titles = [];
    const plain = join(directory, "music-no-title.mp4");
    const plainRequest = createFramekitRenderRequest({ timeline: noTitle, target: { projectId: noTitle.project.id, sequenceId: noTitle.sequence.id }, parameters: parameters(plain) });
    await renderer.render(createFramekitRenderPlan(plainRequest, renderer.capabilities(plainRequest)));
    const titledFrame = await frameAt(outputPath, 0.9, directory, "music-title-frame");
    const plainFrame = await frameAt(plain, 0.9, directory, "music-no-title-frame");
    assert.ok(countBrightPixels(titledFrame, 80, 240, 40, 140) > countBrightPixels(plainFrame, 80, 240, 40, 140) + 5, "title must remain visible over the mixed dissolve");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FFmpeg renders both occurrences that reuse one music resource", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-ffmpeg-reused-music-"));
  try {
    await mediaFixtures.copyTo(directory);
    const musicPath = join(directory, "reused-music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi",
      "-i", "sine=frequency=1760:sample_rate=48000:duration=1",
      "-f", "lavfi", "-i", "sine=frequency=2200:sample_rate=48000:duration=1",
      "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1[music]",
      "-map", "[music]", "-c:a", "pcm_s16le", "-y", musicPath,
    ], { cwd: repositoryRoot, env: process.env });
    const source = await timeline(join(directory, "fixture-red-440hz.mp4"), join(directory, "fixture-blue-880hz.mp4"));
    delete source.sequence.occurrences[0]!.transform;
    source.sequence.titles = [];
    source.sequence.transitions = [];
    source.resources.push(audioResource("reused-music", musicPath, await digest(musicPath)));
    for (const [index, start] of [0, 1].entries()) {
      source.sequence.occurrences.push({
        id: `music-${index}`,
        name: `Music ${index}`,
        startTime: { value: String(start), timescale: "1" },
        durationTime: { value: "1", timescale: "1" },
        sourceStartTime: { value: String(start), timescale: "1" },
        track: 1,
        role: "music",
        mediaId: "reused-music",
        gainDb: -6,
      });
    }
    const outputPath = join(directory, "reused-music.mp4");
    const renderer = new FfmpegTimelineRenderer({ ffmpegPath: process.env.FFMPEG_BIN || "ffmpeg" });
    const request = createFramekitRenderRequest({
      timeline: source,
      target: { projectId: source.project.id, sequenceId: source.sequence.id },
      parameters: parameters(outputPath),
    });
    const plan = createFramekitRenderPlan(request, renderer.capabilities(request));
    const render = await renderer.render(plan);
    const verification = await new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" }).verify(plan, render);
    assert.equal(verification.status, "passed");
    const pcm = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-v", "error", "-i", outputPath, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
    ], { cwd: repositoryRoot, env: process.env, encoding: "buffer", maxBuffer: 2 * 1024 * 1024 });
    const samples = pcm.stdout as unknown as Buffer;
    const window = (start: number) => samples.subarray(start * 48_000 * 4, (start + 1) * 48_000 * 4);
    const firstAmplitude = frequencyAmplitude(window(0), 1_760, 48_000);
    const secondAmplitude = frequencyAmplitude(window(1), 2_200, 48_000);
    assert.ok(firstAmplitude > 0.002, `first occurrence should be audible, got ${firstAmplitude}`);
    assert.ok(secondAmplitude > 0.002, `reused second occurrence should be audible, got first=${firstAmplitude}, second=${secondAmplitude}`);

    // Two trimmed uses of the same asset, separated by a gap, must keep
    // their own source offsets and gains rather than sharing playback state.
    const sourceDigest = await digest(musicPath);
    const trimmed = structuredClone(source);
    const first = trimmed.sequence.occurrences.find((item) => item.id === "music-0")!;
    const second = trimmed.sequence.occurrences.find((item) => item.id === "music-1")!;
    first.startTime = { value: "1", timescale: "3" };
    first.sourceStartTime = { value: "1", timescale: "3" };
    first.durationTime = { value: "1", timescale: "3" };
    first.gainDb = -6;
    second.startTime = { value: "4", timescale: "3" };
    second.sourceStartTime = { value: "4", timescale: "3" };
    second.durationTime = { value: "1", timescale: "3" };
    second.gainDb = -12;
    const trimmedOutput = join(directory, "trimmed-reused-music.mp4");
    const trimmedRequest = createFramekitRenderRequest({ timeline: trimmed, target: { projectId: trimmed.project.id, sequenceId: trimmed.sequence.id }, parameters: parameters(trimmedOutput) });
    await renderer.render(createFramekitRenderPlan(trimmedRequest, renderer.capabilities(trimmedRequest)));
    const trimmedPcm = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-i", trimmedOutput, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"], { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 });
    const trimmedSamples = trimmedPcm.stdout as unknown as Buffer;
    const interval = (start: number, end: number) => trimmedSamples.subarray(Math.round(start * 48_000) * 4, Math.round(end * 48_000) * 4);
    const firstTone = frequencyAmplitude(interval(0.4, 0.6), 1_760, 48_000);
    const secondTone = frequencyAmplitude(interval(1.4, 1.6), 2_200, 48_000);
    assert.ok(firstTone > 0.002 && secondTone > 0.002, "both trimmed source ranges must be audible");
    // The source sine amplitude is 0.125; frequencyAmplitude returns half
    // the peak amplitude. Include the supported mono channel attenuation.
    const fixtureTone = 0.125 * 0.5 * Math.SQRT1_2;
    for (const [observed, gainDb] of [[firstTone, -6], [secondTone, -12]] as const) {
      const expected = fixtureTone * 10 ** (gainDb / 20);
      assert.ok(Math.abs(20 * Math.log10(observed / expected)) <= 1, `music at ${gainDb} dB: ${observed} versus ${expected}`);
    }
    const red = frequencyAmplitude(interval(0.4, 0.6), 440, 48_000);
    const blue = frequencyAmplitude(interval(1.4, 1.6), 880, 48_000);
    // Video fixture audio is an AAC-encoded 0.125-amplitude sine with the
    // first source at +6 dB and the second at its original gain.
    for (const [observed, gainDb] of [[red, 6], [blue, 0]] as const) {
      const expected = fixtureTone * 10 ** (gainDb / 20);
      assert.ok(Math.abs(20 * Math.log10(observed / expected)) <= 1, `source at ${gainDb} dB: ${observed} versus ${expected}`);
    }
    assert.ok(Math.abs(secondTone / firstTone - 10 ** (-6 / 20)) < 0.08, `independent -6 dB gain difference: ${secondTone / firstTone}`);
    assert.ok(frequencyAmplitude(interval(0.8, 1.0), 1_760, 48_000) < firstTone * 0.05, "first tone must stop in the gap");
    assert.ok(frequencyAmplitude(interval(0.8, 1.0), 2_200, 48_000) < secondTone * 0.05, "second tone must not start in the gap");
    assert.equal(await digest(musicPath), sourceDigest, "rendering trimmed occurrences must not modify the source");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FFmpeg renderer reports unsupported required semantics before rendering", () => {
  const source = timelineWithoutMedia();
  source.sequence.captions.push({
    id: "caption-unsupported",
    text: "not rendered",
    startTime: { value: "0", timescale: "1" },
    durationTime: { value: "1", timescale: "1" },
  });
  const renderer = new FfmpegTimelineRenderer();
  const request = createFramekitRenderRequest({
    timeline: source,
    target: { projectId: source.project.id, sequenceId: source.sequence.id },
    parameters: parameters("/tmp/unsupported.mp4"),
  });
  assert.equal(renderer.capabilities(request).features["structural-edits"], "unsupported");
  assert.throws(() => createFramekitRenderPlan(request, renderer.capabilities(request)), /RENDER_CAPABILITY_UNAVAILABLE/);
});

test("FFmpeg renderer rejects an explicit nonzero sequence timecode origin", () => {
  const source = timelineWithoutMedia();
  const renderer = new FfmpegTimelineRenderer();
  const capabilities = () => {
    const request = createFramekitRenderRequest({
      timeline: source,
      target: { projectId: source.project.id, sequenceId: source.sequence.id },
      parameters: parameters("/tmp/origin.mp4"),
    });
    return renderer.capabilities(request);
  };

  source.sequence.timecodeStart = { value: "0", timescale: "30" };
  assert.equal(capabilities().features["structural-edits"], "supported");
  source.sequence.timecodeStart = { value: "3600", timescale: "1" };
  assert.equal(capabilities().features["structural-edits"], "unsupported");
  source.sequence.timecodeStart = { value: "0", timescale: "1" };
  source.sequence.frameGridOrigin = { value: "1", timescale: "48" };
  assert.equal(capabilities().features["structural-edits"], "unsupported");
});

test("FFmpeg renderer commits no-clobber output atomically", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-ffmpeg-renderer-output-race-"));
  try {
    await mediaFixtures.copyTo(directory);
    const sourcePath = join(directory, "fixture-red-440hz.mp4");
    const outputPath = join(directory, "race.mp4");
    const wrapperPath = join(directory, "race-ffmpeg.mjs");
    await writeFile(wrapperPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from \"node:fs\";",
      "import { spawnSync } from \"node:child_process\";",
      "writeFileSync(process.env.FRAMEKIT_TEST_RACE_OUTPUT, \"concurrent output\");",
      "const result = spawnSync(process.env.FFMPEG_REAL_BIN, process.argv.slice(2), { stdio: \"inherit\" });",
      "process.exit(result.status ?? 1);",
    ].join("\n"));
    await chmod(wrapperPath, 0o755);
    const source = await timeline(sourcePath, sourcePath);
    source.sequence.occurrences = [source.sequence.occurrences[0]!];
    source.sequence.durationTime = { value: "1", timescale: "1" };
    source.sequence.titles = [];
    source.sequence.transitions = [];
    const renderParameters = { ...parameters(outputPath), overwrite: false };
    const renderer = new FfmpegTimelineRenderer({
      ffmpegPath: wrapperPath,
      env: { FRAMEKIT_TEST_RACE_OUTPUT: outputPath, FFMPEG_REAL_BIN: process.env.FFMPEG_BIN || "ffmpeg" },
    });
    const request = createFramekitRenderRequest({ timeline: source, target: { projectId: source.project.id, sequenceId: source.sequence.id }, parameters: renderParameters });
    const plan = createFramekitRenderPlan(request, renderer.capabilities(request));
    await assert.rejects(renderer.render(plan), /HEADLESS_RENDER_OUTPUT_EXISTS/);
    assert.equal(await readFile(outputPath, "utf8"), "concurrent output");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FFmpeg renderer rejects media changed during rendering", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-ffmpeg-renderer-source-race-"));
  try {
    await mediaFixtures.copyTo(directory);
    const sourcePath = join(directory, "fixture-red-440hz.mp4");
    const outputPath = join(directory, "changed.mp4");
    const wrapperPath = join(directory, "mutate-ffmpeg.mjs");
    await writeFile(wrapperPath, [
      "#!/usr/bin/env node",
      "import { appendFileSync } from \"node:fs\";",
      "import { spawnSync } from \"node:child_process\";",
      "appendFileSync(process.env.FRAMEKIT_TEST_MUTATE_SOURCE, \"changed during render\");",
      "const result = spawnSync(process.env.FFMPEG_REAL_BIN, process.argv.slice(2), { stdio: \"inherit\" });",
      "process.exit(result.status ?? 1);",
    ].join("\n"));
    await chmod(wrapperPath, 0o755);
    const source = await timeline(sourcePath, sourcePath);
    source.sequence.occurrences = [source.sequence.occurrences[0]!];
    source.sequence.durationTime = { value: "1", timescale: "1" };
    source.sequence.titles = [];
    source.sequence.transitions = [];
    const renderer = new FfmpegTimelineRenderer({
      ffmpegPath: wrapperPath,
      env: { FRAMEKIT_TEST_MUTATE_SOURCE: sourcePath, FFMPEG_REAL_BIN: process.env.FFMPEG_BIN || "ffmpeg" },
    });
    const request = createFramekitRenderRequest({ timeline: source, target: { projectId: source.project.id, sequenceId: source.sequence.id }, parameters: parameters(outputPath) });
    const plan = createFramekitRenderPlan(request, renderer.capabilities(request));
    await assert.rejects(renderer.render(plan), /HEADLESS_RENDER_MEDIA_CHANGED/);
    await assert.rejects(readFile(outputPath));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("connected stills preserve alpha, pixel position, layer order and frame boundaries", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-overlay-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mediaFixtures.copyTo(directory);
  const source = await timeline(join(directory, "fixture-red-440hz.mp4"), join(directory, "fixture-blue-880hz.mp4"));
  source.sequence.titles = [];
  source.sequence.transitions = [];
  delete source.sequence.occurrences[0]!.transform;
  source.sequence.occurrences[0]!.sourceStartTime = { value: "1", timescale: "5" };
  const probe = new FfmpegMediaMetadataProbe();
  for (const [id, color] of [["lower", "blue"], ["upper", "white@0.5"]] as const) {
    const path = join(directory, id + ".png");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=" + color + ":s=80x40,format=rgba", "-frames:v", "1", "-threads", "1", path]);
    const metadata = await probe.probe(path);
    assert.equal(metadata.stillImage, true);
    source.resources.push({ id, name: id, sourceKind: "local-file", source: path, sourceDigest: await digest(path), mediaKind: "image", metadata });
    source.sequence.occurrences.unshift({ id, name: id, mediaId: id, track: id === "lower" ? 1 : 2, role: "video", attachedTo: "occurrence-red",
      transform: { scaleX: 0.5, scaleY: 0.5, positionX: -90, positionY: 45 },
      startTime: { value: id === "lower" ? "6" : "9", timescale: "30" }, durationTime: { value: id === "lower" ? "12" : "3", timescale: "30" } });
  }
  const renderer = new FfmpegTimelineRenderer();
  const output = join(directory, "overlay.mp4");
  const request = () => createFramekitRenderRequest({ timeline: source, target: { projectId: source.project.id, sequenceId: source.sequence.id }, parameters: parameters(output) });
  const plan = createFramekitRenderPlan(request(), renderer.capabilities(request()));
  const result = await renderer.render(plan);
  const verified = await new FfmpegRenderVerifier().verify(plan, result);
  assert.equal(verified.status, "passed");
  assert.equal(verified.checks.filter(check => check.name === "overlay-appearance" && check.passed).length, 2);
  for (const n of [5, 6, 8, 9, 11, 12, 17, 18]) {
    const frame = await frameAt(output, n / 30, directory, "boundary-" + n);
    const { r, g, b } = ppmPixel(frame, 70, 45);
    if (n < 6 || n >= 18) assert.ok(r > 180 && b < 50);
    else if (n >= 9 && n < 12) assert.ok(r > 90 && r < 160 && g > 90 && b > 210);
    else assert.ok(b > 190 && r < 50);
    for (const [x, y] of [[44, 45], [96, 45], [70, 29], [70, 61]] as const) assert.ok(ppmPixel(frame, x, y).r > 180);
  }
  for (const resource of source.resources) assert.equal(await digest(resource.source!), resource.sourceDigest);
  const compile = () => compileTimelineIrToFcpxml(source, { target: { provider: "final-cut", libraryUid: "library", eventUid: "event", projectUid: "project", sequenceUid: "sequence" } });
  const xml = compile();
  const placed = source.sequence.occurrences.splice(0, 2);
  assert.match(compile().xml, /<format id="r1"[^>]*width="320" height="180"/);
  source.sequence.occurrences.unshift(...placed);
  placed[0]!.transform!.positionX = 5000;
  assert.throws(compile, /invalid overlay rectangle/);
  placed[0]!.transform!.positionX = -90;
  assert.match(xml.xml, /name="upper" offset="1\/2s" duration="1\/10s" lane="2"/);
  assert.match(xml.xml, /<adjust-conform type="none" \/>\s*<adjust-transform position="-50 25" scale="0.5 0.5" \/>/);
  assert.ok(xml.coverage.exact.includes("image-overlays"));
  const bare = structuredClone(source);
  bare.sequence.occurrences = bare.sequence.occurrences.filter(item => item.track === 0);
  const bareRequest = createFramekitRenderRequest({ timeline: bare, target: request().target,
    parameters: parameters(join(directory, "missing-overlay.mp4")) });
  const missing = await renderer.render(createFramekitRenderPlan(bareRequest, renderer.capabilities(bareRequest)));
  const wrong = await new FfmpegRenderVerifier().verify(plan, { ...result, output: missing.output });
  assert.equal(wrong.status, "failed");
  assert.ok(wrong.checks.some(check => check.name === "overlay-appearance" && !check.passed));
  const upper = source.sequence.occurrences[0]!;
  upper.startTime = { value: "1", timescale: "100" };
  assert.throws(request, /frame aligned/);
  upper.startTime = { value: "29", timescale: "30" };
  assert.throws(request, /outside.*anchor/);
});

test("silent picture-in-picture follows source time, clips at canvas edges and rejects ambiguous layering", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-pip-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mediaFixtures.copyTo(directory);
  const source = await timeline(join(directory, "fixture-red-440hz.mp4"), join(directory, "fixture-blue-880hz.mp4"));
  source.sequence.titles = [];
  source.sequence.transitions = [];
  delete source.sequence.occurrences[0]!.transform;
  const path = join(directory, "silent.mp4");
  await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=white:s=64x64:r=30:d=1", "-vf", "drawbox=color=blue:t=fill:enable='gte(n,15)'", "-c:v", "libx264", "-threads", "1", path]);
  const metadata = await new FfmpegMediaMetadataProbe().probe(path);
  source.resources.push({ id: "pip", name: "pip", sourceKind: "local-file", source: path, sourceDigest: await digest(path), mediaKind: "video", metadata });
  const overlay = { id: "pip", name: "pip", mediaId: "pip", role: "video" as const, attachedTo: "occurrence-red", track: 1,
    startTime: { value: "6", timescale: "30" }, sourceStartTime: { value: "12", timescale: "30" },
    durationTime: { value: "6", timescale: "30" }, transform: { scaleX: 1, scaleY: 1, positionX: -160, positionY: 0 } };
  source.sequence.occurrences.push(overlay);
  const renderer = new FfmpegTimelineRenderer();
  const output = join(directory, "pip-result.mp4");
  const request = () => createFramekitRenderRequest({ timeline: source, target: { projectId: source.project.id, sequenceId: source.sequence.id }, parameters: parameters(output) });
  await renderer.render(createFramekitRenderPlan(request(), renderer.capabilities(request())));
  for (const n of [5, 6, 8, 9, 11, 12]) {
    const frame = await frameAt(output, n / 30, directory, "pip-" + n);
    const { r, g, b } = ppmPixel(frame, 10, 90);
    assert.ok(ppmPixel(frame, 42, 90).r > 180);
    if (n < 6 || n >= 12) assert.ok(r > 180 && b < 50);
    else if (n < 9) assert.ok(r > 200 && g > 200 && b > 200);
    else assert.ok(b > 190 && r < 50, "wrong source frame " + n);
  }
  source.sequence.occurrences.push({ ...overlay, id: "other" });
  assert.throws(request, /same overlay lane/);
  source.sequence.occurrences.pop();
  metadata.streams[0]!.frameRate = { value: "24", timescale: "1" };
  overlay.sourceStartTime = { value: "29", timescale: "30" };
  overlay.durationTime = { value: "1", timescale: "30" };
  assert.throws(request, /matching.*frame rate/);
  overlay.mediaId = "media-blue";
  assert.throws(request, /silent video/);
});

test("uncut AAC preserves the onset of a quiet voiced burst at frame 15", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-aac-onset-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
  const input = join(directory, "voice.mov"), output = join(directory, "render.mp4");
  const samples = new Float32Array(96_000);
  for (let i = 24_000; i < 48_000; i++) {
    const phase = 2 * Math.PI * 173 * (i - 24_000) / 48_000;
    for (let harmonic = 1; harmonic <= 36; harmonic++) {
      samples[i] = samples[i]! + 0.035 * Math.sin(phase * harmonic) / harmonic;
    }
  }
  const pcm = join(directory, "burst.f32");
  await writeFile(pcm, Buffer.from(samples.buffer));
  await execFileAsync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=2",
    "-f", "f32le", "-ar", "48000", "-ac", "1", "-i", pcm, "-c:v", "libx264", "-c:a", "pcm_f32le", input]);
  const source = timelineWithoutMedia();
  source.resources = [resource("media-red", input, await digest(input))];
  source.sequence.occurrences = [{ id: "voice", name: "Voice", track: 0, role: "video", mediaId: "media-red",
    startTime: { value: "0", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, durationTime: source.sequence.durationTime }];
  source.sequence.transitions = [];
  source.sequence.titles = [];
  const request = createFramekitRenderRequest({ timeline: source, target: { projectId: source.project.id, sequenceId: source.sequence.id }, parameters: parameters(output) });
  const renderer = new FfmpegTimelineRenderer();
  await renderer.render(createFramekitRenderPlan(request, renderer.capabilities(request)));
  const { stdout } = await execFileAsync(ffmpeg, ["-v", "error", "-i", output, "-map", "0:a:0", "-f", "f32le", "pipe:1"], { encoding: "buffer" });
  assert.ok(Math.abs(stdout.length / 4 - samples.length) <= 1024, "only AAC frame padding is allowed");
  let residual = 0, reference = 0;
  for (let i = 24_000; i < 25_600; i++) {
    // Account for the renderer's existing mono mix gain before measuring codec error.
    const expected = samples[i]! * Math.SQRT1_2;
    residual += (stdout.readFloatLE(i * 4) - expected) ** 2;
    reference += expected ** 2;
  }
  const limit = Math.max(0.004, 0.35 * Math.sqrt(reference / 1600));
  assert.ok(Math.sqrt(residual / 1600) <= limit, "word-onset residual exceeds the retained-speech limit");
});

